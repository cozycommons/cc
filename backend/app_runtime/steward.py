"""Durable per-app mailbox and serialized workspace maintenance."""
import asyncio
from collections import defaultdict
import logging
from pathlib import Path
import re
import shlex
import time

from .boat_client import BoatError, backup_free_space
from .core import allowed
from .proxy import UNAVAILABLE

logger = logging.getLogger(__name__)
WORKSPACE_HELPER = Path(__file__).with_name("steward_workspace.py").read_text()
CHECKPOINTS = ".git/commons-steward"
TERMINAL_TURNS = {"finished", "failed", "interrupted"}
BACKUP_RETENTION = 5
RUNTIME_PATHS = (
    ":(top)data", ":(top).undo", ":(glob)**/uploads", ":(glob)**/uploads/**",
    *(f":(glob,icase)**/*.{extension}{suffix}"
      for extension in ("db", "sqlite", "sqlite3") for suffix in ("", "-wal", "-shm")),
)
RUNTIME_PATHS_SHELL = shlex.join(RUNTIME_PATHS)
CODE_PATHS = shlex.join((".", *(path.replace(":(", ":(exclude,", 1) for path in RUNTIME_PATHS)))


class StewardConflict(RuntimeError):
    pass


def commit(message):
    # Runtime state stays out of Git even for older apps without this ignore.
    return f"""
paths="$(mktemp)"
trap 'rm -f -- "$paths"' EXIT
git ls-files --modified --deleted --others --exclude-standard -z -- {CODE_PATHS} > "$paths"
# Update exact paths so a tracked file replaced by a directory cannot stage its contents.
git update-index --add --remove -z --stdin < "$paths"
if ! git diff --cached --quiet -- {CODE_PATHS}; then
    git -c user.name='Cozy Steward' -c user.email=steward@localhost \
        commit -qm {shlex.quote(message)} -- {CODE_PATHS}
fi
git rev-parse HEAD
"""


def sqlite_command(action, checkpoint):
    path = shlex.quote(f"{CHECKPOINTS}/{checkpoint}")
    return f"python3 - {action} {path} <<'COZY_SQLITE'\n{WORKSPACE_HELPER}\nCOZY_SQLITE"


