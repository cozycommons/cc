"""Build the ranked-match corpus that meta.py turns into per-rank baselines.

--mode ladder (default) snowballs out from your own lobbies: it repeatedly picks
an uncrawled player from the rank (Iron .. Radiant) with the fewest stored
matches, preferring players seen on KAY/O, and stores their recent competitive
games. Lobbies mix neighbouring ranks, so the frontier spreads up and down the
ladder until every rank has --per-rank matches.

--mode top pulls the leaderboard's top players, then the histories of every
Immortal+ player seen on KAY/O in those lobbies.

Matches are stored compacted (only the fields the coach reads, ~20 KB) as
data/meta/matches/<id>.json.gz. The free key yields ~30 matches per minute.

Run: python3 meta_ingest.py --per-rank 250 --budget 300
Then: python3 meta.py   (rebuilds data/meta/baseline.json)
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import tempfile
import threading
import time
from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from meta import RANKS, lobby_rank, rank_of_tier
from server import DATA, HENRIK, api_key

Json = dict[str, Any]
IMMORTAL = 24  # competitive tier id of Immortal 1
KAYO = "KAY/O"
MIN_INTERVAL = 60 / 29  # one rate-limit unit; the free key allows 30 per minute
HISTORY_COST = 10  # a match-history page drains about one unit per match returned (measured: ~3 pages/min max)
COMPACT_VERSION = 2
SHOT_TOTALS = ("headshots", "bodyshots", "legshots")


class Client:
    """Rate-limited HenrikDev GETs, safe to share across worker threads.

    Requests are spaced by their rate-limit cost, so the free tier yields about 30
    matches per minute. A history page also takes ~17 s server-side, so two
    workers keep the limit saturated."""

    def __init__(self, budget: int, before_get: Callable[[], None] | None = None) -> None:
        self.budget = budget
        self.used = 0
        self.next_slot = 0.0
        self.lock = threading.Lock()
        self.before_get = before_get

    def slot(self, cost: int) -> bool:
        with self.lock:
            if self.used >= self.budget:
                return False
            self.used += 1
            start = max(time.time(), self.next_slot)
            self.next_slot = start + cost * MIN_INTERVAL
        time.sleep(max(0.0, start - time.time()))
        return True

    def get(self, path: str, cost: int = 1, **query: Any) -> Json | None:
        """One rate-limited GET; None once the budget is spent or for a player HenrikDev can't serve."""
        url = f"{HENRIK}{path}?{urllib.parse.urlencode(query)}"
        for _attempt in range(4):
            if not self.slot(cost):
                return None
            if self.before_get is not None:
                self.before_get()
            req = urllib.request.Request(url, headers={"Authorization": api_key(), "User-Agent": "tape-client"})
            try:
                with urllib.request.urlopen(req, timeout=90) as resp:
                    return json.load(resp)
            except urllib.error.HTTPError as err:
                if err.code == 429 or err.code >= 500:
                    wait = int(err.headers.get("x-ratelimit-reset") or 30)
                    with self.lock:  # push every worker back, not just this one
                        self.next_slot = max(self.next_slot, time.time() + wait)
                    continue
                print(f"  skip {path}: {err.code}")
                return None
            except (urllib.error.URLError, TimeoutError) as err:
                print(f"  retry {path}: {err}")
                time.sleep(10)
        return None


def ref(p: Json | None) -> Json | None:
    return None if not p else {"puuid": p.get("puuid"), "team": p.get("team")}


def locations(rows: list[Json] | None) -> list[Json]:
    return [{"player": ref(pl["player"]), "location": pl["location"], "view_radians": pl.get("view_radians")} for pl in rows or []]


def compact_event(e: Json | None) -> Json | None:
    if not e:
        return None
    return {
        "round_time_in_ms": e.get("round_time_in_ms"),
        "site": e.get("site"),
        "location": e.get("location"),
        "player": ref(e.get("player")),
        "player_locations": locations(e.get("player_locations")),
    }


def damage_event(event: Json) -> Json:
    return {
        "puuid": (event.get("player") or {}).get("puuid") or event.get("puuid"),
        **{key: event.get(key) for key in ("damage", *SHOT_TOTALS)},
    }


def player_stats(player: Json) -> Json:
    stats = player.get("stats") or {}
    damage = stats.get("damage") or {}
    return {**{key: stats.get(key) for key in SHOT_TOTALS},
            "damage": {key: damage.get(key) for key in ("dealt", "received")}}


