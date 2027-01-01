#!/usr/bin/env python3
"""Import an existing private archive into a portable package. Never downloads.

The package lists every game whose page is in the archive (Sprint, Marathon and
Battle) and shares one content-addressed asset table between them.
"""
import argparse
import hashlib
import json
import re
import shutil
import zlib
from pathlib import Path

# Archive page name -> (catalog game id, title).
GAMES = {"sprint": ("sprint", "Sprint"), "marathon": ("marathon", "Marathon"), "battle2p": ("battle", "Battle")}
FAST_RATES = [0, 60, 100, 144, 240]
API_URL = re.compile(rb"https?://([a-z0-9.-]+\.[a-z]{2,})/api\b")


def api_hosts(movie: bytes) -> set[str]:
    """Hosts whose /api a movie names. Some movies call a built-in host instead of their apiUrl."""
    if movie[:3] == b"CWS":
        movie = zlib.decompress(movie[8:])
    elif movie[:3] != b"FWS":
        return set()  # LZMA movies are not scanned; none are in the current archive
    return {host.decode() for host in API_URL.findall(movie)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--wire-key-file", required=True, type=Path)
    parser.add_argument("--overrides", type=Path, help="Locally built replacement files, keyed by archive host/path")
    parser.add_argument("--ruffle", required=True, type=Path)
    args = parser.parse_args()
    if not 4 <= len(args.wire_key_file.read_text().strip().encode()) <= 56:
        parser.error("wire key must contain 4–56 bytes")
    source = args.archive
    destination = args.destination
    if destination.exists():
        parser.error("destination must not already exist")
    index = {}
    if (source / "index.json").exists():
        index.update(json.loads((source / "index.json").read_text()))
    for line in (source / "index.jsonl").read_text().splitlines():
        row = json.loads(line)
        index[row["key"]] = row
    # Source hostnames belong to the private package, never runtime configuration.
    pages = {}
    for key, value in index.items():
        match = re.fullmatch(r"([^/]+)/games/([a-z0-9]+)", key)
        if match and match.group(2) in GAMES and value["status"] == 200:
            pages[match.group(2)] = (match.group(1), value)
    if "sprint" not in pages:
        parser.error("archive must contain the Sprint page")
    origin = pages["sprint"][0]
    if any(host != origin for host, _ in pages.values()):
        parser.error("game pages must share one origin")
    assets = {}
    origins = {}
    replaced = set()
    hosts = set()
    destination.mkdir(parents=True)
    (destination / "files").mkdir()
    for key, entry in index.items():
        if entry["status"] != 200:
            continue
        host, path = key.split("/", 1)
        if host != origin:
            continue  # Opponent recordings are not packaged; Battle falls back to its built-in AI.
        # Website HTML and scripts are replaced by the Commons page.
        if entry.get("contentType", "").split(";")[0] in {"text/html", "text/javascript", "application/javascript"}:
            continue
        alias = origins.setdefault(host, "main" if host == origin else f"source{len(origins)}")
        logical = alias + "/" + path.split("?", 1)[0]
        blob = source / "files" / entry["file"]
        if args.overrides:
            override_root = args.overrides.resolve()
            candidate = (override_root / key.split("?", 1)[0]).resolve()
            if not candidate.is_relative_to(override_root):
                parser.error("override path escaped its directory")
            if candidate.is_file():
                blob = candidate
                replaced.add(logical)
        content = blob.read_bytes()
        if logical.endswith(".swf"):
            hosts.update(api_hosts(content))
        digest = hashlib.sha256(content).hexdigest()
        target = destination / "files" / digest
        if not target.exists():
            shutil.copyfile(blob, target)
        assets[logical] = {"file": digest, "content_type": entry["contentType"]}
    games = {}
    for page_name, (_, page) in sorted(pages.items(), key=lambda item: list(GAMES).index(item[0])):
        game_id, title = GAMES[page_name]
        html = (source / "files" / page["file"]).read_text()
        match = re.search(r'embedSWF\("https?://([^"]+?)(?:\?[^"]*)?"', html)
        if not match:
            parser.error(f"{title} entry point not found")
        host, path = match.group(1).split("/", 1)
        entry = origins.get(host, "") + "/" + path
        if entry not in assets:
            parser.error(f"{title} movie missing from archive")
        games[game_id] = {
            "title": title, "entry": entry,
            # Only a timing-corrected movie may run faster than its own rate.
            "frame_rates": FAST_RATES if entry in replaced else [0],
            "callbacks": {name: ("result" if "ShowResults" in name else "error" if "ShowHome" in name else "ignore")
                          for name in re.findall(r"function (js_[A-Za-z0-9_]+)\(", html)},
        }
    shutil.copytree(args.ruffle, destination / "player")
    # The frame sends these hosts' /api to the Commons game API; their other paths stay blocked.
    manifest = {"version": 3, "games": games, "origins": origins, "assets": assets,
                "api_hosts": sorted(hosts - set(origins)),
                "wire_key": args.wire_key_file.read_text().strip(),
                "provenance": "Private imported archive. Original authorship and distribution terms remain applicable."}
    (destination / "manifest.json").write_text(json.dumps(manifest))
    print(f"Imported {len(games)} games and {len(assets)} files into {destination}")


if __name__ == "__main__":
    main()
