#!/usr/bin/env python3
"""Build a public snapshot of Courtside, refusing it if any private marker survives.

    scripts/export_public.py --check          # gate report over the snapshot, nothing written
    scripts/export_public.py --out DIR        # gate, then write the snapshot into a new DIR

The snapshot is the tracked files at HEAD minus PRIVATE_PATHS, raw research data and raster images, with private strings rewritten
to placeholders: the league id and name, team names (Team <id>), the home directory, git's user first name and
email, and the `marker => replacement` lines of $COURTSIDE_DATA_DIR/public-markers.txt (hosts). The gate then scans
the rewritten text for every marker plus the ones that are never rewritten: ESPN cookies and other managers' names.
Markers come from local sources at run time (the saved account, the saved league snapshot, git config), so the list
never enters the repo, and a source that cannot be read fails the gate. Hits print locations and counts only.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Decision records, handoffs, and two research memos that plan our roster against named rivals.
PRIVATE_PATHS = ('docs/decisions/', 'docs/handoff/', 'docs/research/astra-trade-model-audit-2026-11-21.md',
                 'docs/research/sol-proactive-ideas-2026-11-21.md')
RESEARCH_DATA = re.compile(r'^research/.*\.(json|jsonl|gz|csv|parquet)$')
# The gate reads text, not pixels: a screenshot of the live app shows league data it cannot scan.
RASTER_IMAGE = re.compile(r'\.(png|jpe?g|gif|webp)$', re.I)
# Preregistrations, dated snapshots of public creators' takes (paraphrased; the pundit tests read them), and the
# pinned public archive manifest, and the experiment ledgers (protocol hashes, verdicts, look counts).
KEEP_RESEARCH = re.compile(r'((^|/)protocol[^/]*|^research/(pundit-seed|small-guy|opening-week)[^/]*)\.json$'
                           r'|^research/data/|^research/looks\.jsonl$|^research/backtest/ledger\.jsonl$')
HOME_PLACEHOLDER = '/Users/you'
MIN_MARKER = 4


@dataclass
class Markers:
    rewrites: list[tuple[re.Pattern, str]] = field(default_factory=list)
    blocked: dict[str, list[re.Pattern]] = field(default_factory=dict)
    missing: list[str] = field(default_factory=list)

    def rewrite(self, kind: str, marker: str, replacement: str, *, case: bool = False) -> None:
        if len(marker) < MIN_MARKER:
            return
        pattern = _word(marker, case)
        # A marker that contains an earlier one (a team name holding a nickname) must rewrite first, or the nickname
        # rewrite leaves the rest of the name behind ("Team 11's Winners").
        at = next((i for i, (earlier, _) in enumerate(self.rewrites)
                   if earlier.search(marker) and not earlier.fullmatch(marker)), len(self.rewrites))
        self.rewrites.insert(at, (pattern, replacement))
        self.blocked.setdefault(kind, []).append(pattern)

    def block(self, kind: str, marker: str, *, case: bool = False, short_ok: bool = False) -> None:
        if marker and (short_ok or len(marker) >= MIN_MARKER):
            self.blocked.setdefault(kind, []).append(_word(marker, case))


def rival_first_name(m: Markers, name: str) -> None:
    """Another manager's first name on its own ("Quinn's adds", "learn from Quinn") becomes "a rival". A first name
    followed by a capitalized word is a player's (Quinn Cook) and stays, as does one inside a name (De'Quinn)."""
    if len(name) < 3:
        return
    body = re.escape(name)
    possessive = re.compile(rf"(?<![\w-])(?<!\w['’]){body}['’]s\b")
    bare = re.compile(rf"(?<![\w-])(?<!\w['’]){body}\b(?!['’]s\b|\s+[A-Z])")
    m.rewrites += [(possessive, "a rival's"), (bare, 'a rival')]
    m.blocked.setdefault('person', []).extend([possessive, bare])


def _word(marker: str, case: bool) -> re.Pattern:
    body = re.sub("['’]", "['’]", re.escape(marker))
    return re.compile(rf'(?<!\w){body}(?!\w)', 0 if case else re.I)


def data_dir() -> Path:
    return Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))


def snapshot_files() -> list[str]:
    tracked = subprocess.run(['git', 'ls-files', '-z'], cwd=ROOT, capture_output=True, check=True).stdout
    files = [f for f in tracked.decode().split('\0') if f]
    return [f for f in files if not f.startswith(PRIVATE_PATHS) and not RASTER_IMAGE.search(f)
            and (not RESEARCH_DATA.search(f) or KEEP_RESEARCH.search(f))]


def _git_config(key: str) -> str:
    return subprocess.run(['git', 'config', key], cwd=ROOT, capture_output=True, text=True).stdout.strip()


def load_markers() -> Markers:
    m = Markers()
    # The home directory first: it contains the git user's name in lowercase.
    m.rewrites.append((re.compile(re.escape(str(Path.home()))), HOME_PLACEHOLDER))
    m.block('host', str(Path.home()))
    extra = data_dir() / 'public-markers.txt'
    if extra.exists():
        for line in extra.read_text().splitlines():
            if line.strip() and not line.startswith('#'):
                marker, _, replacement = (part.strip() for part in line.partition('=>'))
                if replacement:
                    m.rewrite('host', marker, replacement)
                else:
                    m.block('host', marker)
    else:
        m.missing.append(f'{extra.name} (hosts)')
    names: dict[int, set[str]] = {}
    managers: set[str] = set()
    first_names: set[str] = set()
    league_ids: set[str] = set()
    try:
        con = sqlite3.connect(f'file:{data_dir() / "courtside.sqlite3"}?mode=ro', uri=True)
        try:
            row = con.execute("select payload from snapshots where kind='espn-league-latest' "
                              "order by seq desc limit 1").fetchone()
        finally:
            con.close()
        saved = json.loads(row[0])
        for team in saved['teams']:
            names.setdefault(team['team_id'], set()).add(team['name'])
        names.setdefault(0, set()).add(saved['name'])
        league_ids.add(str(saved['league_id']))
    except (sqlite3.Error, TypeError, KeyError, json.JSONDecodeError) as e:
        m.missing.append(f'saved league snapshot ({type(e).__name__})')
    sys.path.insert(0, str(ROOT / 'backend'))
    try:
        from courtside.storage import SQLiteStore
        from espn.espn_client import EspnClient
        account = SQLiteStore().get_account()
        for key in ('espn_s2', 'swid'):
            m.block('credential', str(account[key]), short_ok=True)
        league_ids.add(str(account['league_id']))
        # Teams rename themselves during a season: the current names come from ESPN, the old ones from the snapshot.
        live = EspnClient(account['espn_s2'], account['swid'], account['league_id'],
                          account['season']).get_league(['mTeam'])
        for team in live['teams']:
            names.setdefault(team['id'], set()).add(team['name'])
        for member in live.get('members') or []:
            managers.add(f"{member.get('firstName', '')} {member.get('lastName', '')}".strip())
            managers.add(str(member.get('displayName') or ''))
            first_names.add(str(member.get('firstName') or '').strip())
    except Exception as e:  # noqa: BLE001 - any failure to read the account or ESPN is a missing source, reported below
        m.missing.append(f'account or current ESPN teams ({type(e).__name__})')
    for team_id, team_names in names.items():
        for name in sorted(team_names, key=len, reverse=True):
            # A one-word name can be a player's (Team 7, Paul George), so only multi-word names ignore case.
            m.rewrite('league', name, f'Team {team_id}' if team_id else 'Example League', case=' ' not in name)
    for league_id in league_ids:
        m.rewrite('league', league_id, '100001')
    email, first = _git_config('user.email'), _git_config('user.name').split(' ')[0]
    m.rewrite('person', email, 'owner@example.com')
    if first:
        m.rewrites.append((re.compile(rf'(^|(?<=[.!?:]\s)|(?<=\n))\b{re.escape(first)}\b'), 'The owner'))
        m.rewrite('person', first, 'the owner')
    for name in managers:
        if first not in name.split():
            m.block('person', name)
    for name in sorted(first_names - {first}):
        rival_first_name(m, name)
    return m


# League-only passages inside otherwise public Markdown (per-manager tables, our own matchups) are fenced with
# <!-- private --> ... <!-- /private --> and dropped from the snapshot. Markdown only: code may quote the markers.
# A fence on its own lines takes its closing newline with it; an inline fence leaves the text around it alone.
PRIVATE_LINES = re.compile(r'^<!-- private -->\n.*?<!-- /private -->\n', re.S | re.M)
PRIVATE_INLINE = re.compile(r'<!-- private -->.*?<!-- /private -->', re.S)


def public_text(text: str, markers: Markers, *, markdown: bool = False) -> str:
    if markdown:
        text = PRIVATE_INLINE.sub('', PRIVATE_LINES.sub('', text))
    for pattern, replacement in markers.rewrites:
        text = pattern.sub(replacement, text)
    return text


def build(files: list[str], markers: Markers) -> tuple[dict[str, bytes], dict[str, dict[str, int]]]:
    out: dict[str, bytes] = {}
    hits: dict[str, dict[str, int]] = {}
    for rel in files:
        raw = (ROOT / rel).read_bytes()
        try:
            text = public_text(raw.decode('utf-8'), markers, markdown=rel.endswith('.md'))
        except UnicodeDecodeError:
            out[rel] = raw
            text = raw.decode('latin-1')
        else:
            out[rel] = text.encode('utf-8')
        if rel.endswith('.md') and ('<!-- private' in text or '<!-- /private' in text):
            hits.setdefault(rel, {})['unclosed private block'] = 1
        for kind, patterns in markers.blocked.items():
            count = sum(len(p.findall(text)) for p in patterns)
            if count:
                hits.setdefault(rel, {})[kind] = count
    return out, hits


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true', help='report surviving private markers; exit 1 if any')
    mode.add_argument('--out', type=Path, help='new directory for the snapshot (must not exist)')
    args = parser.parse_args()
    markers = load_markers()
    snapshot, hits = build(snapshot_files(), markers)
    totals = {kind: sum(h.get(kind, 0) for h in hits.values()) for kind in markers.blocked}
    print(f'{len(snapshot)} files in the snapshot; {len(hits)} with surviving private markers: '
          + ', '.join(f'{k} {v}' for k, v in totals.items()))
    for rel, counts in sorted(hits.items()):
        print(f'  {rel}: ' + ', '.join(f'{k} {v}' for k, v in counts.items()))
    for source in markers.missing:
        print(f'  missing marker source: {source}')
    if hits or markers.missing:
        print('gate: FAIL (nothing written)')
        return 1
    print('gate: pass')
    if args.out:
        if args.out.exists():
            print(f'{args.out} exists; choose a new directory')
            return 1
        for rel, body in snapshot.items():
            dest = args.out / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(body)
            dest.chmod((ROOT / rel).stat().st_mode & 0o777)
        print(f'wrote {len(snapshot)} files to {args.out}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
