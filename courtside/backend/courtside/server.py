"""Static dashboard, read-only ESPN data and bounded local refresh requests."""
import gzip
import hashlib
import json
import mimetypes
import threading
import time
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit, parse_qs

from .storage import SQLiteStore, data_dir
from .snapshots import Snapshots
from .analytics_context import cached_schedule
from .today import TodayFeed
from .lab import report, worker
from . import swings, backtest, radar, breakouts, simulation, season, trades, workbench, jobs, roster_watch, trade_acceptance

BUILD = Path(__file__).resolve().parents[2] / "frontend/dist"
TODAY = TodayFeed()
# Heavy display feeds (seconds to minutes to compute): served from snapshots.py, one computation per
# route at a time. /api/today keeps its own cache; query routes and live state (jobs, watchdog,
# roster-sync) are computed per request.
SNAPSHOT_ROUTES = {"/api/simulation", "/api/radar", "/api/autopilot", "/api/plan", "/api/eye-test",
                   "/api/season", "/api/trades", "/api/free-agent-form", "/api/breakouts",
                   "/api/backtest", "/api/pundits", "/api/swings", "/api/reliability",
                   # snappy-v1 (2026-11-22): 0.3-1 s per request, and up to 2.3 s while a phone loads every feed.
                   "/api/pundit-feed", "/api/field", "/api/value-read"}
SNAPSHOTS = Snapshots(lambda: data_dir() / "snapshots")
CAPTURE_ROUTES = {
    "radar": ("/api/radar", "/api/plan", "/api/field", "/api/value-read"),
    "simulation": ("/api/simulation",),
    "season": ("/api/season",),
    "trades": ("/api/trades",),
}
PROGRESS_ROUTES = tuple(route for routes in CAPTURE_ROUTES.values() for route in routes)
FORM = {}  # form-v1 pass by radar capture and pickup-row time; settled games are read as of that capture, so it cannot go stale.
FORM_LOCK = threading.Lock()
STATIC_TEXT = {"text/html", "text/css", "text/javascript", "application/javascript", "image/svg+xml",
               "application/manifest+json"}
STATIC_GZ = {}  # sha256 prefix -> gzipped build file, compressed once per process
STATIC_LOCK = threading.Lock()


def free_agent_form(store):
    """form-v1 and snipe risk beside radar's saved snapshot. Display only; radar.py stays unchanged."""
    from . import free_agent_form, snipe_risk, swap_display
    saved = radar.report(store)
    # Radar adds its pickup rows to a saved capture later (radar.rank_pickups), so they are part of the key.
    capture = (saved.get("as_of"), (saved.get("pickup_assessment") or {}).get("as_of"))
    with FORM_LOCK:
        if capture not in FORM:
            FORM.clear()
            FORM[capture] = free_agent_form.report(store, saved)
        form = FORM[capture]
    if form.get("rows"):
        review = swap_display.for_capture(store, saved)
        form = {**form, "rows": review.candidates(form["rows"])}
    return {**form, "snipe": snipe_risk.report(saved, saved.get("events") or [])}


# snappy-v1 (2026-11-22): the fields of a depth-chart game the app shows (radar-view.pickupRole, player-sheet).
ROLE_KEYS = ("version", "status", "reason", "positions", "game_date", "fetched_at")
AHEAD_KEYS = ("id", "name", "short_name", "position", "status", "directly_ahead")


def radar_display(saved):
    """/api/radar without what no screen reads: every depth-chart entry not directly ahead (1.4 of 3.4 MB),
    the watchlist and future_watch. The saved capture keeps all of it for the engine; this is the route only."""
    def role(context):
        if not isinstance(context, dict):
            return context
        games = [{"date": g.get("date"), "ahead": [{k: a.get(k) for k in AHEAD_KEYS}
                                                   for a in g.get("ahead") or [] if a.get("directly_ahead")]}
                 for g in context.get("games") or []]
        return {**{k: context[k] for k in ROLE_KEYS if k in context}, "games": games}
    slim = {k: v for k, v in saved.items() if k not in ("watchlist", "future_watch")}
    for key in ("available", "roster_review"):
        if isinstance(slim.get(key), list):
            slim[key] = [{**c, "role_context": role(c["role_context"])} if isinstance(c, dict) and "role_context" in c
                         else c for c in slim[key]]
    return slim


