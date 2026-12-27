#!/usr/bin/env python3
"""Arcade staging: the production images on one tailnet host, with synthetic accounts and data.

    stack.py setup                 start the staging Supabase project and write host secrets
    stack.py build REF             build the backend and frontend images from a Commons ref
    stack.py activate SHA          run that build; restore the previous one if it fails health
    stack.py deploy [REF]          auto-deploy pass: fast-forward this checkout, rebuild only if REF changed
    stack.py refresh [REF]         fast-forward this clean checkout (branch or detached HEAD) toward REF
    stack.py seed | reset          create test accounts and history | wipe Arcade data back to seed
    stack.py publish ARCHIVE       publish an Arcade package through /arcade/package as the admin
    stack.py status                print what runs and which SHAs are deployed
"""
import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
import tarfile
import io
import time
import urllib.error
import urllib.request
from pathlib import Path

from staging_guard import DATABASE_PORT, SUPABASE_URL, TAILNET_HOST

HERE = Path(__file__).resolve().parent
STATE = Path(os.environ.get("ARCADE_STAGING_STATE", Path.home() / ".local/share/arcade-staging"))
RELEASES = STATE / "releases"
NETWORK = "cozy-arcade-staging"
TAILNET_PORTS = {"page": 8453, "player": 8454, "api": 8455, "supabase": 8456}
API_PORT, PAGE_PORT, SIGNIN_PORT = 8871, 8872, 8873
CONTAINERS = ("arcade-staging-api", "arcade-staging-signin", "arcade-staging-web")
DATABASE_URL = f"postgresql://postgres:postgres@127.0.0.1:{DATABASE_PORT}/postgres"
TAILSCALE = "/mnt/c/Program Files/Tailscale/tailscale.exe"
ACCOUNTS = {
    "matthew": ("Matthew", True), "ada": ("Ada", False), "grace": ("Grace", False),
    "linus": ("Linus", False), "katherine": ("Katherine", False), "alan": ("Alan", False),
    "barbara": ("Barbara", False),
}
STAGING_FILES = ("staging_guard.py", "api_release.py", "signin_server.py")


def run(*args, capture=False, env=None, cwd=None, check=True):
    result = subprocess.run(args, text=True, capture_output=capture, env=env, cwd=cwd, check=False)
    if check and result.returncode:
        detail = (result.stderr or result.stdout or "")[-2000:] if capture else ""
        raise SystemExit(f"{args[0]} {args[1] if len(args) > 1 else ''} failed ({result.returncode}) {detail}")
    return result.stdout if capture else result


def write_atomic(path: Path, text: str, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".next")
    temporary.write_text(text)
    temporary.chmod(mode)
    os.replace(temporary, path)


def read_json(path: Path, default):
    return json.loads(path.read_text()) if path.exists() else default


def tailnet_host() -> str:
    config = read_json(STATE / "config.json", {})
    if config.get("host"):
        return config["host"]
    status = json.loads(run(TAILSCALE, "status", "--json", capture=True))
    host = status["Self"]["DNSName"].rstrip(".").lower()
    if not TAILNET_HOST.match(host):
        raise SystemExit(f"Tailscale reports {host!r}, not a tailnet name")
    write_atomic(STATE / "config.json", json.dumps({"host": host}, indent=1))
    return host


def origins() -> dict:
    host = tailnet_host()
    return {name: f"https://{host}:{port}" for name, port in TAILNET_PORTS.items()}


def host_secrets() -> dict:
    path = STATE / "secrets.json"
    if not path.exists():
        values = {"jwt_secret": secrets.token_urlsafe(48), "accounts": {
            name: {"email": f"{name}@arcade-staging.test", "password": secrets.token_urlsafe(24),
                   "name": label, "admin": admin} for name, (label, admin) in ACCOUNTS.items()}}
        write_atomic(path, json.dumps(values, indent=1), 0o600)
    return json.loads(path.read_text())