def compact(m: Json) -> Json:
    """Keep the coaching inputs without player names, tags or cosmetics."""
    md = m["metadata"]
    return {
        "compact_version": COMPACT_VERSION,
        "metadata": {
            "match_id": md["match_id"],
            "map": {"name": md["map"]["name"]},
            "started_at": md.get("started_at"),
            "game_version": md.get("game_version"),
            "queue": {"id": (md.get("queue") or {}).get("id")},
            "region": md.get("region"),
        },
        "players": [
            {
                "puuid": p["puuid"],
                "team_id": p["team_id"],
                "agent": {"name": p["agent"]["name"]},
                "tier": {"id": (p.get("tier") or {}).get("id"), "name": (p.get("tier") or {}).get("name")},
                "ability_casts": p.get("ability_casts"),
                "stats": player_stats(p),
            }
            for p in m["players"]
        ],
        "teams": [{"team_id": t["team_id"], "won": t.get("won"), "rounds": t.get("rounds")} for t in m.get("teams") or []],
        "rounds": [
            {
                "id": r["id"],
                "winning_team": r.get("winning_team"),
                "winning_team_role": r.get("winning_team_role"),
                "result": r.get("result"),
                "plant": compact_event(r.get("plant")),
                "defuse": compact_event(r.get("defuse")),
                "stats": [
                    {
                        "player": ref(s["player"]),
                        "stats": {k: (s.get("stats") or {}).get(k) for k in SHOT_TOTALS},
                        "economy": {"weapon": (s.get("economy") or {}).get("weapon")},
                        "damage_events": ([damage_event(e) for e in s["damage_events"]]
                                          if s.get("damage_events") is not None else None),
                    }
                    for s in r.get("stats") or []
                ],
            }
            for r in m.get("rounds") or []
        ],
        "kills": [
            {
                "round": k["round"],
                "time_in_round_in_ms": k.get("time_in_round_in_ms"),
                "killer": ref(k["killer"]),
                "victim": ref(k["victim"]),
                "assistants": ([ref(p) for p in k["assistants"] if p]
                               if k.get("assistants") is not None else None),
                "location": k.get("location"),
                "weapon": {"name": (k.get("weapon") or {}).get("name"), "type": (k.get("weapon") or {}).get("type")},
                "player_locations": locations(k.get("player_locations")),
            }
            for k in m.get("kills") or []
        ],
    }


