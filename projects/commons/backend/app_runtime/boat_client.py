"""Boat v1 control plane. Transport credentials stay in the manager."""
import asyncio
from collections import Counter
import logging
import os
from pathlib import Path
import re
import shlex
import shutil
import sqlite3
import sys
import tempfile
import uuid

import httpx

PORT = 8080
TTL = 3600
ARCHIVE_LIMIT = 2 * 1024**3
PART_SIZE = 32 * 1024**2
DEMO = Path(__file__).with_name("boat_demo.py").read_text()
INIT = f"""
git init -b main
printf '%s\n' '/data/' '/__pycache__/' > .gitignore
printf %s {shlex.quote(DEMO)} > service.py
printf 'Hello from Cozy Commons\n' > message.txt
mkdir -p data
python3 -c 'import sqlite3; sqlite3.connect("data/app.db").execute("CREATE TABLE notes(text TEXT NOT NULL)")'
git add .
git -c user.name='Cozy Steward' -c user.email=steward@localhost commit -qm 'Initial app'
"""
ARCHIVE = """tar --anchored --exclude=./home/.cache --exclude=./.cache --exclude=./.venv \
    --exclude=./migrated/.venv --exclude=./node_modules --exclude=./migrated/frontend/node_modules \
    --exclude=./.undo --exclude=./logs -czf
"""
# httpx INFO logging includes the request URL. Private hosts and artifact paths
# should never appear there, even when a deployment enables verbose logging.
for logger in ("httpx", "httpcore", "websockets.client"):
    logging.getLogger(logger).setLevel(logging.WARNING)


class BoatError(RuntimeError):
    def __init__(self, message, status=None, *, rejected=False):
        super().__init__(message)
        self.status = status
        self.rejected = rejected


def backup_free_space(directory, pending=0):
    reserve = max(0, int(os.getenv("APPS_WORKSPACE_BACKUP_RESERVE_MIB", "512"))) * 1024**2
    if shutil.disk_usage(directory).free < reserve + pending:
        raise BoatError("Insufficient free space for workspace backup")


def get_boat_token(app_slug: str) -> str:
    """Replace this lookup with the app owner's Boat OAuth credential."""
    token = os.environ.get("BOAT_API_KEY")
    if not token:
        raise BoatError("Boat credentials are unavailable")
    return token


def identifier(value, key):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise BoatError(f"Invalid Boat {key}")
    return value


def object_field(body, key):
    value = body.get(key)
    if not isinstance(value, dict):
        raise BoatError("Unexpected Boat response")
    return value


async def wait_machine(boat, app, *, resume=True):
    resumed = False
    async with asyncio.timeout(120):
        while True:
            status = await boat.state(app)
            if status == "running":
                return
            if status == "stopped" and resume and not resumed:
                await boat.resume(app)
                resumed = True
            if status in {"error", "failed", "deleted", "cancelled"}:
                raise BoatError("Sandbox unavailable")
            await asyncio.sleep(boat.poll_interval)


class SandboxClient:
    uncertain_stop_seconds = 0

    async def wait_service(self, app, port):
        # Internal TCP readiness also works for restored services without a health route.
        await self.exec(app, f"""python3 - <<'PYTHON'
import socket, time
for attempt in range(80):
    try:
        with socket.create_connection(('127.0.0.1', {int(port)}), timeout=.5):
            break
    except OSError:
        time.sleep(.25)
else:
    raise SystemExit(1)
PYTHON""", timeout=65)

    async def create_sandbox(self, slug, *, port=PORT, seed_demo=True, service_command=None):
        sandbox_id = await self.allocate(slug, uuid.uuid4().hex)
        app = {"name": slug, "sandbox_id": sandbox_id, "service_command": service_command}
        await wait_machine(self, app, resume=False)
        await self.provision(app, seed_demo=seed_demo)
        if seed_demo or service_command:
            await self.start_service(app, port)
        return sandbox_id