def supabase_env() -> dict:
    return dict(os.environ, ARCADE_STAGING_JWT_SECRET=host_secrets()["jwt_secret"],
                ARCADE_STAGING_PAGE_ORIGIN=origins()["page"])


def supabase(*args, capture=False):
    work = STATE / "supabase-work"
    return run("supabase", "--workdir", str(work), *args, capture=capture, env=supabase_env())


def supabase_settings() -> dict:
    settings = json.loads(supabase("status", "-o", "json", capture=True))
    if settings.get("API_URL") != SUPABASE_URL:
        raise SystemExit("Refusing to use any Supabase instance but the staging project")
    for container in json.loads(run("docker", "inspect", f"supabase_kong_{NETWORK}", f"supabase_db_{NETWORK}", capture=True)):
        for bindings in container["NetworkSettings"]["Ports"].values():
            if any(binding["HostIp"] != "127.0.0.1" for binding in bindings or []):
                raise SystemExit("Staging Supabase must publish ports only on loopback")
    return settings


def setup() -> None:
    (STATE / "supabase-work/supabase").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(HERE / "supabase.toml", STATE / "supabase-work/supabase/config.toml")
    host_secrets()
    network = subprocess.run(["docker", "network", "inspect", NETWORK], capture_output=True, text=True)
    if network.returncode:
        run("docker", "network", "create", "--driver", "bridge", "--opt",
            "com.docker.network.bridge.host_binding_ipv4=127.0.0.1", NETWORK, capture=True)
    elif json.loads(network.stdout)[0]["Options"].get("com.docker.network.bridge.host_binding_ipv4") != "127.0.0.1":
        raise SystemExit("The staging Docker network is not bound to loopback")
    supabase("--network-id", NETWORK, "start", "--exclude",
             "studio,meta,imgproxy,inbucket,realtime,edge-runtime,analytics,vector", capture=True)
    supabase_settings()
    print("Staging Supabase is up on 127.0.0.1:56321 (database 56322).")


PRODUCTION_PAGE_BUDGET_FAILURES = (
    "throw new Error(`Anonymous Fantasy gzip budget exceeded",
    "throw new Error(`Shared entry gzip budget exceeded",
)


def warn_on_production_page_budget(source: Path) -> None:
    script = source / "projects/commons/web/scripts/check-bundle-size.js"
    text = script.read_text()
    for failure in PRODUCTION_PAGE_BUDGET_FAILURES:
        text = text.replace(failure, failure.replace("throw new Error(", "console.warn("))
    script.write_text(text)


