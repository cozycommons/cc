"""Single-pass same-NBA-game covariance replay on read-only historical boxes."""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import subprocess
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from itertools import combinations, groupby
from pathlib import Path
from statistics import mean

from courtside.research_looks import entries, record
from research.league_sim.data import CLEAN_NAMES, _fpts_sql, _query, _quote

HERE = Path(__file__).resolve().parent
VERSION = 'game-overlap-v1'
GROUPS = ('teammates', 'opponents')
SPLITS = {'train': (2020, 2021, 2022), 'dev': (2023, 2024, 2025), 'exposed': (2026,)}
LOOK_KEYS = ('box-history:2013-2025', 'box-form:2026')
CV = 0.5 * 0.8


@dataclass
class History:
    n: int = 0
    points: float = 0
    day: date = date.min
    team: int = 0


@dataclass
class Moments:
    n: int = 0
    total: float = 0
    sum_sq: float = 0

    def add(self, value: float) -> None:
        self.n += 1
        self.total += value
        self.sum_sq += value * value


@dataclass
class Game:
    day: date
    groups: dict[str, Moments]


def games(stats: Path, year: int) -> tuple[list[Game], dict[str, str]]:
    folder = stats / 'clean' / 'box' / f'season={year}'
    hashes = {}
    for path in sorted(folder.glob('*.parquet')):
        with path.open('rb') as source:
            hashes[str(path.relative_to(stats))] = hashlib.file_digest(source, 'sha256').hexdigest()
    score, complete = _fpts_sql('', CLEAN_NAMES)
    rows = _query(f"""SET threads=1;
        SELECT game_date AS day, game_id AS game, espn_athlete_id AS player,
               espn_team_id AS team, ({score}) AS fpts
        FROM read_parquet({_quote(folder / '*.parquet')})
        WHERE season_type=2 AND espn_athlete_id IS NOT NULL AND team_id IS NOT NULL
          AND NOT coalesce(did_not_play, false) AND minutes > 0 AND {complete}
        ORDER BY day, game, player""")
    return joint_residuals(rows), hashes


def joint_residuals(rows: list[dict[str, str]]) -> list[Game]:
    histories: dict[int, History] = defaultdict(History)
    result = []
    for raw_day, slate in groupby(rows, key=lambda r: r['day']):
        day = date.fromisoformat(raw_day)
        seen = set()
        plays = []
        for game_id, box in groupby(slate, key=lambda r: r['game']):
            residuals = []
            for row in box:
                pid, tid, fp = int(row['player']), int(row['team']), float(row['fpts'])
                if not game_id or (game_id, pid) in seen:
                    raise ValueError(f'Missing game ID or duplicate player-game on {day}')
                seen.add((game_id, pid))
                plays.append((pid, tid, fp))
                prior = histories[pid]
                if prior.n < 10 or (day - prior.day).days > 7 or tid != prior.team:
                    continue
                average = prior.points / prior.n
                if average >= 20:
                    residuals.append((tid, (fp - average) / (CV * average)))
            groups = {key: Moments() for key in GROUPS}
            for (t1, z1), (t2, z2) in combinations(residuals, 2):
                groups['teammates' if t1 == t2 else 'opponents'].add(z1 * z2)
            if any(group.n for group in groups.values()):
                result.append(Game(day, groups))
        # Even an unusual same-date second game cannot leak into a projection.
        for pid, tid, fp in plays:
            prior = histories[pid]
            prior.n += 1
            prior.points += fp
            prior.day, prior.team = day, tid
    return result


def fit(seasons: dict[int, list[Game]]) -> dict[str, float]:
    coefficients = {}
    for key in GROUPS:
        estimate = mean(game.groups[key].total / game.groups[key].n
                        for games in seasons.values() for game in games if game.groups[key].n)
        coefficients[key] = max(-0.25, min(0.25, estimate))
    return coefficients


def evaluate(seasons: dict[int, list[Game]], coefficients: dict[str, float], group: str | None) -> dict:
    blocks: dict[tuple[int, int], list[float]] = defaultdict(lambda: [0, 0.0, 0.0])
    pairs = 0
    for year, year_games in seasons.items():
        first = year_games[0].day
        for game in year_games:
            selected = [group] if group else GROUPS
            n = sum(game.groups[key].n for key in selected)
            if not n:
                continue
            pairs += n
            base = sum(game.groups[key].sum_sq for key in selected) / n
            gain = sum(2 * coefficients[key] * game.groups[key].total
                       - coefficients[key] ** 2 * game.groups[key].n for key in selected) / n
            block = blocks[year, (game.day - first).days // 28]
            block[0] += 1
            block[1] += base
            block[2] += gain

    n = sum(b[0] for b in blocks.values())
    base = sum(b[1] for b in blocks.values()) / n
    gain = sum(b[2] for b in blocks.values()) / n
    strata = [[block for (year, _), block in blocks.items() if year == y] for y in seasons]
    rng = random.Random(1126)
    samples = []
    for _ in range(4000):
        selection = [block for stratum in strata for block in rng.choices(stratum, k=len(stratum))]
        samples.append(sum(b[2] for b in selection) / sum(b[0] for b in selection))
    samples.sort()
    return {'games': n, 'pairs': pairs, 'blocks': len(blocks), 'baseline_mse': base,
            'candidate_mse': base - gain, 'gain': gain, 'gain_95': [samples[100], samples[3899]]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stats', type=Path, default=Path.home() / '.local/share/courtside/nba-stats')
    parser.add_argument('--reuse', action='store_true', required=True, help='Acknowledge reused historical outcomes')
    args = parser.parse_args()
    output = HERE / 'results.json'
    if output.exists() or any(entry['study'] == VERSION for entry in entries()):
        parser.error('The protocol allows one outcome look.')
    protocol = HERE / 'protocol.json'
    rel = str(protocol.relative_to(HERE.parent.parent))
    committed = subprocess.check_output(['git', 'show', f'HEAD:{rel}'], cwd=HERE)
    if committed != protocol.read_bytes():
        parser.error('Commit the exact protocol before scoring.')
    looks = [record(VERSION, split, reused=True, note='Fixed same-game played-conditional outcome replay.')
             for split in LOOK_KEYS]
    data, sources = {}, {}
    for years in SPLITS.values():
        for year in years:
            data[year], hashes = games(args.stats, year)
            sources.update(hashes)
    coefficients = fit({year: data[year] for year in SPLITS['train']})
    results = {}
    for split in ('dev', 'exposed'):
        sample = {year: data[year] for year in SPLITS[split]}
        results[split] = {key or 'all': evaluate(sample, coefficients, key) for key in (None, *GROUPS)}
    dev, exposed = (results[split]['all'] for split in ('dev', 'exposed'))
    passed = dev['gain'] >= .0025 and dev['gain_95'][0] > 0 and exposed['gain'] > 0
    result = {'id': VERSION, 'protocol_sha256': hashlib.sha256(committed).hexdigest(), 'looks': looks,
              'source_sha256': sources, 'coefficients': coefficients, 'results': results, 'passed_bar': passed}
    output.write_text(json.dumps(result, indent=2, sort_keys=True) + '\n')


if __name__ == '__main__':
    main()
