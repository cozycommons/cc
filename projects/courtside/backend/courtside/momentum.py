"""momentum-v1: is a player's role and production trajectory growing, steady or shrinking, and why.

Unproven, private, display only. No forecast, lineup, autopilot, gate, trade, planner or publish path
reads this module or its table (docs/momentum.md).

The pure rule (``features``, ``teammates``, ``predict``, ``label``) is the one the offline study in
research/momentum/ scored: a shrunk season baseline (FPTS per team game) plus a linear momentum term
fitted walk-forward on box scores, frozen in ``momentum_model.json``. Inputs are box lines only
(minutes, starts, usage, final margin, team usage, games missed and whether a DNP was the coach's
decision) and teammates' minutes, so the live path computes them from saved ESPN finals the way the
study computed them from parquet.
"""
import json
import math
from datetime import datetime, timedelta, timezone
from pathlib import Path

VERSION = 'momentum-v1'
MODEL_PATH = Path(__file__).with_name('momentum_model.json')
RECENT = 5            # Played games behind "now".
WINDOW = 10           # Played games (or team games, for DNPs) behind the slope, stability and DNP count.
MIN_PLAYED = 3        # Fewer played games: no trajectory at all.
ABSENCE = 3           # Consecutive non-coach DNPs that make an absence (role-v1's RETURN_GAP).
BLOWOUT = 20          # Final margin that makes a game's minutes unrepresentative (garbage-v1's 20).
SLOPE_TAU = 1.0       # Prior SD of a true minutes slope, minutes per game (normal-normal shrink).
MATE_MINUTES = 15.0   # Teammates who matter: last-5 mean minutes at least this.
MATE_DAYS = 30        # A teammate counts only if he last played for this team within this many days.
K = 8.0              # Pseudo-games of last season (or a minutes-bucket prior) in the baseline.
GROWING, SHRINKING = 1.5, -1.5   # Momentum (FPTS per team game vs the season baseline) behind a label.
SCORE_DAYS = 14
JUDGE = '2027-01-31'

# Features the fitted term reads, in order. Each is defined in features() below.
FEATURES = (
    'form_gap', 'out_now',                                         # form and availability controls
    'min_gap', 'min_slope', 'min_cv', 'close_gap', 'blowout5',     # minutes trajectory
    'start_gap', 'use_gap', 'eff_gap', 'dnp_cd', 'ret_ramp',       # role shape
    'mates_out', 'mates_back', 'prior_gap', 'thin',                # context and sample size
    'form_x_blowout', 'form_x_mates_out', 'form_x_mates_back', 'form_x_ramp', 'form_x_thin',
    'min_x_mates_back', 'min_x_blowout',
)
# The study's "form" comparator reads only these: last-5 form, availability, last season and sample size.
CONTROLS = ('form_gap', 'out_now', 'prior_gap', 'thin', 'form_x_thin')
# Terms that correct the baseline's play rate rather than describe a role. Display only: when they carry
# most of the momentum, the line says so.
AVAILABILITY = ('out_now', 'ret_ramp', 'dnp_cd')

# Plain words for a term pushing momentum up (first) or down (second). Display only.
WORDS = {
    'form_gap': ('hot last 5', 'cold last 5'), 'out_now': ('', 'missed his latest games'),
    'min_gap': ('minutes up', 'minutes down'), 'min_slope': ('minutes climbing', 'minutes sliding'),
    'min_cv': ('minutes erratic', 'minutes erratic'),
    'close_gap': ('more minutes in close games', 'fewer minutes in close games'),
    'blowout5': ('blowout games', 'blowout games'), 'start_gap': ('now starting', 'lost his start'),
    'use_gap': ('bigger usage share', 'smaller usage share'), 'eff_gap': ('hot per minute', 'cold per minute'),
    'dnp_cd': ("play rate already counts his coach's DNPs", "coach's DNPs"), 'ret_ramp': ('back from absence', 'back from absence'),
    'mates_out': ('teammate out', 'teammate out'), 'mates_back': ('teammate back', 'teammate back'),
    'prior_gap': ('above last season', 'below last season'), 'thin': ('few games', 'few games'),
    'form_x_blowout': ('form in blowouts', 'form in blowouts'),
    'form_x_mates_out': ('form while a teammate is out', 'form while a teammate is out'),
    'form_x_mates_back': ('teammate back', 'teammate back'),
    'form_x_ramp': ('form since his return', 'form since his return'),
    'form_x_thin': ('form on few games', 'form on few games'),
    'min_x_mates_back': ('teammate back', 'teammate back'),
    'min_x_blowout': ('minutes in blowouts', 'minutes in blowouts'),
}