class RealBoatClient(SandboxClient):
    poll_interval = 1
    # Boat can retain memory for a warm resume after a stop. A lost
    # prompt ID requires a cold resume to guarantee a clean turn boundary.
    uncertain_stop_seconds = 600

    def __init__(self, http=None):
        if http is None:
            try:
                base = httpx.URL(os.getenv("BOAT_API_URL") or "https://boat.dev/api/v1")
            except httpx.InvalidURL:
                raise BoatError("Invalid Boat API URL") from None
            if base.scheme != "https" or not base.host or base.userinfo or base.query or base.fragment:
                raise BoatError("Boat API URL must use HTTPS")
            http = httpx.AsyncClient(base_url=base, timeout=40, trust_env=False, follow_redirects=False)
        self.http = http
        self.urls = {}

    def path(self, app, suffix):
        sandbox_id = app.get("sandbox_id")
        return "/sandboxes" + ("/" + identifier(sandbox_id, "sandbox ID") if sandbox_id else "") + suffix

    def headers(self, app):
        return {"Authorization": "Bearer " + get_boat_token(app["name"])}

    async def api(self, app, method, suffix="", *, headers=None, **kwargs):
        try:
            response = await self.http.request(
                method, self.path(app, suffix), headers={**self.headers(app), **(headers or {})}, **kwargs,
            )
            response.raise_for_status()
            body = response.json()
            if isinstance(body, dict):
                return body
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            rejected = status in {400, 401, 403, 404, 422, 429}
            if status == 409:
                try:
                    error = exc.response.json()
                    rejected = isinstance(error, dict) and error.get("code") == "provider_not_configured"
                except ValueError:
                    pass
            raise BoatError("Boat declined the request", status, rejected=rejected) from None
        except (httpx.RequestError, ValueError):
            pass
        raise BoatError("Boat response unavailable")

    async def allocate(self, slug, key):
        payload = {"name": slug, "type": "small", "ttlSeconds": TTL}
        inbound = os.getenv("APPS_BOAT_INBOUND", "boat-only").strip()
        if inbound and inbound != "default":
            payload["network"] = {"inbound": inbound}
        result = await self.api(
            {"name": slug}, "POST", headers={"Idempotency-Key": key}, json=payload,
        )
        return identifier(object_field(result, "sandbox").get("id"), "sandbox ID")

    async def provision(self, app, *, seed_demo):
        await self.exec(
            app, 'sudo install -d -o "$(id -u)" -g "$(id -g)" /workspace\n'
            + ("cd /workspace\nif ! test -e .git; then\n" + INIT + "\nfi" if seed_demo else ""),
            workspace=False, timeout=120,
        )

    async def state(self, app):
        if not app.get("sandbox_id"):
            return "maintenance"
        sandbox = object_field(await self.api(app, "GET"), "sandbox")
        stop = sandbox.get("stop")
        if isinstance(stop, dict) and stop.get("status") in ("pending", "failing"):
            return "stopping"
        status = sandbox.get("state")
        if not isinstance(status, str):
            raise BoatError("Unexpected Boat sandbox state")
        if status in {"ready", "idle", "running"}:
            return "running"
        return {"archived": "stopped", "archiving": "stopping"}.get(status, status or "error")

    async def resume(self, app):
        self.invalidate(app)
        await self.api(app, "POST", "/resume", json={"ttlSeconds": TTL})

    async def stop(self, app):
        self.invalidate(app)
        if await self.state(app) != "stopped":
            await self.api(app, "POST", "/stop")
            async with asyncio.timeout(180):
                while await self.state(app) != "stopped":
                    await asyncio.sleep(self.poll_interval)

    async def exec(self, app, script, *, workspace=True, timeout=30):
        result = await self.api(
            app, "POST", "/commands",
            json={"command": "set -eu\n" + ("cd /workspace\n" if workspace else "") + script,
                  "timeoutSeconds": timeout},
            timeout=timeout + 30,
        )
        stdout = result.get("stdout", "")
        if result.get("exitCode") != 0 or not isinstance(stdout, str):
            raise BoatError("Workspace command failed")
        return stdout.strip()

    async def start_service(self, app, port=PORT):
        command = shlex.quote(app.get("service_command") or f"exec python3 service.py --bind 0.0.0.0 --port {int(port)}")
        await self.exec(app, f"""
if ! systemctl is-active --quiet commons-app.service; then
    sudo systemctl reset-failed commons-app.service 2>/dev/null || true
    sudo systemd-run --collect --unit=commons-app --uid="$(id -u)" --gid="$(id -g)" \
        --property=WorkingDirectory=/workspace /bin/sh -c {command}
fi
""")

    async def stop_service(self, app):
        await self.exec(app, """
state="$(systemctl show -p LoadState --value commons-app.service)"
if [ "$state" != not-found ]; then sudo systemctl stop commons-app.service; fi
""", timeout=100)

    def invalidate(self, app, port=None):
        for key in list(self.urls):
            if key[0] == app["sandbox_id"] and port in {None, key[1]}:
                self.urls.pop(key, None)

    async def url(self, app, port):
        key = app["sandbox_id"], port
        if key not in self.urls:
            result = await self.api(app, "POST", "/host", json={"port": port, "public": False})
            try:
                url = httpx.URL(result.get("url", ""))
                token = url.params.get("_token", "")
                if (url.scheme == "https" and url.host.endswith(".on.boat.dev")
                        and not url.userinfo and url.port is None
                        and re.fullmatch(r"[A-Za-z0-9._~-]{1,4096}", token)):
                    self.urls[key] = url
            except (httpx.InvalidURL, TypeError):
                pass
            if key not in self.urls:
                raise BoatError("Boat did not return a private HTTPS endpoint")
        return self.urls[key]

    async def dispatch_prompt(self, app, instruction, request_id):
        prompt = (
            "You are the Cozy Commons app steward. Work in /workspace. Preserve its service "
            "entrypoint and listening port. Keep runtime data under /workspace/data. Leave Git "
            "staging and service restart to the manager. Write a short plain-text summary to "
            f"/workspace/.git/commons-steward/{request_id}.summary.\n\n"
            f"Contributor instruction:\n{instruction}"
        )
        result = await self.api(app, "POST", "/prompt", json={"prompt": prompt, "new": True})
        return identifier(result.get("promptId"), "prompt ID")

    async def turn_status(self, app, run_id):
        result = await self.api(app, "GET", "/prompts/" + identifier(run_id, "prompt ID"))
        status = object_field(result, "promptRun").get("status")
        if not isinstance(status, str):
            raise BoatError("Unexpected Boat prompt state")
        return status

    async def interrupt(self, app):
        await self.api(app, "POST", "/interrupt")

    async def export_workspace_archive(self, app, destination):
        """Stream a bounded series of Boat artifacts into a private, atomic manager export."""
        staging = "/tmp/commons-" + uuid.uuid4().hex
        target = Path(destination)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        backup_free_space(target.parent)
        partial = None
        try:
            count = await self.exec(app, f"""
umask 077
mkdir {staging}
{ARCHIVE.strip()} {staging}/workspace.tar.gz .
split -b 32m -d -a 5 {staging}/workspace.tar.gz {staging}/part-
find {staging} -name 'part-*' | wc -l
""", timeout=300)
            if not count.isdecimal() or not 1 <= int(count) <= ARCHIVE_LIMIT // PART_SIZE:
                raise BoatError("Workspace export exceeded its limit")
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
                partial = Path(out.name)
                for index in range(int(count)):
                    async with self.http.stream(
                        "GET", self.path(app, "/artifacts"), headers=self.headers(app),
                        params={"path": f"{staging}/part-{index:05d}"}, timeout=90,
                    ) as response:
                        response.raise_for_status()
                        size = 0
                        async for chunk in response.aiter_bytes(65536):
                            size += len(chunk)
                            if size > PART_SIZE:
                                raise BoatError("Workspace export exceeded its limit")
                            backup_free_space(target.parent, len(chunk))
                            out.write(chunk)
                        if not size or (index < int(count) - 1 and size != PART_SIZE):
                            raise BoatError("Incomplete workspace export")
                out.flush()
                os.fsync(out.fileno())
            partial.replace(target)
        except (httpx.HTTPError, OSError):
            raise BoatError("Workspace export failed") from None
        finally:
            if partial:
                partial.unlink(missing_ok=True)
            try:
                await self.exec(app, f"rm -rf -- {staging}", workspace=False)
            except BoatError:
                pass

    async def export_stopped_workspace_archive(self, app, destination):
        """Copy the final Boat snapshot without resuming an auto-stopped app."""
        target = Path(destination)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        backup_free_space(target.parent)
        snapshot = (await self.api(app, "GET", "/snapshots/latest")).get("snapshot")
        if not isinstance(snapshot, dict) or snapshot.get("sandboxId") != app["sandbox_id"]:
            raise BoatError("Stopped workspace snapshot unavailable")
        snapshot_id = identifier(snapshot.get("id"), "snapshot ID")
        partial = None
        try:
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
                partial = Path(out.name)
                async with self.http.stream(
                    "GET", f"/snapshots/{snapshot_id}/files", headers=self.headers(app),
                    params={"path": "workspace"}, timeout=90,
                ) as response:
                    response.raise_for_status()
                    if response.headers.get("X-Snapshot-Entry-Kind") != "dir":
                        raise BoatError("Stopped workspace snapshot is not a directory")
                    size = 0
                    async for chunk in response.aiter_bytes(65536):
                        size += len(chunk)
                        if size > ARCHIVE_LIMIT:
                            raise BoatError("Stopped workspace snapshot exceeded its limit")
                        backup_free_space(target.parent, len(chunk))
                        out.write(chunk)
                    if not size:
                        raise BoatError("Stopped workspace snapshot is empty")
                out.flush()
                os.fsync(out.fileno())
            partial.replace(target)
        except (httpx.HTTPError, OSError):
            raise BoatError("Stopped workspace snapshot export failed") from None
        finally:
            if partial:
                partial.unlink(missing_ok=True)

    async def close(self):
        await self.http.aclose()