class Steward:
    def __init__(self, store, boat, wake, backup_root, *, backup_interval=1800):
        self.store, self.boat, self.wake = store, boat, wake
        self.backup_root = Path(backup_root)
        self.backup_interval = backup_interval
        self.mutations = defaultdict(asyncio.Lock)
        self.workers = {}
        self.backup_worker = None

    def query(self, sql, *params):
        with self.store.lock:
            cursor = self.store.db.execute(sql, params)
            rows = [dict(zip([c[0] for c in cursor.description], row)) for row in cursor] if cursor.description else []
            self.store.db.commit()
            return rows

    def one(self, sql, *params):
        return next(iter(self.query(sql, *params)), None)

    def history(self, name):
        return self.query("""
            SELECT r.id, r.kind, r.instruction, r.status, r.summary, r.commit_sha, r.created_at,
                   r.cancel_requested, c.id AS checkpoint_id, c.undone
            FROM steward_requests r LEFT JOIN steward_checkpoints c ON c.id = r.id
            WHERE r.app = ? ORDER BY r.id DESC LIMIT 50
        """, name)

    def submit(self, app, actor, kind, key, *, instruction=None, checkpoint=None):
        name = app["name"]
        required = "owner" if kind == "restore-data" else "contributor"
        with self.store.lock:
            current = self.store.get(name)
            if not current or not allowed(current, actor, required):
                raise StewardConflict("App access changed")
            existing = self.one(
                """SELECT id, kind, instruction, target FROM steward_requests
                   WHERE app = ? AND actor = ? AND idempotency_key = ?""", name, actor, key,
            )
            if existing:
                if (kind, instruction, checkpoint) != (existing["kind"], existing["instruction"], existing["target"]):
                    raise StewardConflict("Idempotency key already used")
                return existing["id"]
            if not current.get("sandbox_id") or current["status"] in UNAVAILABLE:
                raise StewardConflict("App unavailable")
            if checkpoint is not None and not self.one(
                "SELECT id FROM steward_checkpoints WHERE id = ? AND app = ? AND sandbox_id = ?",
                checkpoint, name, current["sandbox_id"],
            ):
                raise StewardConflict("Checkpoint unavailable")
            if self.one("""SELECT COUNT(*) AS count FROM steward_requests
                           WHERE app = ? AND status IN ('queued', 'running')""", name)["count"] >= 32:
                raise StewardConflict("Steward mailbox is full")
            row = self.one("""
                INSERT INTO steward_requests(app, actor, sandbox_id, kind, idempotency_key, instruction, target)
                VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id
            """, name, actor, current["sandbox_id"], kind, key, instruction, checkpoint)
        self.kick(name)
        return row["id"]

    def cancel(self, name, request_id):
        row = self.one("""
            UPDATE steward_requests SET cancel_requested = 1,
                status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END
            WHERE id = ? AND app = ? AND kind = 'prompt' AND status IN ('queued', 'running')
            RETURNING id
        """, request_id, name)
        if not row:
            raise StewardConflict("Steward request is no longer active")
        self.kick(name)

    def kick(self, name):
        worker = self.workers.get(name)
        if worker is None or worker.done():
            self.workers[name] = asyncio.create_task(self.drain(name))

    def start(self):
        for row in self.query("SELECT DISTINCT app FROM steward_requests WHERE status IN ('queued','running')"):
            self.kick(row["app"])
        self.backup_worker = asyncio.create_task(self.backup_loop())

    def active(self, name):
        return self.one("SELECT id FROM steward_requests WHERE app = ? AND status IN ('queued', 'running')", name)

    def live(self, row, role="contributor"):
        app = self.store.get(row["app"])
        if (app and app.get("sandbox_id") == row["sandbox_id"] and app["status"] not in UNAVAILABLE
                and allowed(app, row["actor"], role)):
            return app
        return None

    async def drain(self, name):
        async with self.mutations[name]:
            while True:
                row = self.one("""
                    SELECT * FROM steward_requests WHERE app = ? AND status IN ('queued','running')
                    ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, id LIMIT 1
                """, name)
                if not row:
                    return
                app = self.store.get(name)
                delay = (app or {}).get("wake_after", 0) - time.time()
                if row["status"] == "queued" and delay > 0:
                    await asyncio.sleep(min(delay, 2))
                    continue
                self.query("UPDATE steward_requests SET status = 'running' WHERE id = ?", row["id"])
                try:
                    if row["kind"] == "prompt":
                        status, summary, sha = await self.prompt(row)
                    else:
                        status, summary, sha = await self.change_checkpoint(row)
                except (BoatError, OSError, TimeoutError, StewardConflict):
                    current = self.one("SELECT run_id, turn_end FROM steward_requests WHERE id = ?", row["id"])
                    if current["run_id"] and not current["turn_end"]:
                        # A missing dispatch response or temporarily unavailable
                        # status cannot prove that the sandbox agent is idle.
                        self.query("UPDATE steward_requests SET summary = ? WHERE id = ?",
                                   "Waiting to confirm the Boat turn. Cancel to recover an unconfirmed dispatch.",
                                   row["id"])
                        await asyncio.sleep(2)
                        continue
                    status, summary, sha = "failed", "Workspace operation failed. Inspect the app before retrying.", None
                self.query("""
                    UPDATE steward_requests SET status = ?, summary = ?, commit_sha = ? WHERE id = ?
                """, status, summary, sha, row["id"])

    async def checkpoint(self, app, row):
        request_id = row["id"]
        sha = await self.boat.exec(app, commit(f"Before steward request {request_id}"))
        if not re.fullmatch(r"[a-f0-9]{40,64}", sha):
            raise BoatError("Git checkpoint unavailable")
        await self.boat.exec(app, sqlite_command("backup", request_id), timeout=120)
        self.query("""INSERT INTO steward_checkpoints(id, app, sandbox_id, commit_sha)
                      VALUES (?, ?, ?, ?)""", request_id, app["name"], app["sandbox_id"], sha)

    def cancelled(self, row):
        return self.one("SELECT cancel_requested FROM steward_requests WHERE id = ?", row["id"])["cancel_requested"]

    async def prompt(self, row):
        request_id, run_id = row["id"], row["run_id"]
        app = self.store.get(row["app"])
        if not app or app.get("sandbox_id") != row["sandbox_id"]:
            self.query("UPDATE steward_requests SET turn_end = 'interrupted' WHERE id = ?", request_id)
            return "cancelled", "App sandbox changed.", None
        if not run_id:
            if row["status"] == "running":
                return "failed", "Manager restarted before dispatch.", None
            if not self.live(row) or self.cancelled(row):
                return "cancelled", "Request cancelled or access changed.", None
            await self.wake.ensure(app)
            await self.checkpoint(app, row)
            if not self.live(row) or self.cancelled(row):
                return "cancelled", "Request cancelled or access changed.", None
            self.query("UPDATE steward_requests SET run_id = '?' WHERE id = ?", request_id)
            try:
                run_id = await self.boat.dispatch_prompt(app, row["instruction"], request_id)
            except BoatError as exc:
                if exc.rejected:
                    self.query("UPDATE steward_requests SET turn_end = 'failed' WHERE id = ?", request_id)
                raise
            self.query("UPDATE steward_requests SET run_id = ? WHERE id = ?", run_id, request_id)
        if run_id == "?" and not row["turn_end"]:
            if self.cancelled(row) or not self.live(row):
                return await self.recover_turn(app, request_id)
            raise BoatError("Unconfirmed dispatch")
        status = row["turn_end"]
        interrupt_sent = False
        while status not in TERMINAL_TURNS:
            cancel_requested = self.cancelled(row) or not self.live(row)
            try:
                status = await self.boat.turn_status(app, run_id)
            except BoatError as exc:
                if exc.status == 404 or cancel_requested or self.cancelled(row) or not self.live(row):
                    return await self.recover_turn(app, request_id)
                raise
            if status in TERMINAL_TURNS:
                self.query("UPDATE steward_requests SET turn_end = ? WHERE id = ?", status, request_id)
                break
            if not interrupt_sent and cancel_requested:
                await self.boat.interrupt(app)
                interrupt_sent = True
            await asyncio.sleep(self.boat.poll_interval)
        if status != "finished":
            return ("cancelled" if status == "interrupted" else "failed"), f"Steward turn {status}.", None
        if not self.live(row):
            return "cancelled", "App access changed during the turn.", None
        sha = await self.boat.exec(app, commit(f"Steward request {request_id}"))
        summary_path = f"{CHECKPOINTS}/{request_id}.summary"
        summary = await self.boat.exec(app, f"if [ -f {summary_path} ]; then head -c 4000 {summary_path}; fi")
        async with self.wake.locks[app["name"]]:
            if self.live(row):
                await self.boat.stop_service(app)
                await self.wake.start_service(app)
        return "succeeded", summary or "Steward completed the request.", sha

    async def recover_turn(self, app, request_id):
        async with self.wake.locks[app["name"]]:
            if await self.boat.state(app) != "stopped":
                try:
                    await self.boat.interrupt(app)
                except BoatError:
                    # Stopping the sandbox establishes the turn boundary.
                    pass
                await self.boat.stop(app)
            self.wake.set_status(app, "stopped", wake_after=time.time() + self.boat.uncertain_stop_seconds)
        self.query("UPDATE steward_requests SET turn_end = 'interrupted' WHERE id = ?", request_id)
        return "cancelled", "Sandbox stopped after an unconfirmed turn.", None

    async def change_checkpoint(self, row):
        if row["status"] == "running":
            return "failed", "Manager restarted during the operation. Inspect the app before retrying.", None
        restore = row["kind"] == "restore-data"
        role = "owner" if restore else "contributor"
        app = self.live(row, role)
        if not app:
            return "cancelled", "App access changed.", None
        checkpoint = self.one("SELECT * FROM steward_checkpoints WHERE id = ? AND app = ? AND sandbox_id = ?",
                              row["target"], row["app"], row["sandbox_id"])
        if not checkpoint or (not restore and checkpoint["undone"]):
            raise StewardConflict("Checkpoint unavailable")
        await self.wake.ensure(app)
        async with self.wake.locks[app["name"]]:
            if not self.live(row, role):
                return "cancelled", "App access changed.", None
            if restore:
                backup_free_space(self.backup_root.parent)
            self.wake.set_status(app, "maintenance", force=True)
            await self.boat.stop_service(app)
            try:
                if restore:
                    await self.boat.exec(app, sqlite_command("backup", row["id"]), timeout=120)
                    sha = await self.boat.exec(app, "git rev-parse HEAD")
                    self.query("""INSERT INTO steward_checkpoints(id, app, sandbox_id, commit_sha)
                                  VALUES (?, ?, ?, ?)""", row["id"], app["name"], app["sandbox_id"], sha)
                    await self.export_archive(app, f"before-data-restore-{row['id']}.tar.gz")
                    await self.boat.exec(app, sqlite_command("restore", checkpoint["id"]), timeout=120)
                else:
                    sha = shlex.quote(checkpoint["commit_sha"])
                    # Two-tree checkout protects untracked and locally modified files.
                    # Refuse legacy checkpoints that would change tracked runtime data.
                    await self.boat.exec(app, f"""
git diff --quiet HEAD {sha} -- {RUNTIME_PATHS_SHELL}
git read-tree -m -u HEAD {sha}
git reset --soft {sha}
""")
            finally:
                await self.wake.start_service(app)
                self.wake.set_status(app, "running", force=True)
            if not restore:
                self.query("UPDATE steward_checkpoints SET undone = 1 WHERE id = ?", checkpoint["id"])
                return "succeeded", "Code restored.", checkpoint["commit_sha"]
        return "succeeded", "SQLite data restored.", None

    async def export_archive(self, app, filename, *, stopped=False):
        directory = self.backup_root / app["name"]
        target = directory / filename
        if stopped:
            await self.boat.export_stopped_workspace_archive(app, target)
        else:
            await self.boat.export_workspace_archive(app, target)
        older = [
            path for path in directory.iterdir() if path != target
            and re.fullmatch(r"workspace(?:\.tar\.gz|-stopped\.tar)|before-data-restore-[0-9]+\.tar\.gz", path.name)
        ]
        for path in sorted(older, key=lambda path: path.stat().st_mtime_ns, reverse=True)[BACKUP_RETENTION - 1:]:
            path.unlink()

    async def archive(self, app):
        await self.export_archive(app, "workspace.tar.gz")
        with self.store.lock:
            current = self.store.get(app["name"])
            if current and current.get("sandbox_id") == app["sandbox_id"]:
                current["next_backup_at"] = time.time() + self.backup_interval
                self.store.put(current)

    async def stop(self, app, actor):
        name = app["name"]
        if self.active(name) or self.mutations[name].locked():
            raise StewardConflict("Wait for the mailbox to finish")
        async with self.mutations[name], self.wake.locks[name]:
            app = self.store.get(name)
            if not app or not app.get("sandbox_id") or app["status"] in UNAVAILABLE or not allowed(app, actor, "contributor"):
                raise StewardConflict("App unavailable")
            if await self.boat.state(app) == "stopped":
                self.wake.set_status(app, "stopped")
                return
            backup_free_space(self.backup_root.parent)
            self.wake.set_status(app, "stopping")
            try:
                await self.boat.stop_service(app)
                await self.archive(app)
                await self.boat.stop(app)
            except (BoatError, OSError, TimeoutError):
                self.wake.set_status(app, "stopped")
                raise BoatError("Sandbox stop failed") from None
            self.wake.set_status(app, "stopped", stopped_workspace_saved=True)

    async def backup_loop(self):
        while True:
            for candidate in self.store.all():
                name = candidate["name"]
                status = candidate["status"]
                if (not candidate.get("sandbox_id") or status not in {"running", "stopped"}
                        or (status == "stopped" and candidate.get("stopped_workspace_saved"))
                        or self.active(name)
                        or self.mutations[name].locked()):
                    continue
                async with self.mutations[name], self.wake.locks[name]:
                    app = self.store.get(name)
                    if app["status"] in UNAVAILABLE or app.get("sandbox_id") != candidate["sandbox_id"]:
                        continue
                    try:
                        actual = await self.boat.state(app)
                        if actual == "stopped":
                            self.wake.set_status(app, "stopped")
                            await self.export_archive(app, "workspace-stopped.tar", stopped=True)
                            self.wake.set_status(app, "stopped", stopped_workspace_saved=True)
                        elif (actual == "running" and app["status"] == "running"
                              and app.get("next_backup_at", 0) <= time.time()):
                            backup_free_space(self.backup_root.parent)
                            self.wake.set_status(app, "stopping")
                            try:
                                await self.boat.stop_service(app)
                                try:
                                    await self.archive(app)
                                finally:
                                    await self.wake.start_service(app)
                            finally:
                                self.wake.set_status(app, "running")
                    except (BoatError, OSError, TimeoutError):
                        logger.warning("Workspace backup failed for app %s", name)
            await asyncio.sleep(60)

    async def close(self):
        tasks = [*self.workers.values(), self.backup_worker]
        for task in filter(None, tasks):
            task.cancel()
        await asyncio.gather(*filter(None, tasks), return_exceptions=True)