def _mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


def _played(g):
    return bool(g.get('played')) and (g.get('minutes') or 0) > 0


def slope(values):
    """Least-squares slope per game with its standard error; (0, None) under 4 values."""
    n = len(values)
    if n < 4:
        return 0., None
    xbar, ybar = (n - 1) / 2, sum(values) / n
    sxx = sum((i - xbar) ** 2 for i in range(n))
    b = sum((i - xbar) * (v - ybar) for i, v in enumerate(values)) / sxx
    resid = sum((v - ybar - b * (i - xbar)) ** 2 for i, v in enumerate(values))
    return b, math.sqrt(resid / (n - 2) / sxx)


def shrunk_slope(values):
    """Minutes slope shrunk toward 0 by its own noise: b x tau^2 / (tau^2 + se^2)."""
    b, se = slope(values)
    if se is None:
        return 0.
    return b * SLOPE_TAU ** 2 / (SLOPE_TAU ** 2 + se ** 2)


def features(lines, prior_fp, prior_minutes, k, mates=(0., 0.)):
    """As-of features for one player, or None when he has too few played games.

    lines: his current team's games this season from his first game with them, oldest first, one per
    team game: played (bool), minutes, starter (bool or None), fpts, use (FGA + .44 FTA + TOV),
    team_use (the team's total use that game, or None), margin (team minus opponent points, or None),
    cd (bool: a DNP that was the coach's decision rather than an injury or other absence).
    prior_fp, prior_minutes: last season's FPTS and minutes per played game (or a minutes-bucket prior).
    k: pseudo-games of prior in the shrunk baseline (fitted with the model).
    mates: (minutes of teammates out now, minutes of teammates back), from teammates().
    """
    idx = [i for i, g in enumerate(lines) if _played(g)]
    p = len(idx)
    if p < MIN_PLAYED:
        return None
    lines = lines[idx[0]:]
    idx = [i - idx[0] for i in idx]
    played = [lines[i] for i in idx]
    G = len(lines)
    rate = (p + 4) / (G + 5)
    fp_season = sum(g['fpts'] for g in played) / p
    shrunk = (p * fp_season + k * prior_fp) / (p + k)
    recent, before = played[-RECENT:], played[:-RECENT][-WINDOW:]
    window = played[-WINDOW:]
    fp5 = sum(g['fpts'] for g in recent) / len(recent)
    m5 = sum(g['minutes'] for g in recent) / len(recent)
    m_before = _mean([g['minutes'] for g in before]) if before else prior_minutes
    m_window = [g['minutes'] for g in window]
    m_mean = sum(m_window) / len(m_window)
    sd = math.sqrt(sum((m - m_mean) ** 2 for m in m_window) / len(m_window))
    blow = sum(1 for g in recent if g.get('margin') is not None and abs(g['margin']) >= BLOWOUT)
    close_now = [g['minutes'] for g in window if g.get('margin') is not None and abs(g['margin']) < BLOWOUT][-RECENT:]
    close_all = [g['minutes'] for g in played if g.get('margin') is not None and abs(g['margin']) < BLOWOUT]
    start_now = _mean([float(g['starter']) for g in recent if g.get('starter') is not None])
    start_before = _mean([float(g['starter']) for g in before if g.get('starter') is not None])

    def share(games):
        return _mean([g['use'] / g['team_use'] for g in games if g.get('team_use')])
    use_now, use_before = share(recent), share(before) if before else None
    min_total = sum(g['minutes'] for g in played)
    eff_season = sum(g['fpts'] for g in played) / min_total
    eff_now = sum(g['fpts'] for g in recent) / sum(g['minutes'] for g in recent)
    out_now = len(lines) - 1 - idx[-1]
    # Coach's-decision DNPs in his last WINDOW team games; any other DNP run of ABSENCE+ games is an
    # absence, and ret_ramp marks the RECENT played games after the latest one.
    dnp_cd = sum(1 for g in lines[-WINDOW:] if not _played(g) and g.get('cd'))
    ramp, run = 0., 0
    for j, g in enumerate(lines[:idx[-1] + 1]):
        run = 0 if _played(g) or g.get('cd') else run + 1
        if run >= ABSENCE:
            ramp = 1. if sum(1 for h in lines[j + 1:] if _played(h)) <= RECENT else 0.
    form_gap = rate * (fp5 - shrunk)
    min_gap = m5 - m_before if m_before is not None else 0.
    blowout5 = blow / len(recent)
    thin = 1. / p
    mates_out, mates_back = (min(m, 60.) / 30 for m in mates)
    x = {
        'form_gap': form_gap, 'out_now': float(min(out_now, 5)),
        'min_gap': min_gap, 'min_slope': shrunk_slope(m_window), 'min_cv': sd / m_mean,
        'close_gap': (_mean(close_now) - _mean(close_all)) if close_now and close_all else 0.,
        'blowout5': blowout5,
        'start_gap': (start_now - start_before) if start_now is not None and start_before is not None else 0.,
        'use_gap': 100 * (use_now - use_before) if use_now is not None and use_before is not None else 0.,
        'eff_gap': eff_now - eff_season, 'dnp_cd': float(dnp_cd), 'ret_ramp': ramp,
        'mates_out': mates_out, 'mates_back': mates_back,
        'prior_gap': (fp_season - prior_fp) * p / (p + 10), 'thin': thin,
    }
    x.update({'form_x_blowout': form_gap * blowout5, 'form_x_mates_out': form_gap * mates_out,
              'form_x_mates_back': form_gap * mates_back, 'form_x_ramp': form_gap * ramp,
              'form_x_thin': form_gap * thin * 5, 'min_x_mates_back': min_gap * mates_back,
              'min_x_blowout': min_gap * blowout5})
    shape = {'played': p, 'team_games': G, 'rate': round(rate, 3), 'fp_season': round(fp_season, 1),
             'fp5': round(fp5, 1), 'minutes5': round(m5, 1),
             'minutes_before': None if m_before is None else round(m_before, 1),
             'start_now': start_now, 'blowouts5': blow, 'dnp_cd': dnp_cd, 'out_now': out_now}
    return {'x': x, 'base': rate * shrunk, 'shape': shape}


