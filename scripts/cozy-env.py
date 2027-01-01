#!/usr/bin/env python3
import argparse
import getpass
import http.client
import json
import os
from pathlib import Path
import re
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "http://127.0.0.1:8000/api/v1"
TOKEN_PATH = Path("/etc/cozy-env/token")
KEY_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
ENV_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
SHARED_REF_RE = re.compile(r"\{\{\s*\w+\.[^{}\s]+\s*\}\}")
STORAGE_NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
SAFE_PATH_RE = re.compile(r"/[A-Za-z0-9._/-]+")
MAX_READ_TOKEN_BYTES = 4096


class Failure(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


# The token must only ever reach loopback, so ignore proxy settings and never follow a redirect.
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def call(token, method, path, body=None):
    request = urllib.request.Request(
        API + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
    )
    try:
        with HTTP.open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as err:
        hints = {401: "Coolify rejected the token", 403: "the token lacks a permission it needs"}
        raise Failure(f"{hints.get(err.code, 'Coolify refused the request')} (HTTP {err.code})") from None
    except (urllib.error.URLError, http.client.HTTPException, OSError, TimeoutError, ValueError):
        raise Failure("Coolify did not give a usable answer") from None


def read_private(prompt):
    text = getpass.getpass(prompt) if sys.stdin.isatty() else sys.stdin.read()
    text = text.rstrip("\r\n")
    if not text.strip():
        raise Failure("no value given, nothing changed")
    if any(ord(char) < 32 or ord(char) == 127 for char in text):
        raise Failure("the value must be a single line of text, nothing changed")
    return text


def load_token():
    try:
        token = TOKEN_PATH.read_text().strip()
    except FileNotFoundError:
        raise Failure("no Coolify token saved yet, run: sudo cozy-env login") from None
    except PermissionError:
        raise Failure("run this with sudo") from None
    if not token:
        raise Failure("the saved Coolify token is empty, run: sudo cozy-env login")
    return token


def save_token(token):
    TOKEN_PATH.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    pending = TOKEN_PATH.with_name("token.new")
    pending.unlink(missing_ok=True)
    fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as handle:
        handle.write(token + "\n")
    os.replace(pending, TOKEN_PATH)


def single_line(**values):
    """Refuse control characters, which could forge a second line in the audit log."""
    for name, value in values.items():
        if value and not value.isprintable():
            raise Failure(f"--{name.replace('_', '-')} must be a single line of printable text, nothing changed")


def record(message):
    import syslog

    message = "".join(char if char.isprintable() else "?" for char in message)
    syslog.openlog("cozy-env", 0, syslog.LOG_AUTH)
    syslog.syslog(syslog.LOG_NOTICE, f"{message} by={os.environ.get('SUDO_USER', 'root')}")


def find_app(token, wanted):
    apps = call(token, "GET", "/applications")
    matches = [app for app in apps if wanted in (app["uuid"], app["name"])]
    if len(matches) != 1:
        names = ", ".join(sorted(app["name"] for app in apps))
        problem = "no app is" if not matches else "more than one app is"
        raise Failure(f"{problem} called {wanted!r}. Apps: {names}")
    return matches[0]


def envs_path(app):
    return f"/applications/{urllib.parse.quote(app['uuid'], safe='')}/envs"


def shared_envs_path(project, environment):
    if not ENV_NAME_RE.fullmatch(environment or ""):
        raise Failure("invalid environment name")
    proj = urllib.parse.quote(project["uuid"], safe="")
    env = urllib.parse.quote(environment, safe="")
    return f"/projects/{proj}/environments/{env}/envs"


def live_settings(token, app):
    return [row for row in call(token, "GET", envs_path(app)) if not row.get("is_preview")]


def assert_standing_token_blind(rows):
    """Fail if the standing /etc/cozy-env/token can read plaintext secret values."""
    if any(row.get("value") is not None for row in rows):
        raise Failure(
            "the standing token in /etc/cozy-env/token can read secret values; "
            "rotate it with a read+write-only token via `cozy-env login`"
        )


def split_migratable_settings(rows, runtime_only=False):
    """Return (selected, skipped_reasons) for live env rows, never dropping keys silently."""
    selected, skipped = [], []
    for row in sorted(rows, key=lambda r: r.get("key") or ""):
        key = row.get("key") or ""
        if row.get("is_preview"):
            continue
        if row.get("is_coolify") or row.get("is_coolify_default") or key.startswith("COOLIFY_"):
            skipped.append((key or "<empty>", "coolify-managed"))
            continue
        if not KEY_RE.fullmatch(key):
            skipped.append((key or "<empty>", "unsupported-key-name"))
            continue
        if runtime_only and row.get("is_runtime") is False:
            skipped.append((key, "build-only"))
            continue
        selected.append(row)
    return selected, skipped


def verify_app_in_environment(token, project, environment, app):
    """Refuse to wire {{environment.*}} pointers unless the app actually lives in that environment."""
    if not ENV_NAME_RE.fullmatch(environment or ""):
        raise Failure("invalid environment name")
    proj = urllib.parse.quote(project["uuid"], safe="")
    env = urllib.parse.quote(environment, safe="")
    detail = call(token, "GET", f"/projects/{proj}/{env}")
    apps = detail.get("applications") if isinstance(detail, dict) else None
    if not isinstance(apps, list) or not any(a.get("uuid") == app["uuid"] for a in apps):
        raise Failure(
            f"app {app['name']!r} is not in {project['name']}/{environment}; "
            "{{environment.*}} pointers would not resolve, nothing changed"
        )


def load_read_token(path, standing_token):
    """Load a one-time read:sensitive token from a private 0600 file or interactive prompt."""
    if path:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(path, flags)
        except OSError:
            raise Failure("cannot open read token file (must exist and not be a symlink)") from None
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise Failure("read token file must be a regular file (mode 0600)")
            if st.st_mode & 0o077:
                raise Failure("read token file must be private (mode 0600)")
            if st.st_uid not in (0, os.geteuid()):
                raise Failure("read token file must be owned by root or the current user")
            try:
                standing_st = os.stat(TOKEN_PATH)
                if (st.st_dev, st.st_ino) == (standing_st.st_dev, standing_st.st_ino):
                    raise Failure("read token file must not be the standing token file")
            except FileNotFoundError:
                pass
        except BaseException:
            os.close(fd)
            raise
        try:
            with os.fdopen(fd, "r", encoding="utf-8") as handle:
                raw = handle.read(MAX_READ_TOKEN_BYTES + 1)
        except (OSError, UnicodeDecodeError):
            raise Failure("cannot read token file as UTF-8 text") from None
        if len(raw) > MAX_READ_TOKEN_BYTES:
            raise Failure("read token is too long")
        token = raw.rstrip("\r\n").strip()
        if not token or any(ord(char) < 32 or ord(char) == 127 for char in token):
            raise Failure("read token must be a single line of text, nothing changed")
    else:
        token = read_private("One-time Coolify read:sensitive token: ").strip()
    if token == standing_token.strip():
        raise Failure("read token must be a separate one-time token, not the standing write-only token")
    return token


def extract_readable_values(rows, app_name):
    """Validate read:sensitive capability and return {key: (str_value, row)} without leaking values."""
    locked = [row["key"] for row in rows if row.get("is_shown_once") and row.get("value") is None]
    if locked:
        raise Failure(
            f"locked is_shown_once keys on {app_name} cannot be read via API ({', '.join(locked)}), nothing changed"
        )
    # Coolify omits the "value" key for tokens without read:sensitive and returns "value": null for empty strings.
    if any("value" not in row for row in rows):
        raise Failure("read token cannot read secret values (needs read:sensitive scope), nothing changed")
    values = {}
    for row in rows:
        raw = row["value"]
        values[row["key"]] = ("" if raw is None else str(raw), row)
    return values


class PartialWriteFailure(Failure):
    def __init__(self, message, written_keys):
        super().__init__(message)
        self.written_keys = list(written_keys)


def write_shared_refs(token, target, pairs, shared_meta, replace=False):
    """Wire KEY={{environment.<SHARED_KEY>}} pointers with is_literal=True so Compose preserves '$'."""
    existing = {row["key"] for row in live_settings(token, target)}
    written_keys, added, updated, skipped = [], 0, 0, 0
    for key, shared_key in pairs:
        exists = key in existing
        if exists and not replace:
            skipped += 1
            continue
        meta = shared_meta.get(shared_key) or {}
        body = {
            "key": key,
            "value": f"{{{{environment.{shared_key}}}}}",
            "is_preview": False,
            # Coolify resolves {{environment.*}} even when is_literal=True, and uses the app row's
            # is_literal flag to escape '$' in Docker Compose env files.
            "is_literal": True,
            "is_multiline": bool(meta.get("is_multiline")),
            "is_runtime": True,
            "is_buildtime": False,
        }
        try:
            call(token, "PATCH" if exists else "POST", envs_path(target), body)
        except Failure as err:
            raise PartialWriteFailure(
                f"partial write on {target['name']} at key {key} ({err}); "
                f"written={','.join(written_keys) or 'none'}",
                written_keys,
            ) from None
        written_keys.append(key)
        if exists:
            updated += 1
        else:
            added += 1
    try:
        actual = {row["key"] for row in live_settings(token, target)}
    except Failure as err:
        raise PartialWriteFailure(
            f"post-write verification failed on {target['name']} ({err}); "
            f"written={','.join(written_keys) or 'none'}",
            written_keys,
        ) from None
    missing = [key for key, _ in pairs if key not in actual]
    if missing:
        raise PartialWriteFailure(
            f"wired keys missing on {target['name']} after update: {', '.join(missing)}",
            written_keys,
        )
    return added, updated, skipped, written_keys


def copy_envs(args):
    write_token = load_token()
    src = find_app(write_token, args.src_app)
    dst = find_app(write_token, args.dst_app)
    if src["uuid"] == dst["uuid"]:
        raise Failure("source and destination apps must be distinct")
    dst_detail = call(write_token, "GET", f"/applications/{urllib.parse.quote(dst['uuid'], safe='')}")
    dst_is_image = dst_detail.get("build_pack") == "dockerimage"
    src_blind = live_settings(write_token, src)
    assert_standing_token_blind(src_blind)
    src_meta, src_skipped = split_migratable_settings(src_blind, runtime_only=dst_is_image)
    dst_existing = {row["key"] for row in live_settings(write_token, dst)}
    print(f"Blind env copy {src['name']} ({src['uuid']}) -> {dst['name']} ({dst['uuid']}):")
    for row in src_meta:
        key = row["key"]
        action = ("replace" if args.replace else "skip (exists)") if key in dst_existing else "add"
        print(f"  {key}: {action}")
    for key, reason in src_skipped:
        print(f"  {key}: skipped ({reason})")
    if not args.apply:
        print(f"Preview only ({len(src_meta)} keys). Re-run with --apply and a one-time read:sensitive token.")
        return
    read_token = load_read_token(args.read_token_file, write_token)
    src_rows, _ = split_migratable_settings(live_settings(read_token, src), runtime_only=dst_is_image)
    readable = extract_readable_values(src_rows, src["name"])
    written_keys, added, updated, skipped = [], 0, 0, 0
    for row in src_rows:
        key = row["key"]
        exists = key in dst_existing
        if exists and not args.replace:
            skipped += 1
            continue
        value, _ = readable[key]
        is_multiline = bool(row.get("is_multiline")) or ("\n" in value)
        is_buildtime = False if dst_is_image else bool(row.get("is_buildtime"))
        body = {
            "key": key,
            "value": value,
            "is_preview": False,
            "is_literal": bool(row.get("is_literal", True)),
            "is_multiline": is_multiline,
            "is_runtime": bool(row.get("is_runtime", True)),
            "is_buildtime": is_buildtime,
        }
        try:
            call(write_token, "PATCH" if exists else "POST", envs_path(dst), body)
        except Failure as err:
            record(
                f"action=copy-envs partial=1 src={src['uuid']} dst={dst['uuid']} "
                f"failed_key={key} written={','.join(written_keys) or 'none'}"
            )
            raise Failure(
                f"partial copy at key {key} ({err}); already written: {', '.join(written_keys) or 'none'}"
            ) from None
        written_keys.append(key)
        if exists:
            updated += 1
        else:
            added += 1
    record(
        f"action=copy-envs src={src['uuid']} dst={dst['uuid']} added={added} updated={updated} "
        f"skipped={skipped} keys={','.join(written_keys) or 'none'}"
    )
    actual = {row["key"] for row in live_settings(write_token, dst)}
    missing = [row["key"] for row in src_rows if row["key"] not in actual]
    if missing:
        raise Failure(f"copied keys missing on {dst['name']} after update: {', '.join(missing)}")
    print(f"Copied envs to {dst['name']}: added={added}, updated={updated}, skipped={skipped}.")


def promote_shared(args):
    single_line(environment=args.environment, prefix=args.prefix)
    prefix = args.prefix or ""
    if prefix and not KEY_RE.fullmatch(prefix):
        raise Failure("--prefix must use only letters, numbers and underscores")
    write_token = load_token()
    src = find_app(write_token, args.src_app)
    project = find_project(write_token, args.project)
    target = find_app(write_token, args.target_app) if args.target_app else None
    target_is_image = False
    if target:
        verify_app_in_environment(write_token, project, args.environment, target)
        target_detail = call(write_token, "GET", f"/applications/{urllib.parse.quote(target['uuid'], safe='')}")
        target_is_image = target_detail.get("build_pack") == "dockerimage"
    shared_path = shared_envs_path(project, args.environment)
    existing_shared_rows = call(write_token, "GET", shared_path)
    assert_standing_token_blind(existing_shared_rows)
    existing_shared = {row["key"]: row for row in existing_shared_rows}
    src_blind = live_settings(write_token, src)
    assert_standing_token_blind(src_blind)
    src_meta, src_skipped = split_migratable_settings(src_blind, runtime_only=target_is_image)
    plan = []
    for row in src_meta:
        key = row["key"]
        shared_key = f"{prefix}{key}"
        if not KEY_RE.fullmatch(shared_key):
            raise Failure(f"invalid shared key name {shared_key!r}")
        plan.append((key, shared_key))
    collisions = [sk for _, sk in plan if sk in existing_shared]
    print(f"Promote {src['name']} ({src['uuid']}) -> {project['name']}/{args.environment} shared-env:")
    for key, shared_key in plan:
        status = ("check/replace" if args.replace else "exists") if shared_key in existing_shared else "create"
        arrow = f" -> {target['name']}:{key}={{{{environment.{shared_key}}}}}" if target else ""
        print(f"  {key} -> {shared_key} ({status}){arrow}")
    for key, reason in src_skipped:
        print(f"  {key}: skipped ({reason})")
    if not args.apply:
        if collisions and not args.replace:
            print(
                f"Note: {len(collisions)} shared key(s) already exist; matching values are kept as no-ops, "
                "differing values require --replace or --prefix."
            )
        print(f"Preview only ({len(plan)} keys). Re-run with --apply and a one-time read:sensitive token.")
        return
    read_token = load_read_token(args.read_token_file, write_token)
    src_rows, _ = split_migratable_settings(live_settings(read_token, src), runtime_only=target_is_image)
    readable = extract_readable_values(src_rows, src["name"])
    for key, (value, _) in readable.items():
        if SHARED_REF_RE.search(value):
            raise Failure(
                f"{key} on {src['name']} already contains a shared/vault reference; "
                "use wire-shared instead, nothing changed"
            )
    existing_shared_values = {}
    locked_shared = set()
    if collisions:
        for row in call(read_token, "GET", shared_path):
            key_name = row["key"]
            if row.get("is_shown_once") or "value" not in row:
                locked_shared.add(key_name)
            else:
                existing_shared_values[key_name] = "" if row["value"] is None else str(row["value"])
        differing = [
            sk for key, sk in plan
            if sk in existing_shared and (sk in locked_shared or existing_shared_values.get(sk) != readable[key][0])
        ]
        if differing and not args.replace:
            raise Failure(
                f"shared keys already exist with different or locked values ({', '.join(differing)}); "
                "pass --replace or choose --prefix, nothing changed"
            )
    written_shared, created, replaced, unchanged = [], 0, 0, 0
    promoted_pairs = []
    shared_meta = {k: dict(v) for k, v in existing_shared.items()}
    for row in src_rows:
        key = row["key"]
        shared_key = f"{prefix}{key}"
        if not KEY_RE.fullmatch(shared_key):
            raise Failure(f"invalid shared key name {shared_key!r}")
        value, _ = readable[key]
        is_multiline = bool(row.get("is_multiline")) or ("\n" in value)
        body = {
            "key": shared_key,
            "value": value,
            "is_literal": True,
            "is_multiline": is_multiline,
            "is_shown_once": False,
        }
        if shared_key in existing_shared:
            if (
                shared_key not in locked_shared
                and existing_shared_values.get(shared_key) == value
                and bool(existing_shared[shared_key].get("is_multiline")) == is_multiline
            ):
                unchanged += 1
                shared_meta[shared_key] = {"key": shared_key, "is_multiline": is_multiline}
                promoted_pairs.append((key, shared_key))
                continue
            env_id = existing_shared[shared_key].get("id")
            if env_id is None:
                raise Failure(f"Coolify did not return an id for existing shared key {shared_key}")
            try:
                call(write_token, "PATCH", f"{shared_path}/{urllib.parse.quote(str(env_id), safe='')}", body)
            except Failure as err:
                record(
                    f"action=promote-shared partial=1 src={src['uuid']} project={project['uuid']} "
                    f"env={args.environment} failed_key={shared_key} written={','.join(written_shared) or 'none'}"
                )
                raise Failure(
                    f"partial promote at key {shared_key} ({err}); already written: {', '.join(written_shared) or 'none'}"
                ) from None
            replaced += 1
        else:
            try:
                call(write_token, "POST", shared_path, body)
            except Failure as err:
                record(
                    f"action=promote-shared partial=1 src={src['uuid']} project={project['uuid']} "
                    f"env={args.environment} failed_key={shared_key} written={','.join(written_shared) or 'none'}"
                )
                raise Failure(
                    f"partial promote at key {shared_key} ({err}); already written: {', '.join(written_shared) or 'none'}"
                ) from None
            created += 1
        written_shared.append(shared_key)
        shared_meta[shared_key] = {"key": shared_key, "is_multiline": is_multiline}
        promoted_pairs.append((key, shared_key))
    try:
        verified_rows = call(write_token, "GET", shared_path)
    except Failure:
        record(
            f"action=promote-shared partial=1 src={src['uuid']} project={project['uuid']} "
            f"env={args.environment} created={created} replaced={replaced} "
            f"keys={','.join(written_shared) or 'none'}"
        )
        raise
    verified_shared = {row["key"]: row for row in verified_rows}
    missing_shared = [sk for _, sk in promoted_pairs if sk not in verified_shared]
    if missing_shared:
        record(
            f"action=promote-shared partial=1 src={src['uuid']} project={project['uuid']} "
            f"env={args.environment} created={created} replaced={replaced} "
            f"keys={','.join(written_shared) or 'none'}"
        )
        raise Failure(f"promoted shared keys missing after update: {', '.join(missing_shared)}")
    wired_note = ""
    if target:
        try:
            added, updated, skipped, wired_keys = write_shared_refs(
                write_token, target, promoted_pairs, shared_meta, replace=args.replace
            )
        except PartialWriteFailure as err:
            record(
                f"action=promote-shared partial=1 src={src['uuid']} project={project['uuid']} "
                f"env={args.environment} created={created} replaced={replaced} target={target['uuid']} "
                f"shared_keys={','.join(written_shared) or 'none'} "
                f"wired_keys={','.join(err.written_keys) or 'none'}"
            )
            raise
        except Failure:
            record(
                f"action=promote-shared partial=1 src={src['uuid']} project={project['uuid']} "
                f"env={args.environment} created={created} replaced={replaced} target={target['uuid']} "
                f"shared_keys={','.join(written_shared) or 'none'} wired_keys=none"
            )
            raise
        wired_note = (
            f" target={target['uuid']} wired_added={added} wired_updated={updated} "
            f"wired_skipped={skipped} wired_keys={','.join(wired_keys) or 'none'}"
        )
    record(
        f"action=promote-shared src={src['uuid']} project={project['uuid']} env={args.environment} "
        f"created={created} replaced={replaced} unchanged={unchanged} "
        f"keys={','.join(written_shared) or 'none'}{wired_note}"
    )
    print(f"Promoted {len(promoted_pairs)} keys (created={created}, replaced={replaced}, unchanged={unchanged}).")
    if target:
        print(f"Wired {target['name']} to {{{{environment.*}}}} (added={added}, updated={updated}, skipped={skipped}).")


def all_storages(raw):
    if isinstance(raw, dict):
        return (raw.get("persistent_storages") or []) + (raw.get("file_storages") or [])
    return raw or []


def add_storage(args):
    single_line(name=args.name, mount_path=args.mount_path, host_path=args.host_path)
    if not SAFE_PATH_RE.fullmatch(args.mount_path) or ".." in args.mount_path.split("/"):
        raise Failure("--mount-path must be a clean absolute path")
    if not (args.mount_path == "/data" or args.mount_path.startswith(("/var/lib/cozy-", "/tmp/cozy-"))):
        raise Failure("--mount-path must be /data or under /var/lib/cozy-* or /tmp/cozy-*")
    if args.host_path:
        if not SAFE_PATH_RE.fullmatch(args.host_path) or ".." in args.host_path.split("/"):
            raise Failure("--host-path must be a clean absolute path")
        if not args.host_path.startswith("/var/lib/cozy-"):
            raise Failure("--host-path must be under /var/lib/cozy-*")
        body = {
            "type": "file",
            "is_directory": True,
            "fs_path": args.host_path,
            "mount_path": args.mount_path,
        }
        desc = f"directory bind mount {args.host_path} -> {args.mount_path}"
        audit_extra = f"host={args.host_path}"
    else:
        if not args.name or not STORAGE_NAME_RE.fullmatch(args.name):
            raise Failure("--name is required for persistent volumes and must be lowercase alphanumeric and hyphens")
        body = {
            "type": "persistent",
            "name": args.name,
            "mount_path": args.mount_path,
        }
        desc = f"persistent volume {args.name} -> {args.mount_path}"
        audit_extra = f"name={args.name}"
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}/storages"
    existing = all_storages(call(token, "GET", path))
    if any(row.get("mount_path") == args.mount_path for row in existing):
        print(f"{app['name']}: storage for {args.mount_path} already configured (unchanged).")
        return
    print(f"{app['name']} ({app['uuid']}): add {desc}")
    if not args.apply:
        return
    call(token, "POST", path, body)
    record(f"action=add-storage app={app['uuid']} mount={args.mount_path} {audit_extra}")
    verified = all_storages(call(token, "GET", path))
    if not any(row.get("mount_path") == args.mount_path for row in verified):
        raise Failure("storage did not appear after update")
    print(f"Verified storage ({desc}) on {app['name']}.")


