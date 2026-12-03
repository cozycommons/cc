"""Offline season study and private prospective freezes; app SQLite is always read-only."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from rest_risk_history import query
from courtside.games_missed import absence_spells


def build(root):
    path = str(root).replace("'", "''")
    boxes = query(f"SELECT DISTINCT season,game_date,team_id,athlete_id,athlete_display_name,coalesce(minutes,0) AS mins FROM read_parquet('{path}/player_box_202[23456]@*.parquet') WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL")
    ages = {(int(r['season']), r['player_name']): float(r['age']) for r in query(f"SELECT season,player_name,max(age) age FROM read_parquet('{path}/player_stats_advanced_202[23456]@*.parquet') GROUP BY ALL") if r['age']}
    teams, players = defaultdict(set), defaultdict(dict)
    for b in boxes:
        s, t, pid = int(b['season']), int(b['team_id']), int(b['athlete_id'])
        teams[s, t].add(b['game_date'])
        players[s, pid][t, b['game_date']] = b
    return stitch(players, teams, ages)


def stitch(players, teams, ages):
    """Explicit presence only: never synthesize a season absent from the source.

    Prior-season rotation evidence supplies the role for <10 played games,
    including explicit 0-game seasons. No future season enters eligibility.
    First source season starts at first appearance (or first explicit DNP).
    Established players use season edges. Trades split calendar gaps at midpoint;
    overlapping team spans are unknown and excluded.
    """
    from datetime import date
    rows = []
    previous = {}
    for (s, pid), games in sorted(players.items()):
        ts = sorted({t for t, day in games}, key=lambda t: min(d for team, d in games if team == t))
        spans = [(t, min(d for team, d in games if team == t), max(d for team, d in games if team == t)) for t in ts]
        if any(left[2] >= right[1] for left, right in zip(spans, spans[1:])):
            continue
        b = next(iter(games.values()))
        minutes = [float(g['mins']) for g in games.values() if float(g['mins']) > 0]
        prior = previous.get((s-1, pid))
        established = prior is not None
        boundaries = [date.fromisoformat(a[2]) + (date.fromisoformat(b[1])-date.fromisoformat(a[2]))//2
                      for a, b in zip(spans, spans[1:])]
        days = set()
        for i, (team, first, last) in enumerate(spans):
            for day in teams[s, team]:
                dt = date.fromisoformat(day)
                if i and dt <= boundaries[i-1]:
                    continue
                if i < len(boundaries) and dt > boundaries[i]:
                    continue
                if not established and i == 0 and day < first:
                    continue
                days.add(day)
        played = {day for (team, day), g in games.items() if float(g['mins']) > 0}
        role = sum(minutes)/len(minutes) if minutes else 0
        carried = len(minutes) < 10 and prior and prior['minutes'] >= 20 and prior['played'] >= 10
        if carried:
            role = prior['minutes']
        r = dict(pid=pid, name=b['athlete_display_name'], season=s,
                 age=ages.get((s, b['athlete_display_name'])), minutes=role,
                 played=len(played), games=len(days),
                 rotation_carry=bool(carried),
                 coverage='approximate multi-team midpoint tenure' if len(ts)>1 else
                          'inferred full-season tenure' if established else 'first source appearance onward',
                 **absence_spells(days, played))
        if r['games']:
            rows.append(r)
            previous[s, pid] = r
    return rows


def experiment(rows, output, reuse=False):
    """One sealed evaluation per artifact; selection receives no 2025 rows.

    Run only after freezing VARIANTS. This deliberately refuses an existing output
    so accidental reruns cannot overwrite the first holdout result. ``reuse`` scores the
    already opened 2025 fold again: the result goes to a new ``-lookN`` file beside an
    existing output, carries ``look_count`` and ``reused: true``, and the look is appended
    to research/looks.jsonl (weaker evidence; docs/experiments.md#data-use).
    """
    import random
    from courtside import games_missed as gm
    stamp = None
    if reuse:
        from courtside import research_looks
        split = f'games-missed:{gm.HOLDOUT_SEASON}'
        if output.exists():
            output = output.with_name(f'{output.stem}-look{research_looks.look_count(split)+1}{output.suffix}')
        stamp = research_looks.record('games-missed experiment', split, reused=True, note=output.name)
    with output.open('x') as dest:
        selection = gm.select_variant([r for r in rows if r['season'] < gm.HOLDOUT_SEASON])
        winner = selection['winner']
        holdout = gm.scorecard(rows, seasons=(gm.HOLDOUT_SEASON,), variant=winner)
        train = [r for r in rows if r['season'] < gm.HOLDOUT_SEASON]
        predictions = []
        for r in rows:
            if r['season'] != gm.HOLDOUT_SEASON:
                continue
            pred = gm.experimental_estimate(train, r['pid'], gm.HOLDOUT_SEASON, winner)
            if pred is not None:
                predictions.append((pred['share'], r['played']/r['games']))
        predictions.sort()
        n = gm.math.ceil(len(predictions)/10)
        bottom, rest = predictions[:n], predictions[n:]
        rng = random.Random(711)
        draws = sorted(sum(v for _, v in rng.choices(rest, k=len(rest)))/len(rest)
                       - sum(v for _, v in rng.choices(bottom, k=len(bottom)))/len(bottom)
                       for _ in range(gm.BOOTSTRAPS))
        separation = dict(mean=sum(v for _, v in rest)/len(rest)-sum(v for _, v in bottom)/len(bottom),
                          interval=[draws[24], draws[974]])
        passed = (holdout['gaps']['league']['interval'][1] < 0
                  and separation['mean'] >= .10 and separation['interval'][0] > 0)
        names = ('Joel Embiid', 'Paul George', 'Zion Williamson', 'Kevin Durant',
                 'Trae Young', 'Austin Reaves', 'Damian Lillard', 'Bam Adebayo')
        examples = {}
        for name in names:
            ids = {r['pid'] for r in rows if r['name'] == name}
            if not ids:
                examples[name] = None
                continue
            pid, = ids
            # Completed history only, shared target; no partial-season production reads.
            v1 = gm.estimate_v1(rows, pid, 2027)
            final = gm.experimental_estimate(rows, pid, 2027, winner)
            examples[name] = dict(v1=v1['share'] if v1 else None,
                                  selected=final['share'] if final else None)
        result = dict(selection=selection, holdout=holdout, worst_decile_missed_gap=separation,
                      passed=passed, examples_2027_completed_history=examples,
                      coverage={s: dict(player_seasons=sum(r['season']==s for r in rows),
                          rotation=sum(r['season']==s and gm.rotation(r) for r in rows))
                          for s in (2022,2023,2024,2025)})
        if stamp:
            result.update(look_count=stamp['look_count'], reused=True, evidence=stamp['evidence'])
        json.dump(result, dest, indent=2)
        dest.write('\n')
    return result


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source', type=Path)
    p.add_argument('--output', type=Path)
    p.add_argument('--experiment', action='store_true', help='Select on 2023/24 and score 2025 once; output must be new')
    p.add_argument('--reuse', action='store_true',
                   help='With --experiment: score the opened 2025 fold again, stamped and recorded as a reused look')
    p.add_argument('--database', type=Path, help='Read-only app DB for prospective freezes/scores')
    p.add_argument('--freeze-db', type=Path, help='Separate writable experiment DB, outside app data')
    p.add_argument('--score', action='store_true', help='Score existing freezes, no writes')
    a = p.parse_args()
    if a.freeze_db:
        import sqlite3
        from courtside import games_missed as gm
        production = Path.home()/'.local/share/courtside'
        if production.resolve() in a.freeze_db.resolve().parents or a.freeze_db.resolve() == production.resolve():
            p.error('Experiment DB must be outside production data')
        if not a.database or a.database.resolve() == a.freeze_db.resolve():
            p.error('A separate read-only --database is required')
        with sqlite3.connect(a.database.resolve().as_uri()+'?mode=ro', uri=True, timeout=10) as source:
            source.execute('PRAGMA query_only=ON')
            uri = a.freeze_db.resolve().as_uri()+'?mode=ro' if a.score else str(a.freeze_db)
            with sqlite3.connect(uri, uri=a.score, timeout=10) as destination:
                print(json.dumps(gm.prospective_scores(source, destination)) if a.score
                      else json.dumps(dict(frozen=gm.freeze(source, destination))))
        sys.exit(0)
    if not a.source or not a.output:
        p.error('--source and --output required for history/experiment')
    rows = build(a.source)
    if a.experiment:
        experiment(rows, a.output, reuse=a.reuse)
    else:
        a.output.write_text(json.dumps(rows, separators=(',', ':')) + '\n')