def teammates(recent_days, latest_team_day, mates):
    """(Minutes out now, minutes back) from teammates averaging MATE_MINUTES or more.

    recent_days: the player's last RECENT played dates (comparable to the mates' days).
    latest_team_day: the team's latest game date before the decision.
    mates: [{'minutes5': last-5 mean minutes, 'days': set of dates he played for this team}], each a
    teammate whose last game for this team is within MATE_DAYS of the decision.
    Out now: he did not play the team's latest game and missed at least one of the player's recent dates.
    Back: he played the team's latest game after missing at least 2 of the player's recent dates.
    """
    out = back = 0.
    for m in mates:
        if m['minutes5'] < MATE_MINUTES:
            continue
        missed = sum(1 for d in recent_days if d not in m['days'])
        if latest_team_day not in m['days']:
            out += m['minutes5'] if missed >= 1 else 0.
        elif missed >= 2:
            back += m['minutes5']
    return out, back


def predict(model, f, names=None):
    """Expected FPTS per team game over the next 14 days, momentum (vs the baseline) and each term.

    Terms are measured from zero (no gap, no DNPs, no teammate change), not from the training mean, so a
    player without coach's DNPs shows no DNP term; the training means fold into one constant. The total is
    the fitted model's prediction either way.
    """
    names = model['features'] if names is None else names
    terms, const = {}, model['intercept']
    for name, mean, sd, coef in zip(model['features'], model['mean'], model['sd'], model['coef']):
        if name in names and sd:
            terms[name] = coef * f['x'][name] / sd
            const -= coef * mean / sd
    value = f['base'] + const + sum(terms.values())
    return {'expected': value, 'momentum': value - f['base'], 'terms': terms,
            'availability': sum(terms.get(k, 0.) for k in AVAILABILITY)}