def wire_shared(args):
    single_line(environment=args.environment, prefix=args.prefix, keys=args.keys)
    prefix = args.prefix or ""
    if prefix and not KEY_RE.fullmatch(prefix):
        raise Failure("--prefix must use only letters, numbers and underscores")
    write_token = load_token()
    target = find_app(write_token, args.app)
    project = find_project(write_token, args.project)
    verify_app_in_environment(write_token, project, args.environment, target)
    target_detail = call(write_token, "GET", f"/applications/{urllib.parse.quote(target['uuid'], safe='')}")
    target_is_image = target_detail.get("build_pack") == "dockerimage"
    shared_path = shared_envs_path(project, args.environment)
    shared_rows = call(write_token, "GET", shared_path)
    assert_standing_token_blind(shared_rows)
    shared_by_key = {row["key"]: row for row in shared_rows}
    skipped_source = []
    if args.from_app:
        source = find_app(write_token, args.from_app)
        src_blind = live_settings(write_token, source)
        assert_standing_token_blind(src_blind)
        selected, skipped_source = split_migratable_settings(src_blind, runtime_only=target_is_image)
        keys = [row["key"] for row in selected]
    else:
        keys = [part.strip() for part in (args.keys or "").split(",") if part.strip()]
    if not keys:
        raise Failure("no keys to wire")
    pairs = []
    for key in keys:
        shared_key = f"{prefix}{key}"
        if not KEY_RE.fullmatch(key) or not KEY_RE.fullmatch(shared_key):
            raise Failure(f"invalid key name {key!r}")
        pairs.append((key, shared_key))
    missing = [sk for _, sk in pairs if sk not in shared_by_key]
    if missing:
        raise Failure(f"shared keys missing in {project['name']}/{args.environment}: {', '.join(missing)}")
    existing = {row["key"] for row in live_settings(write_token, target)}
    print(f"Wire {target['name']} ({target['uuid']}) -> {project['name']}/{args.environment} shared-env:")
    for key, shared_key in pairs:
        action = ("replace" if args.replace else "skip (exists)") if key in existing else "add"
        print(f"  {key}={{{{environment.{shared_key}}}}} ({action})")
    for key, reason in skipped_source:
        print(f"  {key}: skipped ({reason})")
    if not args.apply:
        print(f"Preview only ({len(pairs)} keys). Re-run with --apply to wire references.")
        return
    try:
        added, updated, skipped, wired_keys = write_shared_refs(
            write_token, target, pairs, shared_by_key, replace=args.replace
        )
    except PartialWriteFailure as err:
        record(
            f"action=wire-shared partial=1 app={target['uuid']} project={project['uuid']} "
            f"env={args.environment} keys={','.join(err.written_keys) or 'none'}"
        )
        raise
    except Failure:
        record(
            f"action=wire-shared partial=1 app={target['uuid']} project={project['uuid']} "
            f"env={args.environment} keys=none"
        )
        raise
    record(
        f"action=wire-shared app={target['uuid']} project={project['uuid']} env={args.environment} "
        f"added={added} updated={updated} skipped={skipped} keys={','.join(wired_keys) or 'none'}"
    )
    print(f"Wired {target['name']}: added={added}, updated={updated}, skipped={skipped}.")