def matchup_schedule(store, result):
    """Pro team ids playing on each matchup day, from the cached season schedule. Display only
    (Home's week grid); added here so the forecast and autopilot's import closure stay unchanged."""
    try:
        first, last = date.fromisoformat(result["matchup_start"]), date.fromisoformat(result["through"])
    except (KeyError, TypeError, ValueError):
        return {}
    days = cached_schedule(store, result.get("season")).get("days", {})
    dates = [(first + timedelta(days=i)).isoformat() for i in range((last - first).days + 1)]
    return {d: days[d] for d in dates if d in days}


def back_to_back(store, result):
    """Teams on the second night of a back-to-back, per matchup day: they also played the day before.

    Display only (Moves marks these games; docs/back-to-back.md). A day whose previous day is not in
    the cached schedule is left out, so a missing day reads as unknown, not as rested."""
    try:
        first, last = date.fromisoformat(result["matchup_start"]), date.fromisoformat(result["through"])
    except (KeyError, TypeError, ValueError):
        return {}
    days = cached_schedule(store, result.get("season")).get("days", {})
    found = {}
    for i in range((last - first).days + 1):
        day = first + timedelta(days=i)
        before = (day - timedelta(days=1)).isoformat()
        if day.isoformat() in days and before in days:
            found[day.isoformat()] = sorted(set(days[day.isoformat()]) & set(days[before]))
    return found


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        pathname = unquote(urlsplit(self.path).path)
        parts = pathname.split('/')
        if len(parts) != 5 or parts[:3] != ['', 'api', 'jobs'] or parts[4] != 'run':
            self.send_error(501)
            return
        if not jobs.same_origin(self.headers.get('Origin'), self.headers.get('Host')):
            self.send_error(403)
            return
        name = parts[3]
        if name not in jobs.READ_JOBS:
            self.send_error(400)
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 256 or self.headers.get('Content-Type') != 'application/json':
                raise ValueError()
            if json.loads(self.rfile.read(length)) != {}:
                raise ValueError()
        except (ValueError, TypeError):
            self.send_error(400)
            return
        store = SQLiteStore()
        try:
            status, payload = jobs.submit(store,name)
        finally:
            store.close()
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Cache-Control','no-store')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self._respond(False)

    def do_HEAD(self):
        self._respond(True)

    def _respond(self, head):
        pathname = unquote(urlsplit(self.path).path)
        if pathname in SNAPSHOT_ROUTES:
            body, content_type = SNAPSHOTS.get(pathname, lambda: self._build(pathname)[0]), "application/json"
        else:
            body, content_type = self._build(pathname)
            if body is None:
                return
        self._send(head, body, content_type)

    def _build(self, pathname):
        """One route's body and content type; (None, None) once a 404 is sent."""
        if pathname == "/api/roster-sync":
            store = SQLiteStore()
            try:
                roster_watch.viewed(datetime.now(timezone.utc))  # The app is open: poll ESPN membership faster.
                body = json.dumps(roster_watch.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/jobs":
            store = SQLiteStore()
            try:
                body = json.dumps(jobs.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/update-progress":
            body = json.dumps(update_progress()).encode()
            content_type = "application/json"
        elif pathname == "/api/today":
            body = json.dumps(TODAY.get()).encode()
            content_type = "application/json"
        elif pathname == "/api/simulation":
            store = SQLiteStore()
            try:
                result = roster_watch.annotate(store, simulation.report(store), "simulation")
                from . import streaming_forecast
                accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
                streaming = streaming_forecast.attach(store, result, *accounts[0]) if len(accounts) == 1 else None
                if isinstance(streaming, dict) and streaming.get('status') != 'unavailable':
                    from . import rival_spots  # rival-spots-v1 shadow beside streaming-v1; display only.
                    spots = rival_spots.attach(store, result, streaming, *accounts[0])
                    for key, entry in spots.pop('league', {}).items():
                        if key in streaming.get('league', {}):
                            streaming['league'][key]['rival_spots_v1'] = entry
                    streaming['rival_spots_v1'] = spots
                body = json.dumps({**result, "schedule": matchup_schedule(store, result),
                                   "back_to_back": back_to_back(store, result), "streaming": streaming}).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/swings":
            store = SQLiteStore()
            try:
                body = json.dumps(swings.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/backtest":
            result = backtest.read_only_report()
            result.pop("shrink_fit", None)
            result.pop("player_cluster_shadow", None)
            body = json.dumps(result).encode()
            content_type = "application/json"
        elif pathname == "/api/season-v2":
            from .season_v2 import private_report
            source = backtest.read_only_db()
            try:
                body = json.dumps(private_report(source)).encode()
            finally:
                source.close()
            content_type = "application/json"
        elif pathname == "/api/season":
            store = SQLiteStore()
            try:
                from . import league_standings
                result = season.report(store)
                body = json.dumps({**result, "standings": league_standings.report(store, result)}).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/trade-workbench":
            store = SQLiteStore()
            try:
                body = json.dumps(workbench.report(store, parse_qs(urlsplit(self.path).query))).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/trades":
            store = SQLiteStore()
            try:
                body = json.dumps(trade_acceptance.report(store, trades.report(store))).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/lab":
            store = SQLiteStore()
            try:
                body = json.dumps(report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/radar":
            store = SQLiteStore()
            try:
                from . import espn_links, out_starter, swap_display
                saved = roster_watch.annotate(store, radar.report(store), "radar")
                # Ids for ESPN's own add/drop page; the account's cookies never leave the store.
                saved["espn"] = espn_links.ids(store, saved)
                # The owner denylist is live, so a --deny shows before the next capture.
                from .autopilot import denylist
                names = {c["id"]: c.get("name") for c in (saved.get("roster_review") or []) + (saved.get("available") or [])}
                saved["denylist"] = denylist(store, datetime.now(timezone.utc), names)
                # radar.py is byte-protected; the empty-start hole rides its route from here.
                saved["empty_start"] = out_starter.hole(saved, datetime.now(timezone.utc),
                                                       out_starter.teams_today(store, saved.get("date")))
                # whatif-v1 (docs/whatif.md): positional need and each exact plan/pickup swap, day by day.
                from . import whatif
                saved["whatif"] = whatif.annotate(store, saved)
                if isinstance(saved.get("add_plan"), dict):  # The roster the plan was built for; the UI hides it on a mismatch.
                    # replay_inputs (about 6.8 of 10.5 MB) is for offline replays, which read the saved snapshot.
                    plan = {k: v for k, v in saved["add_plan"].items() if k != "replay_inputs"}
                    saved["add_plan"] = {**plan, "roster_ids": roster_watch.planned_ids(saved)}
                body = json.dumps(radar_display(swap_display.radar_payload(saved, swap_display.for_capture(store, saved)))).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/whatif":
            store = SQLiteStore()
            try:
                from . import whatif
                query = parse_qs(urlsplit(self.path).query)
                pick = lambda k: (query.get(k) or [None])[0]
                try:
                    result = whatif.run(store, add=pick("add"), drop=pick("drop"), next_day=pick("next_day") == "1", when=pick("when") == "1")
                except whatif.Unavailable as error:
                    result = {"version": whatif.VERSION, "blocked_reason": str(error)}
                body = json.dumps({**result, "read_only": True}).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/free-agent-form":
            store = SQLiteStore()
            try:
                body = json.dumps(free_agent_form(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/breakouts":
            store = SQLiteStore()
            try:
                body = json.dumps(breakouts.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/pundits":
            store = SQLiteStore()
            try:
                from . import judge, pundits
                body = json.dumps({**pundits.report(store), "judge": judge.report(store)}).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/pundit-feed":
            store = SQLiteStore()
            try:
                from . import pundit_feed  # pundit-feed-v1: saved videos, links and takes; display only.
                body = json.dumps(pundit_feed.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/field":
            store = SQLiteStore()
            try:
                from . import field  # field-v1: trending, top free agents, the feed and our opponents; display only.
                body = json.dumps(field.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/value-read":
            store = SQLiteStore()
            try:
                from . import value_read  # value-read-v1: market vs our value for any player; display only.
                body = json.dumps(value_read.build(store.db, datetime.now(timezone.utc))).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/reliability":
            from . import reliability
            body = json.dumps(reliability.read_only_report(all_players=True)).encode()
            content_type = "application/json"
        elif pathname == "/api/plan":
            store = SQLiteStore()
            try:
                from . import next_week  # The Plan tab: display only (docs/next-week.md#plan-tab).
                page = next_week.page(store)
                from . import swap_display
                page["move_review"] = swap_display.VERSION  # next_week.page reviews every move it shows.
                # The roster the page was planned for (Radar's snapshot); the UI hides it on a mismatch.
                page["roster_ids"] = roster_watch.snapshot_ids(store, page.get("as_of"))
                from . import trade_watch  # trade-watch-v1: stored statuses, display only.
                page["trade_watches"] = trade_watch.view(store)
                from . import lost_starts
                page["lost_starts"] = lost_starts.report(store.db)
                from . import news_watch  # news-watch-v1: owner no-timeline suggestions, display only.
                page["news_suggestions"] = news_watch.suggestions(store) if news_watch.has_tables(store.db) else []
                from . import limbo_events  # limbo-events-v1: override reminders, display only.
                page["limbo_reminders"] = limbo_events.reminders(store) if limbo_events.has_tables(store.db) else []
                from . import limbo  # limbo-v1: hold or pivot on players away with no timeline, display only.
                page["limbo"] = list(limbo.display(store).values())
                from . import stash_board  # stash-board-v1: the newest daily freeze only, display only.
                page["stash"] = stash_board.view(store)
                body = json.dumps(page).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/season-risk":
            from .games_missed import read_only_ranked
            body = json.dumps(read_only_ranked()).encode()
            content_type = "application/json"
        elif pathname == "/api/eye-test":
            store = SQLiteStore()
            try:
                from . import eye_test
                body = json.dumps(eye_test.report(store)).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/watchdog":
            store = SQLiteStore()
            try:
                from espn.reads import gateway
                from . import autopilot, watchdog_view
                # Owner-only, read-only autopilot state; this route never imports the executor.
                body = json.dumps({"alerts": watchdog_view.annotate(store, store.active_alerts()), "espn_reads": gateway().stats(),
                                   "autopilot": autopilot.report(store)}).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/autopilot":
            store = SQLiteStore()
            try:
                from . import autopilot_review, eye_test, swap_display
                # Owner-only, read-only review; outside the executor's import closure.
                review = autopilot_review.report(store)
                checks = swap_display.for_capture(store, radar.report(store))
                for run in review.get("runs") or ():
                    if run.get("status") == "shadow_swap" and run.get("step"):
                        run["step"] = checks.row(run["step"])
                body = json.dumps({**review, "eye_test": eye_test.autopilot(store, review)}).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/status":
            store = SQLiteStore()
            try:
                body = json.dumps(store.status()).encode()
            finally:
                store.close()
            content_type = "application/json"
        elif pathname == "/api/runs":
            store = SQLiteStore()
            try:
                accounts = store.db.execute("SELECT id FROM accounts").fetchall()
                payload = store.list_runs(accounts[0][0]) if len(accounts) == 1 else {"runs": [], "count": 0}
                body = json.dumps(payload).encode()
            finally:
                store.close()
            content_type = "application/json"
        else:
            target = (BUILD / (pathname.lstrip("/") or "index.html")).resolve()
            if not target.is_relative_to(BUILD.resolve()) or not target.is_file():
                self.send_error(404)
                return None, None
            body = target.read_bytes()
            content_type = mimetypes.guess_type(target)[0] or "application/octet-stream"
        return body, content_type

    def _send(self, head, body, content_type):
        status, cache, extra = 200, "no-store", []
        if content_type in STATIC_TEXT:
            # snappy-v1 (2026-11-22): the 558 KB script and 97 KB stylesheet went out uncompressed and uncached on
            # every open. Vite's /assets/ names carry a content hash, so a phone keeps them; index.html revalidates.
            headers = getattr(self, "headers", None) or {}
            encode = accepts_gzip(headers.get("Accept-Encoding", ""))
            digest = hashlib.sha256(body).hexdigest()[:32]
            tag = '"%s%s"' % (digest, "-gz" if encode else "")
            immutable = urlsplit(getattr(self, "path", "")).path.startswith("/assets/")
            cache = "private, max-age=31536000, immutable" if immutable else "no-cache"
            extra = [("ETag", tag), ("Vary", "Accept-Encoding")]
            if tag in {t.strip().removeprefix("W/") for t in headers.get("If-None-Match", "").split(",")}:
                status, body = 304, b""
            elif encode:
                with STATIC_LOCK:
                    if digest not in STATIC_GZ:
                        if len(STATIC_GZ) > 32:  # a few builds' worth; each deploy restarts the server anyway
                            STATIC_GZ.clear()
                        STATIC_GZ[digest] = gzip.compress(body, compresslevel=9, mtime=0)
                    body = STATIC_GZ[digest]
                extra.append(("Content-Encoding", "gzip"))
        elif content_type == "application/json":
            # Phones poll multi-megabyte feeds every minute over Tailscale: revalidate by ETag instead of
            # refetching, and gzip when asked. The tag names the representation, so each encoding has its own.
            headers = getattr(self, "headers", None) or {}
            encode = accepts_gzip(headers.get("Accept-Encoding", ""))
            tag = '"%s%s"' % (hashlib.sha256(body).hexdigest()[:32], "-gz" if encode else "")
            cache, extra = "no-cache", [("ETag", tag), ("Vary", "Accept-Encoding")]
            if tag in {t.strip().removeprefix("W/") for t in headers.get("If-None-Match", "").split(",")}:
                status, body = 304, b""
            elif encode:
                body = gzip.compress(body, compresslevel=5, mtime=0)
                extra.append(("Content-Encoding", "gzip"))
        self.send_response(status)
        if status == 200:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for name, value in extra:
            self.send_header(name, value)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if not head and body:
            self.wfile.write(body)


def accepts_gzip(header):
    """True when Accept-Encoding lists gzip (or *) without q=0."""
    for item in header.split(","):
        name, *params = [part.strip() for part in item.split(";")]
        q = next((part[2:] for part in params if part.startswith("q=")), "1")
        try:
            if name.lower() in {"gzip", "*"} and float(q) > 0:
                return True
        except ValueError:
            continue
    return False


class StampedServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        from . import errlog
        errlog.stamp()  # socketserver prints the request's traceback with no time
        super().handle_error(request, client_address)


def update_progress():
    """Small status feed. A browser can watch it without requesting another build."""
    progress = SNAPSHOTS.progress(PROGRESS_ROUTES)
    now = jobs.utcnow()
    with closing(SQLiteStore(read_only=True)) as store:
        for name, routes in CAPTURE_ROUTES.items():
            job = store.get_preference(f"job:{name}", {})
            started = jobs.stamp(job.get("last_run"))
            if job.get("running") and started and now-started < timedelta(seconds=jobs.LEASE):
                for route in routes:
                    if progress[route]["stage"] == "idle":
                        progress[route]["stage"] = "capturing"
    return progress


def refresh_capture_snapshots(scheduled):
    """Publish finished captures even when nobody is polling the web app."""
    store = SQLiteStore(read_only=True)
    try:
        revisions = {}
        for name in CAPTURE_ROUTES:
            history = store.get_preference(f"job:{name}", {}).get("history", ())
            revisions[name] = next((run["finished"] for run in reversed(history)
                                    if run["result"] in ("Done", "Failed")), None)
    finally:
        store.close()
    for name, routes in CAPTURE_ROUTES.items():
        for route in routes:
            revision = revisions[name]
            if route in scheduled and scheduled[route] == revision:
                continue
            if SNAPSHOTS.refresh(route, lambda path=route: object.__new__(Handler)._build(path)[0]):
                scheduled[route] = revision


def capture_snapshot_worker():
    scheduled = {}
    while True:
        refresh_capture_snapshots(scheduled)
        time.sleep(5)


def serve():
    if not (BUILD / "index.html").is_file():
        raise RuntimeError("Build the frontend first: cd frontend && npm ci && npm run build")
    print("Courtside: http://127.0.0.1:4178", flush=True)
    # `kill -USR1 <pid>` writes every thread's Python stack to server-error.log: on 2026-11-17 trades
    # spun 2 h at 95% CPU and radar starved the API, and macOS refuses to attach without root.
    import faulthandler, signal
    faulthandler.register(signal.SIGUSR1, all_threads=True)
    from . import errlog
    errlog.install()
    # The collectors and the display cache have separate schedules. Pick up their journal updates
    # here, including runs requested from Settings or completed in a separate CLI process.
    jobs.start_worker('capture_snapshots', capture_snapshot_worker)
    # Routes with no saved snapshot (a fresh data dir) compute in the background now, not on a viewer's request.
    remaining = SNAPSHOT_ROUTES.difference(route for routes in CAPTURE_ROUTES.values() for route in routes)
    SNAPSHOTS.warm(sorted(remaining), lambda route: object.__new__(Handler)._build(route)[0])
    jobs.start_worker('lab', worker)
    jobs.start_worker('radar', radar.worker)
    jobs.start_worker('breakouts', breakouts.worker)
    jobs.start_worker('simulation', simulation.worker)
    from . import roster_refresh
    jobs.start_worker('roster_refresh', roster_refresh.worker)
    jobs.start_worker('roster_watch', roster_watch.worker)
    jobs.start_worker('season', season.worker)
    jobs.start_worker('trades', trades.worker)
    from . import lineup_history
    jobs.start_worker('lineup_history', lineup_history.worker)
    StampedServer(("127.0.0.1", 4178), Handler).serve_forever()