def label(f, pred):
    """'out' when he missed his latest team game, else growing / steady / shrinking by momentum."""
    if f['shape']['out_now']:
        return 'out'
    m = pred['momentum']
    return 'growing' if m >= GROWING else 'shrinking' if m <= SHRINKING else 'steady'


def drivers(pred, n=3):
    """Up to n terms with the largest effect, in plain words, each with its FPTS per team game."""
    out = []
    for name, value in sorted(pred['terms'].items(), key=lambda kv: -abs(kv[1])):
        if abs(value) < .3 or len(out) == n:
            break
        words = WORDS.get(name, (name, name))[0 if value > 0 else 1]
        if words and words not in [o['why'] for o in out]:
            out.append({'feature': name, 'why': words, 'fpts': round(value, 1)})
    return out


def confidence(f, pred):
    p = f['shape']['played']
    if p < 6:
        return 'low'
    return 'high' if p >= 10 and abs(pred['momentum']) >= 2.5 else 'medium'


# -- live: saved ESPN finals, read only ------------------------------------------------------------
#
# A saved box line has no team or score. Each event's two teams come from the latest known team of its
# players (lab and minutes-trend captures); a player without one takes the event team he shares with most
# of his other events. Margin is the two teams' summed points; team use the same sum of use. A DNP line is
# the coach's decision when the newest saved injury feed before its tip does not list him.

PTS, TOV = 0, 11


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _account(db):
    rows = db.execute('SELECT id,season FROM accounts').fetchall()
    return rows[0] if len(rows) == 1 else None


def load_model(path=MODEL_PATH):
    return json.loads(Path(path).read_text()) if Path(path).exists() else None


def known_teams(db, account_id, season):
    """Latest captured pro team per player from lab and minutes-trend captures."""
    latest = {}
    names = _tables(db)
    for table in ('lab_forecasts', 'minutes_trend_forecasts'):
        if table not in names:
            continue
        for pid, raw in db.execute(f'SELECT player_id,payload FROM {table} WHERE account_id=? AND season=?',
                                   (account_id, season)):
            row = json.loads(raw)
            if row.get('pro_team_id') and row.get('captured_at'):
                if pid not in latest or row['captured_at'] > latest[pid][0]:
                    latest[pid] = (row['captured_at'], row['pro_team_id'])
    return {pid: team for pid, (_, team) in latest.items()}


def event_teams(events, known):
    """({event: (team, team)}, {(pid, event): team}) from known teams and co-occurrence."""
    pairs = {}
    for e, ev in events.items():
        counts = {}
        for pid in ev['players']:
            if known.get(pid):
                counts[known[pid]] = counts.get(known[pid], 0) + 1
        top = sorted(counts, key=lambda t: -counts[t])[:2]
        if len(top) == 2:
            pairs[e] = tuple(top)
    seen = {}
    for e, ev in events.items():
        for pid in ev['players']:
            if e in pairs:
                for t in pairs[e]:
                    seen.setdefault(pid, {}).setdefault(t, 0)
                    seen[pid][t] += 1
    team_of = {}
    for e, ev in events.items():
        if e not in pairs:
            continue
        for pid in ev['players']:
            if known.get(pid) in pairs[e]:
                team_of[pid, e] = known[pid]
            else:
                counts = seen.get(pid, {})
                best = max(pairs[e], key=lambda t: counts.get(t, 0))
                if counts.get(best, 0) > min(counts.get(t, 0) for t in pairs[e]):
                    team_of[pid, e] = best
    return pairs, team_of