def login():
    token = read_private("Coolify token (read + write only): ")
    apps = call(token, "GET", "/applications")
    for app in apps:
        if any(row.get("value") is not None for row in call(token, "GET", envs_path(app))):
            raise Failure("this token can read secret values. Create one with only read and write. Nothing saved")
    save_token(token)
    record("action=login")
    print(f"Token saved. It can see {len(apps)} apps.")


def list_settings(args):
    token = load_token()
    for row in sorted(live_settings(token, find_app(token, args.app)), key=lambda row: row["key"]):
        print(row["key"])


def set_setting(args):
    if not KEY_RE.fullmatch(args.key):
        raise Failure("setting names use only letters, numbers and underscores")
    token = load_token()
    app = find_app(token, args.app)
    exists = any(row["key"] == args.key for row in live_settings(token, app))
    if exists and not args.replace:
        if not sys.stdin.isatty():
            raise Failure(f"{args.key} already exists on {app['name']}, add --replace to change it")
        if input(f"{args.key} already exists on {app['name']}. Replace it? [y/N] ").strip().lower() != "y":
            raise Failure("nothing changed")
    body = {"key": args.key, "value": read_private(f"Value for {args.key} on {app['name']}: ")}
    if not exists:
        body.update(is_preview=False, is_literal=True, is_runtime=True, is_buildtime=args.build_time)
    call(token, "PATCH" if exists else "POST", envs_path(app), body)
    action = "replaced" if exists else "added"
    record(f"action={action} app={app['uuid']} key={args.key}")
    print(f"{action.capitalize()} {args.key} on {app['name']}. The running app still has the old settings.")
    if args.build_time:
        print(f"To apply it: coolify deploy uuid {app['uuid']}")
    else:
        print(f"To apply it: coolify app restart {app['uuid']}")