class LocalMockBoatClient(SandboxClient):
    """Loopback demo service and real workspace primitives for development/tests."""
    poll_interval = 0.02

    def __init__(self, root, turn_delay=0.08):
        self.root = Path(root).resolve()
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.turn_delay = turn_delay
        self.resume_calls = Counter()
        self.overlap_peak = Counter()
        self.turns = {}
        self.services = {}

    def workspace(self, app):
        return self.root / identifier(app["sandbox_id"], "sandbox ID")

    async def allocate(self, slug, key):
        sandbox_id = "mock-" + identifier(key, "allocation key")
        self.workspace({"sandbox_id": sandbox_id}).mkdir(mode=0o700, exist_ok=True)
        return sandbox_id

    async def provision(self, app, *, seed_demo):
        if seed_demo and not (self.workspace(app) / ".git").exists():
            await self.exec(app, INIT)

    async def state(self, app):
        if not app.get("sandbox_id"):
            return "maintenance"
        return "stopped" if (self.workspace(app) / ".stopped").exists() else "running"

    async def resume(self, app):
        self.resume_calls[app["name"]] += 1
        await asyncio.sleep(0.04)
        (self.workspace(app) / ".stopped").unlink(missing_ok=True)

    async def stop(self, app):
        await self.stop_service(app)
        await self.interrupt(app)
        (self.workspace(app) / ".stopped").touch()

    def env(self, app):
        return {"PATH": os.defpath, "HOME": str(self.workspace(app)),
                "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}

    async def start_service(self, app, port=PORT):
        sandbox_id = app["sandbox_id"]
        service = self.services.get(sandbox_id)
        if service and service[0].returncode is None:
            return
        command = [sys.executable, "service.py", "--port", "0"]
        if app.get("service_command"):
            command = ["sh", "-c", "exec " + app["service_command"]]
        process = await asyncio.create_subprocess_exec(
            *command, cwd=self.workspace(app), env=self.env(app),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            bound_port = int(await asyncio.wait_for(process.stdout.readline(), 3))
        except BaseException as exc:
            if process.returncode is None:
                process.kill()
            await process.wait()
            if isinstance(exc, asyncio.CancelledError):
                raise
            raise BoatError("Mock app failed to start") from None
        self.services[sandbox_id] = process, bound_port

    async def stop_service(self, app):
        service = self.services.pop(app["sandbox_id"], None)
        if service and service[0].returncode is None:
            service[0].terminate()
            await service[0].wait()

    async def wait_service(self, app, port):
        await self.url(app, port)

    async def url(self, app, port):
        service = self.services.get(app["sandbox_id"])
        if not service:
            raise BoatError("Mock service is down")
        return httpx.URL(f"http://127.0.0.1:{service[1]}")

    def invalidate(self, app, port=None):
        pass

    async def exec(self, app, script, *, workspace=True, timeout=30):
        process = await asyncio.create_subprocess_exec(
            "sh", "-eu", "-c", script, cwd=self.workspace(app), env=self.env(app),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            out, _ = await asyncio.wait_for(process.communicate(), timeout)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode:
            raise BoatError("Workspace command failed")
        return out.decode().strip()

    async def dispatch_prompt(self, app, instruction, request_id):
        sandbox_id = app["sandbox_id"]
        active = sum(other == sandbox_id and not task.done() for other, task in self.turns.values())
        self.overlap_peak[app["name"]] = max(self.overlap_peak[app["name"]], active + 1)

        async def edit():
            await asyncio.sleep(self.turn_delay)
            workspace = self.workspace(app)
            (workspace / "message.txt").write_text(instruction + "\n")
            with sqlite3.connect(workspace / "data/app.db") as db:
                db.execute("INSERT INTO notes VALUES (?)", (instruction,))
            (workspace / ".git/commons-steward" / f"{request_id}.summary").write_text("Updated the message.")

        run_id = str(request_id)
        self.turns[run_id] = sandbox_id, asyncio.create_task(edit())
        return run_id

    async def turn_status(self, app, run_id):
        entry = self.turns.get(run_id)
        if entry is None:
            return "interrupted"
        _, task = entry
        if not task.done():
            return "running"
        if task.cancelled():
            return "interrupted"
        return "failed" if task.exception() else "finished"

    async def interrupt(self, app):
        tasks = [task for sandbox, task in self.turns.values() if sandbox == app["sandbox_id"] and not task.done()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def export_workspace_archive(self, app, destination):
        target = Path(destination)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        backup_free_space(target.parent)
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
            partial = Path(out.name)
        try:
            await self.exec(app, f"{ARCHIVE.strip()} {shlex.quote(str(partial))} .")
            partial.replace(target)
        finally:
            partial.unlink(missing_ok=True)

    export_stopped_workspace_archive = export_workspace_archive

    async def close(self):
        for sandbox_id in list(self.services):
            await self.stop_service({"sandbox_id": sandbox_id})
        for sandbox_id in {sandbox for sandbox, _ in self.turns.values()}:
            await self.interrupt({"sandbox_id": sandbox_id})