class Live:
    """Every player's lines this season as of now, in features()' shape."""

    def __init__(self, db, account_id, season, now, scoring):
        from . import minutes_trend as mt
        self.db, self.now, self.scoring = db, now, scoring
        self.events = {}
        for pid, games in mt.box_lines(db, account_id, season).items():
            for g in games:
                if g['tip'] < now and g['observed'] <= now and g.get('event_id'):
                    ev = self.events.setdefault(g['event_id'], {'tip': g['tip'], 'day': g['day'], 'players': {}})
                    ev['players'][pid] = g
        self.pairs, self.team_of = event_teams(self.events, known_teams(db, account_id, season))
        self.totals = {}
        for e, ev in self.events.items():
            for pid, g in ev['players'].items():
                team = self.team_of.get((pid, e))
                if team is None or g['dnp'] or not g['minutes']:
                    continue
                t = self.totals.setdefault((e, team), {'use': 0., 'pts': 0.})
                t['use'] += self._use(g)
                t['pts'] += g['stats'].get(PTS, 0)
        self.by_team = {}
        for e, pair in self.pairs.items():
            for t in pair:
                self.by_team.setdefault(t, []).append(e)
        for t in self.by_team:
            self.by_team[t].sort(key=lambda e: self.events[e]['tip'])
        self.feeds = {}

    @staticmethod
    def _use(g):
        return (g.get('fga') or 0) + .44 * (g.get('fta') or 0) + g['stats'].get(TOV, 0)

    def _cd(self, tip):
        """Players the newest saved feed before tip listed; None when no feed was saved by then."""
        key = tip.isoformat()
        if key not in self.feeds:
            row = self.db.execute('SELECT payload FROM injury_feed_snapshots WHERE observed_at<=? '
                                  'ORDER BY observed_at DESC LIMIT 1', (key,)).fetchone() \
                if 'injury_feed_snapshots' in _tables(self.db) else None
            self.feeds[key] = {int(p) for p in json.loads(row[0]).get('players', {})} if row else None
        return self.feeds[key]

    def team(self, pid):
        played = [e for e in self.by_event(pid) if self._played(pid, e)]
        return self.team_of.get((pid, played[-1])) if played else None

    def by_event(self, pid):
        return sorted((e for e, ev in self.events.items() if pid in ev['players']), key=lambda e: self.events[e]['tip'])

    def _played(self, pid, e):
        g = self.events[e]['players'].get(pid)
        return bool(g) and not g['dnp'] and (g['minutes'] or 0) > 0

    def lines(self, pid):
        """His current team's events from his first played game with them, one line per event."""
        team = self.team(pid)
        if team is None:
            return team, []
        events = self.by_team.get(team, [])
        first = next((i for i, e in enumerate(events) if self._played(pid, e) and self.team_of.get((pid, e)) == team), None)
        if first is None:
            return team, []
        out = []
        for e in events[first:]:
            ev, g = self.events[e], self.events[e]['players'].get(pid)
            opp = next(t for t in self.pairs[e] if t != team)
            mine, theirs = self.totals.get((e, team)), self.totals.get((e, opp))
            line = {'event_id': e, 'day': ev['day'], 'tip': ev['tip'],
                    'team_use': mine['use'] if mine else None,
                    'margin': mine['pts'] - theirs['pts'] if mine and theirs else None}
            if g and self.team_of.get((pid, e)) == team and self._played(pid, e):
                from .minutes_trend import points
                fp = points(g['stats'], self.scoring)
                if fp is None:
                    line.update({'played': False, 'minutes': 0., 'cd': False})
                else:
                    line.update({'played': True, 'minutes': float(g['minutes']), 'starter': g.get('starter'),
                                 'fpts': fp, 'use': self._use(g)})
            else:
                listed = self._cd(ev['tip']) if g else None
                line.update({'played': False, 'minutes': 0., 'cd': bool(g) and listed is not None and pid not in listed})
            out.append(line)
        return team, out

    def mates(self, pid, team, lines):
        """teammates() inputs: other players' played days for this team within MATE_DAYS."""
        cutoff = (self.now - timedelta(days=MATE_DAYS)).date().isoformat()
        played = {}
        for e in self.by_team.get(team, []):
            for q, g in self.events[e]['players'].items():
                if q != pid and self.team_of.get((q, e)) == team and self._played(q, e):
                    played.setdefault(q, []).append((self.events[e]['day'], g['minutes']))
        mates = [{'minutes5': sum(m for _, m in rows[-5:]) / len(rows[-5:]), 'days': {d for d, _ in rows}}
                 for q, rows in played.items() if rows[-1][0] >= cutoff]
        recent = [g['day'] for g in lines if g['played']][-RECENT:]
        return teammates(recent, lines[-1]['day'] if lines else None, mates)