WEB_INPUTS = (
    "projects/commons/web/**", "packages/design-system/**", "packages/canvas/**",
    "packages/apartment-3d/**", "packages/cozy-perf/**", "projects/workout/frontend/src/**",
    "projects/commons/backend/arcade/bo1_web/**",
    "projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs",
    "projects/commons/backend/arcade/game_web/cozy-load.css",
    "projects/commons/backend/arcade/game_web/cozy-toy.mjs",
    "projects/commons/backend/fridge/share_games.json",
)
BACKEND_INPUTS = (
    "projects/commons/backend/**", "packages/design-system/commons/**",
    "projects/commons/web/package.json", "projects/commons/web/package-lock.json",
    "projects/commons/web/mcp-view.html", "projects/commons/web/vite.mcp-app.config.js",
    "projects/commons/web/postcss.config.js",
    *(f"projects/commons/web/src/{folder}/**" for folder in ("mcp-app", "json-render", "components/ui", "lib", "design")),
)
BUILD_INPUTS = {
    "/projects/commons/backend/Dockerfile": BACKEND_INPUTS,
    "/projects/commons/web/Dockerfile": WEB_INPUTS,
    "/projects/commons/backend/compute/Dockerfile": ("projects/commons/backend/**",),
    "/projects/commons/backend/crowdset/Dockerfile": WEB_INPUTS + (
        "projects/commons/backend/crowdset/**", "projects/commons/backend/compute/**",
        "projects/commons/backend/requirements-crowdset.txt",
    ),
}