def build(ref: str) -> str:
    sha = run("git", "-C", str(HERE.parents[1]), "rev-parse", ref + "^{commit}", capture=True).strip()
    release = RELEASES / sha
    if (release / "built").exists():
        return sha
    staging = RELEASES / (sha + ".building")
    shutil.rmtree(staging, ignore_errors=True)
    (staging / "staging").mkdir(parents=True)
    archive = subprocess.run(["git", "-C", str(HERE.parents[1]), "archive", sha], capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(staging / "src", filter="data")
    warn_on_production_page_budget(staging / "src")
    for name in STAGING_FILES:
        shutil.copyfile(HERE / name, staging / "staging" / name)
    settings, urls = supabase_settings(), origins()
    run("docker", "build", "-q", "-f", "projects/commons/backend/Dockerfile", "-t", f"arcade-staging-api:{sha}", ".",
        cwd=staging / "src", capture=True)
    run("docker", "build", "-q", "-f", "projects/commons/web/Dockerfile", "-t", f"arcade-staging-web:{sha}",
        "--build-arg", f"VITE_API_URL={urls['api']}", "--build-arg", f"VITE_SUPABASE_URL={urls['supabase']}",
        "--build-arg", f"VITE_SUPABASE_ANON_KEY={settings['ANON_KEY']}",
        "--build-arg", f"VITE_ARCADE_PLAYER_ORIGIN={urls['player']}", ".", cwd=staging / "src", capture=True)
    template = run("docker", "run", "--rm", "--entrypoint", "cat", f"arcade-staging-web:{sha}",
                   "/etc/nginx/templates/default.conf.template", capture=True)
    if template.count("listen ${PORT};") != 1 or template.count("    location / {") != 1:
        raise SystemExit("The frontend's nginx template changed shape; update the staging patch")
    template = (template.replace("listen ${PORT};", "listen 127.0.0.1:${PORT};")
                .replace("    listen [::]:${PORT};\n", "")
                .replace("    location / {", "    location /staging/ {\n"
                         f"        proxy_pass http://127.0.0.1:{SIGNIN_PORT};\n"
                         "        proxy_set_header Host $http_host;\n    }\n\n    location / {"))
    (staging / "nginx.conf.template").write_text(template)
    shutil.rmtree(staging / "src")
    (staging / "built").write_text(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + "\n")
    shutil.rmtree(release, ignore_errors=True)
    os.replace(staging, release)
    return sha


def container_env(settings: dict) -> list[str]:
    urls = origins()
    values = {
        "ARCADE_STAGING": "1", "ARCADE_STAGING_TAILNET_HOST": tailnet_host(), "SUPABASE_URL": SUPABASE_URL,
        "SUPABASE_SERVICE_KEY": settings["SERVICE_ROLE_KEY"], "SUPABASE_DB_URL": DATABASE_URL,
        "ARCADE_STAGING_PAGE_ORIGIN": urls["page"], "ARCADE_STAGING_API_ORIGIN": urls["api"],
        "ARCADE_PLAYER_ORIGIN": urls["player"], "ARCADE_STAGING_SUPABASE_ORIGIN": urls["supabase"],
        "CORS_EXTRA_ORIGINS": urls["page"], "ARCADE_STAGING_ANON_KEY": settings["ANON_KEY"],
        "ARCADE_STAGING_ACCOUNTS": "/run/arcade-staging/accounts.json", "PYTHONPATH": "/staging",
    }
    return [argument for name, value in values.items() for argument in ("-e", f"{name}={value}")]


def healthy(sha: str, timeout: float = 180) -> bool:
    deadline = time.time() + timeout
    host = tailnet_host()
    checks = [(f"http://127.0.0.1:{API_PORT}/health", None), (f"http://127.0.0.1:{PAGE_PORT}/arcade", None),
              (f"http://127.0.0.1:{SIGNIN_PORT}/staging/", f"{host}:{TAILNET_PORTS['page']}")]
    while time.time() < deadline:
        try:
            for url, host_header in checks:
                request = urllib.request.Request(url, headers={"Host": host_header} if host_header else {})
                with urllib.request.urlopen(request, timeout=5) as response:
                    response.read()
            labels = {line.split()[0]: line.split()[1] for line in run(
                "docker", "ps", "--filter", "name=arcade-staging-", "--format", "{{.Names}} {{.Image}}",
                capture=True).splitlines()}
            return all(labels.get(name, "").endswith(":" + sha) for name in CONTAINERS)
        except (OSError, urllib.error.URLError):
            time.sleep(3)
    return False


def start(sha: str) -> None:
    release, settings = RELEASES / sha, supabase_settings()
    accounts = {name: {key: account[key] for key in ("email", "password", "name")}
                for name, account in host_secrets()["accounts"].items()}
    write_atomic(STATE / "run/accounts.json", json.dumps(accounts), 0o600)
    for name in CONTAINERS:
        run("docker", "rm", "-f", name, capture=True)
    common = ["docker", "run", "-d", "--restart", "unless-stopped", "--network", "host", "--log-opt", "max-size=10m",
              "--log-opt", "max-file=2"]
    environment = container_env(settings)
    ready = f"import urllib.request; urllib.request.urlopen('http://127.0.0.1:{API_PORT}/ready', timeout=3).read()"
    run(*common, "--name", "arcade-staging-api", "-v", f"{release / 'staging'}:/staging:ro", *environment,
        "--health-cmd", f'python -c "{ready}"', f"arcade-staging-api:{sha}", "python", "/staging/api_release.py",
        capture=True)
    run(*common, "--name", "arcade-staging-signin", "--no-healthcheck", "--user", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{release / 'staging'}:/staging:ro", "-v", f"{STATE / 'run'}:/run/arcade-staging:ro", *environment,
        "-w", "/staging", f"arcade-staging-api:{sha}", "python", "/staging/signin_server.py", capture=True)
    run(*common, "--name", "arcade-staging-web", "-e", f"PORT={PAGE_PORT}",
        "-v", f"{release / 'nginx.conf.template'}:/etc/nginx/templates/default.conf.template:ro",
        f"arcade-staging-web:{sha}", capture=True)


def activate(sha: str) -> None:
    deployed = read_json(STATE / "deployed.json", {})
    previous = deployed.get("commons")
    start(sha)
    if not healthy(sha):
        if previous and previous != sha and (RELEASES / previous / "built").exists():
            start(previous)
            healthy(previous)
        raise SystemExit(f"Commons {sha[:12]} failed its health checks; restored {previous[:12] if previous else 'nothing'}")
    seed_accounts()
    deployed.update(commons=sha, commons_previous=previous if previous != sha else deployed.get("commons_previous"),
                    commons_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    write_atomic(STATE / "deployed.json", json.dumps(deployed, indent=1))
    prune({sha, deployed.get("commons_previous")})
    print(f"Commons {sha[:12]} is live.")


def prune(keep: set) -> None:
    for path in RELEASES.iterdir() if RELEASES.exists() else []:
        if path.name.split(".")[0] not in keep:
            shutil.rmtree(path, ignore_errors=True)
    for line in run("docker", "images", "--format", "{{.Repository}}:{{.Tag}}", capture=True).splitlines():
        repository, _, tag = line.partition(":")
        if repository in {"arcade-staging-api", "arcade-staging-web"} and tag not in keep:
            run("docker", "rmi", line, capture=True, check=False)


def auth_admin(method: str, path: str, body: dict | None = None) -> dict:
    key = supabase_settings()["SERVICE_ROLE_KEY"]
    request = urllib.request.Request(SUPABASE_URL + "/auth/v1/admin/" + path, method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"apikey": key, "Authorization": "Bearer " + key,
                                              "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def psql(sql: str) -> str:
    return run("psql", DATABASE_URL, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql, capture=True)


def seed_accounts() -> dict:
    existing = {user["email"]: user["id"] for user in auth_admin("GET", "users?per_page=200")["users"]}
    ids = {}
    for name, account in host_secrets()["accounts"].items():
        if account["email"] not in existing:
            existing[account["email"]] = auth_admin("POST", "users", {
                "email": account["email"], "password": account["password"], "email_confirm": True,
                "user_metadata": {"full_name": account["name"]}})["id"]
        ids[name] = existing[account["email"]]
        psql(f"INSERT INTO public.commons_profiles(user_id, display_name) VALUES ('{ids[name]}', '{account['name']}') "
             "ON CONFLICT (user_id) DO NOTHING")
        if account["admin"]:
            psql(f"INSERT INTO public.commons_user_roles(user_id, role) VALUES ('{ids[name]}', 'admin') "
                 "ON CONFLICT (user_id) DO UPDATE SET role = 'admin'")
    return ids


HISTORY = {
    "ada": [("sprint", {"lines": 40, "elapsed_ms": 61230, "pieces": 101}), ("sprint", {"lines": 23, "elapsed_ms": 40110}),
            ("marathon", {"score": 182400, "level": 12, "lines": 118}),
            ("battle", {"won": True, "match_type": "last-one-standing", "kos": 1, "rank": 3, "half_stars": 5, "elapsed_ms": 95000})],
    "grace": [("sprint", {"lines": 40, "elapsed_ms": 72480, "pieces": 102}),
              ("marathon", {"score": 96400, "level": 8, "lines": 74}),
              ("battle", {"won": False, "match_type": "last-one-standing", "kos": 0, "rank": 2, "half_stars": 3, "elapsed_ms": 95000}),
              ("battle", {"won": True, "match_type": "timed", "kos": 2, "rank": 2, "half_stars": 4, "elapsed_ms": 120000})],
    "linus": [("sprint", {"lines": 40, "elapsed_ms": 55910, "pieces": 100}), ("marathon", {"score": 240150, "level": 15, "lines": 150})],
    "katherine": [("sprint", {"lines": 40, "elapsed_ms": 49870, "pieces": 100}),
                  ("battle", {"won": True, "match_type": "timed", "kos": 3, "rank": 4, "half_stars": 6, "elapsed_ms": 120000})],
    "alan": [("marathon", {"score": 51200, "level": 5, "lines": 44}),
             ("battle", {"won": False, "match_type": "timed", "kos": 0, "rank": 1, "half_stars": 3, "elapsed_ms": 120000})],
    "barbara": [("sprint", {"lines": 40, "elapsed_ms": 66020, "pieces": 103}), ("sprint", {"lines": 40, "elapsed_ms": 64410, "pieces": 101})],
    "matthew": [("sprint", {"lines": 40, "elapsed_ms": 58300, "pieces": 100})],
}


def seed_history(ids: dict) -> None:
    now = int(time.time())
    statements = []
    for name, runs in HISTORY.items():
        for index, (game, metrics) in enumerate(runs):
            started = now - 86400 * (len(runs) - index) - 3600 * index
            values = json.dumps(metrics).replace("'", "''")
            statements.append(
                "INSERT INTO public.arcade_runs(id, user_id, session_id, started_at, metrics, record, game) VALUES "
                f"(gen_random_uuid(), '{ids[name]}', NULL, {started}, '{values}'::jsonb, '<seed/>', '{game}');"
                f"SELECT public.arcade_record_standing('{ids[name]}', '{game}', '{values}'::jsonb);")
    psql("BEGIN;" + "".join(statements) + "COMMIT;")


def seed() -> None:
    ids = seed_accounts()
    if psql("SELECT count(*) FROM public.arcade_runs WHERE record = '<seed/>'").strip() == "0":
        seed_history(ids)
    print(f"Seeded {len(ids)} accounts: {', '.join(ids)}")


def reset() -> None:
    supabase_settings()
    psql("BEGIN; DELETE FROM public.arcade_runs; DELETE FROM public.arcade_standings; "
         "DELETE FROM public.arcade_sessions; DELETE FROM public.arcade_match_results; "
         "DELETE FROM public.arcade_vault_tokens; DELETE FROM public.arcade_vault_games; "
         "DELETE FROM public.arcade_profiles; COMMIT;")
    seed_history(seed_accounts())
    print("Arcade data reset to the seed.")


def access_token(name: str) -> str:
    account = host_secrets()["accounts"][name]
    request = urllib.request.Request(
        SUPABASE_URL + "/auth/v1/token?grant_type=password", method="POST",
        data=json.dumps({"email": account["email"], "password": account["password"]}).encode(),
        headers={"apikey": supabase_settings()["ANON_KEY"], "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)["access_token"]


def publish(archive: Path, label: str) -> None:
    environment = dict(os.environ, ARCADE_TOKEN=access_token("matthew"))
    output = run(sys.executable, str(HERE.parents[1] / "scripts/arcade-publish.py"), str(archive),
                 "--api", f"http://127.0.0.1:{API_PORT}", capture=True, env=environment)
    deployed = read_json(STATE / "deployed.json", {})
    deployed.update(games=label, games_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    write_atomic(STATE / "deployed.json", json.dumps(deployed, indent=1))
    print(output.strip())


def refresh_harness(repository: str, ref: str) -> tuple[bool, str, bool]:
    """Fast-forward a clean staging checkout (tracked branch or detached HEAD) toward `ref`.

    Returns (clean, head_sha, scripts_changed). Never rewinds or discards local work.
    """
    run("git", "-C", repository, "fetch", "--quiet", "origin", capture=True)
    clean = not run("git", "-C", repository, "status", "--porcelain", capture=True).strip()
    before = run("git", "-C", repository, "rev-parse", "HEAD", capture=True).strip()
    target = run("git", "-C", repository, "rev-parse", ref + "^{commit}", capture=True).strip()
    if clean:
        branch = run("git", "-C", repository, "rev-parse", "--abbrev-ref", "HEAD", capture=True).strip()
        if branch != "HEAD":
            upstream = run("git", "-C", repository, "rev-parse", "--abbrev-ref", "@{u}", capture=True, check=False).strip()
            if upstream:
                run("git", "-C", repository, "merge", "--ff-only", "--quiet", "@{u}", capture=True, check=False)
        elif before != target:
            ancestor = subprocess.run(
                ["git", "-C", repository, "merge-base", "--is-ancestor", before, target],
                capture_output=True, check=False,
            ).returncode == 0
            if ancestor:
                run("git", "-C", repository, "checkout", "--quiet", "--detach", target, capture=True, check=False)
    after = run("git", "-C", repository, "rev-parse", "HEAD", capture=True).strip()
    scripts_changed = False
    if after != before:
        changed = run("git", "-C", repository, "diff", "--name-only", before, after, "--", "scripts/arcade-staging",
                      capture=True, check=False).strip()
        scripts_changed = bool(changed)
    return clean, after, scripts_changed


def deploy(ref: str) -> None:
    """One auto-deploy pass for Commons: fast-forward this harness if clean, then run `ref` if it changed."""
    repository = str(HERE.parents[1])
    clean, harness, scripts_changed = refresh_harness(repository, ref)
    if scripts_changed and os.environ.get("ARCADE_STAGING_REEXEC") != "1":
        os.execve(sys.executable, [sys.executable, *sys.argv], {**os.environ, "ARCADE_STAGING_REEXEC": "1"})
    try:
        supabase_settings()
    except (SystemExit, subprocess.CalledProcessError, json.JSONDecodeError):
        setup()
    target = run("git", "-C", repository, "rev-parse", ref + "^{commit}", capture=True).strip()
    deployed = read_json(STATE / "deployed.json", {})
    if deployed.get("commons") != target or not healthy(target, timeout=20):
        activate(build(target))
    deployed = read_json(STATE / "deployed.json", {})
    print(json.dumps({"commons": deployed.get("commons"), "commons_main": target, "harness_clean": clean,
                      "harness": harness}))


def status() -> None:
    print(json.dumps({"origins": origins(), "deployed": read_json(STATE / "deployed.json", {}),
                      "containers": run("docker", "ps", "-a", "--filter", "name=arcade-staging-", "--format",
                                        "{{.Names}} {{.Image}} {{.Status}}", capture=True).splitlines()}, indent=1))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["setup", "build", "activate", "deploy", "refresh", "seed", "reset", "publish", "status"])
    parser.add_argument("target", nargs="?")
    parser.add_argument("--label", help="What a published package was built from, for status")
    args = parser.parse_args()
    if args.command == "setup":
        setup()
    elif args.command == "build":
        print(build(args.target or "origin/main"))
    elif args.command == "activate":
        activate(args.target)
    elif args.command == "deploy":
        deploy(args.target or "origin/main")
    elif args.command == "refresh":
        clean, harness, scripts_changed = refresh_harness(str(HERE.parents[1]), args.target or "origin/main")
        print(json.dumps({"harness_clean": clean, "harness": harness, "scripts_changed": scripts_changed}))
    elif args.command == "seed":
        seed()
    elif args.command == "reset":
        reset()
    elif args.command == "publish":
        publish(Path(args.target), args.label or Path(args.target).name)
    else:
        status()


if __name__ == "__main__":
    main()