def prior_for(model, pid, lines):
    """Last season's per-game FPTS and minutes, or the minutes-bucket prior."""
    found = (model.get('priors') or {}).get(str(pid))
    if found:
        return found
    played = [g['minutes'] for g in lines if g['played']]
    mpg = sum(played) / len(played) if played else 0.
    edges = model.get('bucket_edges') or (15, 20, 25, 30, 35)
    return (model.get('bucket_priors') or [[10., 15.]] * (len(edges) + 1))[sum(mpg >= b for b in edges)]


def evaluate(live, model, pid):
    """One player's momentum row: label, momentum, expected, drivers and shape; None-safe."""
    team, lines = live.lines(pid)
    if not lines:
        return {'status': 'no lines', 'team': team}
    prior = prior_for(model, pid, lines)
    f = features(lines, prior[0], prior[1], model.get('k', K), live.mates(pid, team, lines))
    if f is None:
        return {'status': 'thin', 'team': team, 'played': sum(g['played'] for g in lines)}
    pred = predict(model['momentum'], f)
    form = predict(model['form'], f, names=CONTROLS) if model.get('form') else None
    return {'status': 'ok', 'team': team, 'label': label(f, pred), 'momentum': round(pred['momentum'], 1),
            'expected': round(pred['expected'], 1), 'base': round(f['base'], 1),
            'form_expected': round(form['expected'], 1) if form else None,
            'availability': round(pred['availability'], 1), 'confidence': confidence(f, pred),
            'drivers': drivers(pred), 'shape': f['shape']}


def line(name, row):
    """One plain line. Display only."""
    if not row or row.get('status') != 'ok':
        return f"{name}: no trajectory ({(row or {}).get('status', 'no lines')})"
    s = row['shape']
    why = ', '.join(f"{d['why']} {d['fpts']:+.1f}" for d in row['drivers']) or 'nothing stands out'
    games = f"{s['played']} of {s['team_games']} team games"
    mins = f"{s['minutes_before']:.0f}→{s['minutes5']:.0f} min" if s.get('minutes_before') is not None \
        else f"{s['minutes5']:.0f} min"
    extra = []
    if s.get('dnp_cd'):
        extra.append(f"{s['dnp_cd']} coach's DNP")
    if s.get('blowouts5'):
        extra.append(f"{s['blowouts5']} of last 5 blowouts")
    if s.get('out_now'):
        extra.append(f"missed his last {s['out_now']}")
    head = 'out' if row['label'] == 'out' else f"{row['label']} {row['momentum']:+.1f}/g"
    if row['label'] in ('growing', 'shrinking') and abs(row.get('availability') or 0) > abs(row['momentum']) / 2:
        head += f" (availability {row['availability']:+.1f}: games he will play, not his role)"
    return (f"{name}: {head} · {row['expected']:.1f} vs base {row['base']:.1f} FPTS/team game next 2 wks"
            f" · {row['confidence']} confidence · {why} · {mins} · {games}"
            + (' · ' + ', '.join(extra) if extra else ''))