def configure_build(args):
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}"
    current = call(token, "GET", path)
    location = current.get("dockerfile_location")
    if location not in BUILD_INPUTS or current.get("base_directory") != "/":
        raise Failure("unsupported Dockerfile or build context")
    patterns = dict.fromkeys([".dockerignore", *BUILD_INPUTS[location]])
    patterns.update(dict.fromkeys((current.get("watch_paths") or "").splitlines()))
    settings = {
        "include_source_commit_in_build": False,
        "inject_build_args_to_dockerfile": False,
        "watch_paths": "\n".join(patterns),
    }
    keys = []
    for row in live_settings(token, app):
        key = row["key"]
        if row.get("is_buildtime") and not key.startswith("VITE_") and key != "BUILD_MODE":
            if not row.get("is_runtime") or not KEY_RE.fullmatch(key):
                raise Failure("review build-only settings first")
            keys.append(key)
    print(f"{app['name']} {location}: disable commit and ARG injection, watch these paths")
    print(settings["watch_paths"])
    print("Make runtime-only:", ", ".join(sorted(keys)) or "none")
    if not args.apply:
        return
    for key in keys:
        call(token, "PATCH", envs_path(app), {"key": key, "is_preview": False, "is_buildtime": False})
        record(f"action=runtime-only app={app['uuid']} key={key}")
    call(token, "PATCH", path, settings)
    record(f"action=configure-build app={app['uuid']}")
    result = call(token, "GET", path)
    flags = result.get("settings", {})
    if (flags.get("include_source_commit_in_build") is not False
            or flags.get("inject_build_args_to_dockerfile") is not False
            or result.get("watch_paths") != settings["watch_paths"]):
        raise Failure("build settings did not match after update")
    runtime = {row["key"] for row in live_settings(token, app)
               if row.get("is_runtime") and row.get("is_buildtime") is False}
    if not runtime.issuperset(keys):
        raise Failure("runtime settings did not match after update")
    print("Verified settings. The next automatic deployment will use them.")