def write_compact(path: Path, match: Json) -> None:
    """Replace the gzip only after a complete, valid compact match is written."""
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as handle:
            tmp = Path(handle.name)
        with gzip.open(tmp, "wt", encoding="utf-8") as f:
            json.dump(compact(match), f, separators=(",", ":"))
        os.replace(tmp, path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


class Corpus:
    """Stored matches plus the crawl bookkeeping; all methods are thread-safe."""

    def __init__(self, root: Path) -> None:
        self.dir = root / "matches"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.players_path = root / "crawled_players.json"
        self.crawled: dict[str, Json] = json.loads(self.players_path.read_text()) if self.players_path.exists() else {}
        self.ids = {p.name.split(".")[0] for p in self.dir.glob("*.json.gz")}
        self.kayo_seen: Counter[str] = Counter()  # Immortal+ KAY/O players seen in stored lobbies
        self.by_rank: Counter[str] = Counter()  # stored matches per lobby rank
        # Ladder candidates: uncrawled players by their own rank, value True when seen on KAY/O.
        self.candidates: dict[str, dict[str, bool]] = defaultdict(dict)
        self.lock = threading.Lock()

    def note(self, m: Json, stored: bool = True) -> None:
        if stored and (rank := lobby_rank(m)):
            self.by_rank[rank] += 1
        for p in m["players"]:
            tier = (p.get("tier") or {}).get("id") or 0
            kayo = p["agent"]["name"] == KAYO
            if kayo and tier >= IMMORTAL:
                self.kayo_seen[p["puuid"]] += 1
            rank = rank_of_tier(tier)
            if rank and p["puuid"] not in self.crawled:
                bucket = self.candidates[rank]
                bucket[p["puuid"]] = bucket.get(p["puuid"], False) or kayo

    def add(self, m: Json) -> bool:
        mid = m["metadata"]["match_id"]
        with self.lock:
            if mid in self.ids or not m.get("kills"):
                return False
            self.ids.add(mid)
            self.note(m)
        write_compact(self.dir / f"{mid}.json.gz", m)
        return True

    def mark(self, puuid: str, source: str, pages: int) -> None:
        with self.lock:
            self.crawled[puuid] = {"source": source, "pages": pages, "at": time.strftime("%Y-%m-%d")}
            self.players_path.write_text(json.dumps(self.crawled))

    def rescan(self, seeds: list[Json]) -> None:
        """Rebuild counts and candidates from stored matches, plus your own synced matches as seeds."""
        for path in self.dir.glob("*.json.gz"):
            with gzip.open(path, "rt", encoding="utf-8") as f:
                self.note(json.load(f))
        for m in seeds:
            self.note(m, stored=False)

    def next_ladder_player(self, per_rank: int) -> str | None:
        """A player from the rank furthest below its quota, preferring KAY/O players."""
        with self.lock:
            needy = [r for r in RANKS if self.by_rank[r] < per_rank and self.candidates[r]]
            if not needy:
                return None
            rank = min(needy, key=lambda r: self.by_rank[r])
            bucket = self.candidates[rank]
            puuid = next((p for p, kayo in bucket.items() if kayo), None) or next(iter(bucket))
            for b in self.candidates.values():
                b.pop(puuid, None)
            return puuid


def crawl_player(client: Client, corpus: Corpus, region: str, puuid: str, pages: int, source: str) -> None:
    for page in range(pages):
        got = client.get(f"/valorant/v4/by-puuid/matches/{region}/pc/{puuid}", HISTORY_COST, mode="competitive", size=10, start=page * 10)
        if got is None:
            if page == 0 and client.used >= client.budget:
                return  # out of budget: leave the player for the next run
            break
        batch = got.get("data") or []
        for m in batch:
            corpus.add(m)
        if len(batch) < 10:
            break
    corpus.mark(puuid, source, pages)


def crawl(client: Client, corpus: Corpus, region: str, players: list[str], pages: int, source: str, workers: int) -> None:
    done = 0

    def one(puuid: str) -> None:
        nonlocal done
        crawl_player(client, corpus, region, puuid, pages, source)
        done += 1
        if done % 20 == 0:
            print(f"  {done}/{len(players)} {source} players, {len(corpus.ids)} matches, {client.used} requests", flush=True)

    with ThreadPoolExecutor(workers) as pool:
        list(pool.map(one, players))


def climb_ladder(client: Client, corpus: Corpus, region: str, per_rank: int, workers: int) -> None:
    """Snowball through lobbies until every rank has per_rank matches or the budget runs out."""
    running: set[Future[None]] = set()
    done = 0
    with ThreadPoolExecutor(workers) as pool:
        while True:
            while len(running) < workers and client.used < client.budget and (p := corpus.next_ladder_player(per_rank)):
                running.add(pool.submit(crawl_player, client, corpus, region, p, 1, "ladder"))
            if not running:
                break
            finished, running = wait(running, return_when=FIRST_COMPLETED)
            done += len(finished)
            if done % 10 < len(finished):
                print(f"  {done} ladder players, {client.used} requests, by rank: {dict(corpus.by_rank)}", flush=True)


def your_matches() -> list[Json]:
    return [json.loads(p.read_text(encoding="utf-8")) for p in (DATA / "matches").glob("*.json")]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mode", choices=("ladder", "top"), default="ladder")
    ap.add_argument("--per-rank", type=int, default=250, help="ladder: matches wanted per lobby rank")
    ap.add_argument("--region", default="na")
    ap.add_argument("--players", type=int, default=300, help="top: leaderboard players to sample (one page of 10 matches each)")
    ap.add_argument("--kayo-pages", type=int, default=2, help="top: pages of history per Immortal+ KAY/O player")
    ap.add_argument("--budget", type=int, default=300, help="max API requests this run (a history page is ~10 matches, ~20 s)")
    ap.add_argument("--workers", type=int, default=2, help="requests in flight; each takes ~17 s server-side")
    args = ap.parse_args()

    corpus = Corpus(DATA / "meta")
    corpus.rescan(your_matches())
    client = Client(args.budget)
    print(f"corpus: {len(corpus.ids)} matches, by lobby rank {dict(corpus.by_rank)}", flush=True)

    if args.mode == "ladder":
        climb_ladder(client, corpus, args.region, args.per_rank, args.workers)
    else:
        board = client.get(f"/valorant/v3/leaderboard/{args.region}/pc", size=max(args.players * 2, 200))
        players = [p for p in ((board or {}).get("data") or {}).get("players") or [] if p.get("puuid") and not p.get("is_anonymized")]
        todo = [p["puuid"] for p in players[: args.players] if p["puuid"] not in corpus.crawled]
        print(f"leaderboard: {len(todo)} players", flush=True)
        crawl(client, corpus, args.region, todo, 1, "leaderboard", args.workers)
        kayo = [p for p, _ in corpus.kayo_seen.most_common() if corpus.crawled.get(p, {}).get("source") != "kayo"]
        print(f"following {len(kayo)} Immortal+ KAY/O players", flush=True)
        crawl(client, corpus, args.region, kayo, args.kayo_pages, "kayo", args.workers)

    print(f"corpus: {len(corpus.ids)} matches after {client.used} requests, by lobby rank {dict(corpus.by_rank)}. Next: python3 meta.py")


if __name__ == "__main__":
    main()