def report(db, names=(), now=None):
    """momentum-v1 rows for the named players, or our roster. Read only."""
    from . import fraud_watch, role
    from .whatif import find
    now = now or datetime.now(timezone.utc)
    account = _account(db)
    model = load_model()
    if not account or not model:
        return {'version': VERSION, 'status': 'unavailable',
                'reason': 'One connected account and momentum_model.json are required.', 'players': []}
    scoring = fraud_watch.league_scoring(db, *account)
    if not scoring:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'league scoring not saved yet', 'players': []}
    from types import SimpleNamespace
    saved, cards = role.subjects(SimpleNamespace(db=db), now)
    targets = [find(cards, n) for n in names] if names else \
        [{'id': c['id'], 'name': c['name']} for c in saved.get('roster_review') or []]
    live = Live(db, *account, now, scoring)
    rows = [{'id': c['id'], 'name': c['name'], **evaluate(live, model, c['id'])} for c in targets]
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'unproven': True, 'read_only': True,
            'players': rows, 'scorecard': scorecard(db, now)}


LIVE_TABLES = ('accounts', 'breakout_games', 'season_schedules', 'lab_forecasts', 'minutes_trend_forecasts',
               'fraud_watch_freezes', 'teammate_out_runs', 'momentum_runs')


def snapshot(path, *, timeout=5):
    """An in-memory copy of the tables this module reads, one short query each.

    The app database uses rollback-journal mode, where a long reader blocks every writer, so the
    read-only CLI never holds it open while it computes.
    """
    import sqlite3
    mem = sqlite3.connect(':memory:')
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=timeout)
    try:
        def copy(table, sql, args=()):
            ddl = src.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()
            if not ddl:
                return
            rows = src.execute(sql, args).fetchall()
            mem.execute(ddl[0])
            if rows:
                mem.executemany(f"INSERT INTO {table} VALUES({','.join('?' * len(rows[0]))})", rows)
        for table in LIVE_TABLES:
            copy(table, f'SELECT * FROM {table}')
        copy('breakout_forecasts', 'SELECT * FROM breakout_forecasts ORDER BY tipoff DESC LIMIT 1')
        account = _account(mem)
        if account:
            copy('preferences', 'SELECT * FROM preferences WHERE key=?', (f'radar:{account[0]}:{account[1]}',))
        tips = {json.loads(raw)['tipoff'] for raw, in mem.execute(
            "SELECT payload FROM breakout_games WHERE json_extract(payload,'$.dnp')")}
        ddl = src.execute("SELECT sql FROM sqlite_master WHERE name='injury_feed_snapshots'").fetchone()
        if ddl:
            mem.execute(ddl[0])
            for tip in sorted(tips):
                stamp = datetime.fromisoformat(tip.replace('Z', '+00:00')).isoformat()
                row = src.execute('SELECT observed_at,feed_timestamp,content_hash,raw_sha256,payload,x\'\' FROM '
                                  'injury_feed_snapshots WHERE observed_at<=? ORDER BY observed_at DESC LIMIT 1',
                                  (stamp,)).fetchone()
                if row:
                    mem.execute('INSERT OR IGNORE INTO injury_feed_snapshots VALUES(?,?,?,?,?,?)', row)
    finally:
        src.close()
    return mem


def read_only_report(names=(), path=None):
    import os
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    mem = snapshot(path)
    try:
        return report(mem, names)
    finally:
        mem.close()


def text(result):
    if result['status'] != 'ok':
        return f"momentum unavailable: {result.get('reason')}"
    out = [f"{VERSION} · unproven, display only · next-2-week FPTS per team game vs the shrunk season baseline"]
    out += [line(r['name'], r) for r in result['players']]
    card = result.get('scorecard') or {}
    out.append(f"scorecard: {card.get('status')} · {card.get('scored_days', 0)} freeze days scored · judge {JUDGE}")
    return '\n'.join(out)


# -- daily freeze and prospective score ------------------------------------------------------------

def init(db):
    db.execute('CREATE TABLE IF NOT EXISTS momentum_runs (day TEXT PRIMARY KEY, captured_at TEXT, payload TEXT)')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f"CREATE TRIGGER IF NOT EXISTS momentum_runs_no_{action} BEFORE {action} ON momentum_runs "
                   "BEGIN SELECT RAISE(ABORT,'append only'); END")