APP_LIMITS = {
    "/projects/commons/backend/compute/Dockerfile": {
        "limits_memory": "512m",
        "limits_cpus": "1",
        "docker_images_to_keep": 2,
    },
    "/projects/commons/backend/crowdset/Dockerfile": {
        "limits_memory": "2g",
        "limits_cpus": "2",
        "docker_images_to_keep": 2,
    },
    "/projects/commons/backend/Dockerfile": {
        "docker_images_to_keep": 2,
    },
    "/projects/commons/web/Dockerfile": {
        "docker_images_to_keep": 2,
    },
}
# Image-based apps have no Dockerfile path, so the image name selects their profile.
REGISTRY_LIMITS = {
    "ghcr.io/cozycommons/commons-web": {
        "limits_memory": "256m",
        "limits_cpus": "1",
        "docker_images_to_keep": 2,
    },
    "ghcr.io/cozycommons/commons-compute": {
        "limits_memory": "512m",
        "limits_cpus": "1",
        "docker_images_to_keep": 2,
    },
    "ghcr.io/cozycommons/commons-crowdset": {
        "limits_memory": "2g",
        "limits_cpus": "2",
        "docker_images_to_keep": 2,
        "is_stripprefix_enabled": False,
    },
    "ghcr.io/cozycommons/commons-backend": {
        "docker_images_to_keep": 2,
    },
}
CLEANUP_PROFILE = {
    "force_docker_cleanup": False,
    "docker_cleanup_threshold": 80,
    "delete_unused_volumes": False,
    "delete_unused_networks": False,
    "disable_application_image_retention": False,
}
GHCR_IMAGE_RE = re.compile(r"ghcr\.io/cozycommons/commons-(?:backend|web|compute|crowdset)")
IMAGE_TAG_RE = re.compile(r"sha-[0-9a-f]{7,40}|main")


def find_server(token, wanted):
    servers = call(token, "GET", "/servers")
    matches = [srv for srv in servers if wanted in (srv["uuid"], srv["name"])]
    if len(matches) != 1:
        names = ", ".join(sorted(srv["name"] for srv in servers))
        problem = "no server is" if not matches else "more than one server is"
        raise Failure(f"{problem} called {wanted!r}. Servers: {names}")
    return matches[0]


def configure_cleanup(args):
    token = load_token()
    server = find_server(token, args.server)
    path = f"/servers/{urllib.parse.quote(server['uuid'], safe='')}/docker-cleanup"
    current = call(token, "GET", path)
    changes = {
        key: value for key, value in CLEANUP_PROFILE.items() if current.get(key) != value
    }
    print(f"{server['name']} ({server['uuid']}) docker-cleanup:")
    for key, value in CLEANUP_PROFILE.items():
        marker = f"{current.get(key)!r} -> {value!r}" if key in changes else f"{value!r} (unchanged)"
        print(f"  {key}: {marker}")
    if not args.apply:
        return
    if changes:
        call(token, "PATCH", path, CLEANUP_PROFILE)
        record(f"action=configure-cleanup server={server['uuid']}")
    result = call(token, "GET", path)
    if any(result.get(key) != value for key, value in CLEANUP_PROFILE.items()):
        raise Failure("server docker-cleanup settings did not match after update")
    print("Verified server docker-cleanup settings.")


def configure_limits(args):
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}"
    current = call(token, "GET", path)
    if current.get("build_pack") == "dockerimage":
        source, profiles = current.get("docker_registry_image_name"), REGISTRY_LIMITS
    else:
        source, profiles = current.get("dockerfile_location"), APP_LIMITS
    if source not in profiles:
        raise Failure("unsupported Dockerfile or image for resource limits profile")
    desired = profiles[source]
    settings_keys = {"docker_images_to_keep", "is_stripprefix_enabled"}
    print(f"{app['name']} {source}: apply resource guardrails")
    for key, value in desired.items():
        cur = current.get("settings", {}).get(key) if key in settings_keys else current.get(key)
        print(f"  {key}: {cur!r} -> {value!r}")
    if not args.apply:
        return
    call(token, "PATCH", path, desired)
    record(f"action=configure-limits app={app['uuid']}")
    result = call(token, "GET", path)
    for key, value in desired.items():
        actual = result.get("settings", {}).get(key) if key in settings_keys else result.get(key)
        if str(actual) != str(value):
            raise Failure(f"resource limit {key} did not match after update")
    print("Verified resource limits. Restart or redeploy the app to enforce new container limits.")


def check_image(image, tag):
    if not GHCR_IMAGE_RE.fullmatch(image):
        raise Failure("image must be ghcr.io/cozycommons/commons-{backend,web,compute,crowdset}")
    if not IMAGE_TAG_RE.fullmatch(tag):
        raise Failure("tag must be sha-<7 to 40 hex digits> or main")


def configure_registry(args):
    check_image(args.image, args.tag)
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}"
    current = call(token, "GET", path)
    desired = {
        "docker_registry_image_name": args.image,
        "docker_registry_image_tag": args.tag,
        "docker_images_to_keep": 2,
        "include_coolify_default_variables": False,
    }
    print(f"{app['name']} ({app['uuid']}): switch registry image reference")
    print(f"  build_pack: {current.get('build_pack')!r}")
    print(f"  docker_registry_image_name: {current.get('docker_registry_image_name')!r} -> {args.image!r}")
    print(f"  docker_registry_image_tag: {current.get('docker_registry_image_tag')!r} -> {args.tag!r}")
    if not args.apply:
        return
    call(token, "PATCH", path, desired)
    record(f"action=configure-registry app={app['uuid']} image={args.image}:{args.tag}")
    result = call(token, "GET", path)
    if (result.get("docker_registry_image_name") != args.image
            or result.get("docker_registry_image_tag") != args.tag):
        raise Failure("registry image settings did not match after update")
    print(f"Verified registry reference. Deploy with: coolify deploy uuid {app['uuid']}")


def find_project(token, wanted):
    projects = call(token, "GET", "/projects")
    matches = [p for p in projects if wanted in (p["uuid"], p["name"])]
    if len(matches) != 1:
        names = ", ".join(sorted(p["name"] for p in projects))
        problem = "no project is" if not matches else "more than one project is"
        raise Failure(f"{problem} called {wanted!r}. Projects: {names}")
    return matches[0]


def create_dockerimage(args):
    check_image(args.image, args.tag)
    single_line(name=args.name, environment=args.environment, ports_exposes=args.ports_exposes,
                domains=args.domains)
    token = load_token()
    project = find_project(token, args.project)
    server = find_server(token, args.server)
    payload = {
        "project_uuid": project["uuid"],
        "server_uuid": server["uuid"],
        "environment_name": args.environment,
        "name": args.name,
        "docker_registry_image_name": args.image,
        "docker_registry_image_tag": args.tag,
        "ports_exposes": args.ports_exposes,
        "instant_deploy": False,
    }
    if args.domains:
        payload["domains"] = args.domains
    print(f"Create dockerimage app {args.name!r} in {project['name']}/{args.environment} on {server['name']}:")
    print(f"  image: {args.image}:{args.tag} ports={args.ports_exposes} domains={args.domains or '(none)'}")
    if not args.apply:
        return
    created = call(token, "POST", "/applications/dockerimage", payload)
    uuid = created.get("uuid")
    if not uuid:
        raise Failure("Coolify did not return a new application UUID")
    call(
        token,
        "PATCH",
        f"/applications/{urllib.parse.quote(uuid, safe='')}",
        {
            "is_gzip_enabled": True,
            "is_log_drain_enabled": True,
            "is_force_https_enabled": True,
            "redirect": "both",
            "docker_images_to_keep": 2,
            "include_coolify_default_variables": False,
        },
    )
    record(f"action=create-dockerimage app={uuid} name={args.name} image={args.image}:{args.tag}")
    print(f"Created {args.name} ({uuid}). Deploy with: coolify deploy uuid {uuid}")


def domain_set(text):
    return {part.strip().rstrip("/").lower() for part in (text or "").split(",") if part.strip()}


def app_setting(app, key):
    return (app.get("settings") or {}).get(key, app.get(key))