def run(store, now=None):
    """Freeze every player with box lines once per ET day (the first run wins). Token-free."""
    from . import fraud_watch
    from .minutes_trend import et_day
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    account, model = _account(db), load_model()
    if not account or not model:
        return {'version': VERSION, 'status': 'unavailable'}
    day = et_day(now)
    if db.execute('SELECT 1 FROM momentum_runs WHERE day=?', (day,)).fetchone():
        return {'version': VERSION, 'status': 'already frozen'}
    scoring = fraud_watch.league_scoring(db, *account)
    if not scoring:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'league scoring not saved yet'}
    live = Live(db, *account, now, scoring)
    players = sorted({pid for ev in live.events.values() for pid in ev['players']})
    rows = []
    for pid in players:
        r = evaluate(live, model, pid)
        if r['status'] == 'ok':
            rows.append({'id': pid, 'team': r['team'], 'label': r['label'], 'momentum': r['momentum'],
                         'expected': r['expected'], 'base': r['base'], 'form_expected': r['form_expected'],
                         'confidence': r['confidence'], 'drivers': [d['feature'] for d in r['drivers']]})
    with db:
        db.execute('INSERT OR IGNORE INTO momentum_runs VALUES(?,?,?)',
                   (day, now.isoformat(), json.dumps({'version': VERSION, 'as_of': now.isoformat(), 'players': rows})))
    return {'version': VERSION, 'status': 'ok', 'frozen': len(rows),
            'growing': sum(r['label'] == 'growing' for r in rows),
            'shrinking': sum(r['label'] == 'shrinking' for r in rows)}


def scorecard(db, now):
    """Freeze days whose 14 days are over: realized FPTS per team game (zeros for missed games) against
    the frozen base, form and momentum values; mean residual per label and the squared errors."""
    if 'momentum_runs' not in _tables(db):
        return {'status': 'pending', 'scored_days': 0, 'judge_on': JUDGE}
    from . import fraud_watch
    from .minutes_trend import et_day
    account = _account(db)
    scoring = fraud_watch.league_scoring(db, *account) if account else None
    if not scoring:
        return {'status': 'unavailable', 'scored_days': 0, 'judge_on': JUDGE}
    live = Live(db, *account, now, scoring)
    labels, sq, days = {}, {'base': 0., 'form': 0., 'momentum': 0., 'n': 0}, 0
    for day, raw in db.execute('SELECT day,payload FROM momentum_runs ORDER BY day'):
        start = datetime.fromisoformat(day).date()
        window = {(start + timedelta(days=i)).isoformat() for i in range(SCORE_DAYS)}
        if et_day(now) <= max(window):
            continue
        days += 1
        for r in json.loads(raw)['players']:
            team_events = [e for e in live.by_team.get(r['team'], []) if live.events[e]['day'] in window]
            if not team_events:
                continue
            got = 0.
            from .minutes_trend import points
            for e in team_events:
                g = live.events[e]['players'].get(r['id'])
                if g and live.team_of.get((r['id'], e)) == r['team'] and live._played(r['id'], e):
                    got += points(g['stats'], scoring) or 0.
            got /= len(team_events)
            cell = labels.setdefault(r['label'], {'n': 0, 'realized_minus_base': 0., 'predicted': 0.})
            cell['n'] += 1
            cell['realized_minus_base'] += got - r['base']
            cell['predicted'] += r['momentum']
            if r.get('form_expected') is not None:
                sq['n'] += 1
                sq['base'] += (got - r['base']) ** 2
                sq['form'] += (got - r['form_expected']) ** 2
                sq['momentum'] += (got - r['expected']) ** 2
    for c in labels.values():
        c['realized_minus_base'] = round(c['realized_minus_base'] / c['n'], 2)
        c['predicted'] = round(c['predicted'] / c['n'], 2)
    rmse = {k: round(math.sqrt(sq[k] / sq['n']), 2) for k in ('base', 'form', 'momentum')} if sq['n'] else {}
    return {'status': 'descriptive only' if days else 'pending', 'scored_days': days, 'labels': labels,
            'rmse': rmse, 'rows': sq['n'], 'judge_on': JUDGE}