def cutover_domain(args):
    single_line(domains=args.domains, archive_name=args.archive_name, canonical_name=args.canonical_name)
    token = load_token()
    old_app = find_app(token, args.old_app)
    new_app = find_app(token, args.new_app)
    if old_app["uuid"] == new_app["uuid"]:
        raise Failure("old and new apps must be distinct")
    old_path = f"/applications/{urllib.parse.quote(old_app['uuid'], safe='')}"
    new_path = f"/applications/{urllib.parse.quote(new_app['uuid'], safe='')}"
    old_detail = call(token, "GET", old_path)
    new_detail = call(token, "GET", new_path)
    if new_detail.get("build_pack") != "dockerimage":
        raise Failure(f"new app {new_app['name']!r} build_pack is {new_detail.get('build_pack')!r}, expected 'dockerimage'")
    domains = args.domains or old_detail.get("fqdn")
    if not domains:
        raise Failure("no domains specified and old app has no fqdn")
    old_new_name = args.archive_name or f"{old_app['name']}-legacy-dockerfile"
    new_final_name = args.canonical_name or old_app["name"]
    print(f"Cut over {domains}:")
    print(f"  old: {old_app['name']} ({old_app['uuid']}) -> rename={old_new_name!r}, domains='', auto_deploy=False")
    print(f"  new: {new_app['name']} ({new_app['uuid']}) -> rename={new_final_name!r}, domains={domains!r}")
    if args.force_domain_override:
        print("  domain conflicts with other apps will be overridden (--force-domain-override)")
    if not args.apply:
        return
    call(token, "PATCH", old_path, {"name": old_new_name, "domains": "", "is_auto_deploy_enabled": False})
    record(f"action=cutover-domain-release old={old_app['uuid']} domains={domains}")
    result = call(token, "GET", old_path)
    if (result.get("name") != old_new_name or domain_set(result.get("fqdn"))
            or app_setting(result, "is_auto_deploy_enabled") is not False):
        raise Failure("the old app's settings did not match after update, the new app was not changed")
    body = {
        "name": new_final_name,
        "domains": domains,
        "redirect": "both",
        "is_force_https_enabled": True,
    }
    if args.force_domain_override:
        body["force_domain_override"] = True
    try:
        call(token, "PATCH", new_path, body)
        record(f"action=cutover-domain old={old_app['uuid']} new={new_app['uuid']} domains={domains}")
        result = call(token, "GET", new_path)
        if result.get("name") != new_final_name or domain_set(result.get("fqdn")) != domain_set(domains):
            raise Failure("its settings did not match after update")
    except Failure as err:
        raise Failure(
            f"the old app has released {domains} but the new app may not hold it: {err}. "
            "Fix the domains in Coolify before deploying either app"
        ) from None
    print(f"Verified cutover settings. Deploy {new_app['uuid']} then stop {old_app['uuid']}.")


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="cozy-env", description="Add or replace one Coolify setting without showing any values."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login", help="save the Coolify token")
    listing = commands.add_parser("list", help="show an app's setting names")
    listing.add_argument("app")
    setting = commands.add_parser("set", help="add or replace a setting; the value is prompted for or read from stdin")
    setting.add_argument("app")
    setting.add_argument("key")
    setting.add_argument("--replace", action="store_true", help="replace an existing value without asking")
    setting.add_argument("--build-time", action="store_true", help="also give a new setting to the image build")
    build = commands.add_parser("configure-build", help="preview the Commons Docker build settings")
    build.add_argument("app")
    build.add_argument("--apply", action="store_true", help="apply and verify the settings")
    cleanup = commands.add_parser("configure-cleanup", help="reconcile Coolify server Docker cleanup with cozy-disk")
    cleanup.add_argument("server")
    cleanup.add_argument("--apply", action="store_true", help="apply and verify the cleanup settings")
    limits = commands.add_parser("configure-limits", help="apply recommended memory/CPU/image retention guardrails")
    limits.add_argument("app")
    limits.add_argument("--apply", action="store_true", help="apply and verify the limits")
    registry = commands.add_parser("configure-registry", help="set GHCR image name and tag for a registry-backed app")
    registry.add_argument("app")
    registry.add_argument("--image", required=True)
    registry.add_argument("--tag", required=True)
    registry.add_argument("--apply", action="store_true", help="apply and verify the image reference")
    create_img = commands.add_parser("create-dockerimage", help="create a GHCR dockerimage app in Coolify")
    create_img.add_argument("--project", required=True)
    create_img.add_argument("--server", required=True)
    create_img.add_argument("--environment", default="production")
    create_img.add_argument("--name", required=True)
    create_img.add_argument("--image", required=True)
    create_img.add_argument("--tag", required=True)
    create_img.add_argument("--ports-exposes", default="80")
    create_img.add_argument("--domains", default="")
    create_img.add_argument("--apply", action="store_true")
    cutover = commands.add_parser("cutover-domain", help="move domains from a legacy dockerfile app to a dockerimage app")
    cutover.add_argument("--old-app", required=True)
    cutover.add_argument("--new-app", required=True)
    cutover.add_argument("--domains", default="")
    cutover.add_argument("--archive-name", default="")
    cutover.add_argument("--canonical-name", default="")
    cutover.add_argument("--force-domain-override", action="store_true",
                         help="take the domains even if Coolify says another app still uses them")
    cutover.add_argument("--apply", action="store_true")
    copy_cmd = commands.add_parser("copy-envs", help="blindly copy runtime env vars between apps without showing values")
    copy_cmd.add_argument("src_app")
    copy_cmd.add_argument("dst_app")
    copy_cmd.add_argument("--read-token-file", default="",
                          help="0600 regular file containing a one-time read:sensitive token (or omit to prompt)")
    copy_cmd.add_argument("--replace", action="store_true", help="replace existing keys on the destination app")
    copy_cmd.add_argument("--apply", action="store_true")
    promote_cmd = commands.add_parser(
        "promote-shared", help="blindly promote app runtime env vars into Coolify environment shared-env"
    )
    promote_cmd.add_argument("src_app")
    promote_cmd.add_argument("--project", required=True)
    promote_cmd.add_argument("--environment", default="production")
    promote_cmd.add_argument("--target-app", default="", help="optional app to wire to {{environment.*}}")
    promote_cmd.add_argument("--prefix", default="", help="optional shared key prefix to avoid collisions")
    promote_cmd.add_argument("--read-token-file", default="",
                             help="0600 regular file containing a one-time read:sensitive token (or omit to prompt)")
    promote_cmd.add_argument("--replace", action="store_true", help="replace existing shared/target keys")
    promote_cmd.add_argument("--apply", action="store_true")
    wire_cmd = commands.add_parser(
        "wire-shared", help="wire an app to existing {{environment.*}} shared-env keys using the write-only token"
    )
    wire_cmd.add_argument("app")
    wire_cmd.add_argument("--project", required=True)
    wire_cmd.add_argument("--environment", default="production")
    key_source = wire_cmd.add_mutually_exclusive_group(required=True)
    key_source.add_argument("--from-app", default="", help="copy key names (not values) from an existing app")
    key_source.add_argument("--keys", default="", help="comma-separated key names")
    wire_cmd.add_argument("--prefix", default="", help="optional shared key prefix")
    wire_cmd.add_argument("--replace", action="store_true", help="replace existing keys on the app")
    wire_cmd.add_argument("--apply", action="store_true")
    storage_cmd = commands.add_parser("add-storage", help="attach a persistent volume or allowlisted /var/lib/cozy-* directory mount")
    storage_cmd.add_argument("app")
    storage_cmd.add_argument("--name", default="")
    storage_cmd.add_argument("--mount-path", required=True)
    storage_cmd.add_argument("--host-path", default="")
    storage_cmd.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.command == "login":
            login()
        elif args.command == "list":
            list_settings(args)
        elif args.command == "configure-build":
            configure_build(args)
        elif args.command == "configure-cleanup":
            configure_cleanup(args)
        elif args.command == "configure-limits":
            configure_limits(args)
        elif args.command == "configure-registry":
            configure_registry(args)
        elif args.command == "create-dockerimage":
            create_dockerimage(args)
        elif args.command == "cutover-domain":
            cutover_domain(args)
        elif args.command == "copy-envs":
            copy_envs(args)
        elif args.command == "promote-shared":
            promote_shared(args)
        elif args.command == "wire-shared":
            wire_shared(args)
        elif args.command == "add-storage":
            add_storage(args)
        else:
            set_setting(args)
    except Failure as err:
        print(f"cozy-env: {err}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("\ncozy-env: cancelled", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
