"""news-watch-v1 with a fake codex and claude, a fixture roster and feed. No network or model calls."""
import json
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from courtside import autopilot, free_moves, market, news_watch
from courtside.roster_policy import clear_no_timeline, get_policy, no_timeline_cards, set_no_timeline
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 13, 20, tzinfo=timezone.utc)  # 12:00 Pacific
MURRAY, MOBLEY, GREEN = 1, 2, 3
FEED = {MURRAY: {'status': 'Out', 'type': 'Ankle', 'return_date': '2026-11-20', 'date': '2026-11-12'}}


def entry(pid, status, conflicts=False, back=None, sources=1):
    return {'player_id': pid, 'status_class': status, 'expected_return': back,
            'return_basis': 'reported' if back else 'none', 'conflicts_espn': conflicts,
            'summary': 'He asked for a trade and is away from the team with no return in sight.',
            'sources': [{'url': 'https://www.rotowire.com/basketball/news.php?id=1', 'outlet': 'RotoWire',
                         'published': '2026-11-13'}] * sources, 'confidence': .8}


class Fake:
    """Answers every player in the batch, as codex or claude: Murray away from team, everyone else healthy.
    `codex` is 'ok', 'exit' (a non-zero exit, as when logged out) or 'prose' (a non-JSON final message)."""
    def __init__(self, cost=0.4, murray='away_from_team', conflicts=True, codex='ok'):
        self.cost, self.murray, self.conflicts, self.codex, self.calls = cost, murray, conflicts, codex, []

    def answer(self, players):
        return {'players': [entry(p['player_id'], self.murray, self.conflicts) if p['player_id'] == MURRAY
                            else entry(p['player_id'], 'healthy', sources=0) for p in players]}

    def __call__(self, cmd, **kwargs):
        self.calls.append(cmd)
        if cmd[0] == news_watch.CODEX:
            assert kwargs['cwd'] == cmd[cmd.index('-C') + 1] and not list(Path(kwargs['cwd']).iterdir())
            players = json.loads(kwargs['input'].rsplit('\n\n', 1)[1])['players']
            if self.codex == 'exit':
                return SimpleNamespace(returncode=1, stdout='', stderr='Not logged in')
            text = 'Here you go.' if self.codex == 'prose' else json.dumps(self.answer(players))
            events = [{'type': 'thread.started'},
                      {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': text}},
                      {'type': 'turn.completed', 'usage': {'input_tokens': 20000, 'output_tokens': 300}}]
            return SimpleNamespace(returncode=0, stdout='\n'.join(map(json.dumps, events)) + '\n', stderr='')
        text = json.loads(kwargs['input'])['message']['content'][0]['text']
        players = json.loads(text.split('\n\n', 1)[1])['players']
        result = {'type': 'result', 'subtype': 'success', 'is_error': False, 'total_cost_usd': self.cost,
                  'structured_output': self.answer(players)}
        return SimpleNamespace(returncode=0, stdout=json.dumps(result) + '\n', stderr='')


class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    (tmp_path / 'ntfy.json').write_text(json.dumps({'server': 'https://ntfy.invalid', 'topic': 't'}))
    s = SQLiteStore()
    s.db.execute("INSERT INTO accounts VALUES('acct','ESPN',1,2027,x'00')")
    s.db.commit()
    s.set_preference('radar:acct:2027', {'roster_review': [
        {'id': MURRAY, 'name': 'Dejounte Murray', 'injury': 'OUT'},
        {'id': GREEN, 'name': 'Jalen Green', 'injury': 'ACTIVE'}]})
    s.set_preference('trade_watches', {'next_id': 2, 'watches': [
        {'id': 1, 'get': {'id': MOBLEY, 'name': 'Evan Mobley'}, 'give': {'id': 9, 'name': 'Someone'}}]})
    feed = dict(FEED)
    monkeypatch.setattr(news_watch, 'latest_feed', lambda db: ('t', feed))
    s.feed = feed
    yield s
    s.close()


def run(store, now, fake, sent, **kw):
    def opener(request, timeout):
        sent.append(request.data.decode())
        return Response()
    return news_watch.run(store, now, run=fake, opener=opener, **kw)


def test_sweep_runs_on_codex_with_web_search_read_only_and_the_schema(store):
    fake, sent = Fake(), []
    result = run(store, NOW, fake, sent)
    assert [(c['provider'], c['status']) for c in result['calls']] == [('codex', 'done')]  # One call, whole sweep.
    cmd = fake.calls[0]
    assert cmd[:2] == [news_watch.CODEX, 'exec'] and cmd[cmd.index('-m') + 1] == 'gpt-6.1-terra'
    assert cmd[cmd.index('-s') + 1] == 'read-only' and cmd[cmd.index('-c') + 1] == 'tools.web_search=true'
    assert '--ignore-user-config' in cmd and '--ephemeral' in cmd and '--json' in cmd
    schema_path = Path(cmd[cmd.index('--output-schema') + 1])
    assert json.loads(schema_path.read_text()) == news_watch.schema()
    rows = news_watch.latest(store.db)
    assert set(rows) == {MURRAY, MOBLEY, GREEN} and rows[MURRAY]['status_class'] == 'away_from_team'
    assert rows[MURRAY]['provider'] == 'codex' and rows[MURRAY]['model'] == 'gpt-6.1-terra'
    assert rows[MURRAY]['espn']['feed']['return_date'] == '2026-11-20'  # The ESPN entry we passed is frozen with it.
    # Every call row names its provider and model; Codex costs no dollars.
    for raw, in store.db.execute("SELECT payload FROM news_calls WHERE kind='sweep' AND status!='planned'"):
        assert json.loads(raw)['provider'] == 'codex' and json.loads(raw)['model'] == 'gpt-6.1-terra'
    assert result['calls'][0]['tokens'] == 20300
    # One push for Murray: name, class and a short reason, nothing else.
    assert sent == ['Dejounte Murray: away from team. ESPN says Out back 2026-11-20; reporting differs.']
    assert result['spent_today'] == 0 and result['codex_calls_today'] == 1


def test_claude_provider_is_the_rollback_with_websearch_only_and_the_call_cap(store):
    fake = Fake()
    result = run(store, NOW, fake, [], provider='claude')
    assert [(c['provider'], c['status']) for c in result['calls']] == [('claude', 'done')]
    cmd = fake.calls[0]
    assert cmd[cmd.index('--tools') + 1] == 'WebSearch' and cmd[cmd.index('--allowedTools') + 1] == 'WebSearch'
    assert cmd[cmd.index('--max-budget-usd') + 1] == '0.75' and cmd[cmd.index('--model') + 1] == 'claude-opus-5-5'
    assert '--strict-mcp-config' in cmd and '--safe-mode' in cmd
    assert news_watch.latest(store.db)[MURRAY]['provider'] == 'claude'
    assert result['spent_today'] == pytest.approx(.4)


@pytest.mark.parametrize('failure', ['exit', 'prose'])
def test_a_failed_codex_call_falls_back_to_claude_once(store, failure):
    fake = Fake(codex=failure)
    result = run(store, NOW, fake, [])
    assert [(c['provider'], c['status']) for c in result['calls']] == [
        ('codex', 'model_error' if failure == 'exit' else 'invalid_output'), ('claude', 'done')]
    assert news_watch.latest(store.db)[MURRAY]['provider'] == 'claude'


def test_codex_timeout_falls_back_and_the_codex_call_cap_does_not(store):
    def slow(cmd, **kw):
        if cmd[0] == news_watch.CODEX:
            assert kw['timeout'] == news_watch.CODEX_TIMEOUT
            raise subprocess.TimeoutExpired(cmd, kw['timeout'])
        return Fake()(cmd, **kw)
    result = run(store, NOW, slow, [])
    assert [(c['provider'], c['status']) for c in result['calls']] == [('codex', 'model_error'), ('claude', 'done')]
    fake = Fake()
    result = run(store, NOW + timedelta(hours=4), fake, [], codex_daily_calls=1)
    # Murray, now alert tier, still gets his Opus call; the routine Codex batch hits the cap with no fallback.
    assert [(c['provider'], c['status']) for c in result['calls']] == [('claude', 'done'), ('codex', 'daily_cap')]
    assert result['budget_exhausted'] and [c[0] for c in fake.calls] == [news_watch.CLAUDE]


def test_codex_call_cap_counts_calls_per_pacific_day(store):
    news_watch.init(store.db)
    for i in range(3):
        assert news_watch.claim_codex(store.db, f'k{i}', 'sweep', NOW, daily_calls=3)
    assert not news_watch.claim_codex(store.db, 'k3', 'sweep', NOW, daily_calls=3)
    assert news_watch.claim_codex(store.db, 'k4', 'sweep', NOW + timedelta(days=1), daily_calls=3)
    assert news_watch.spent(store.db, news_watch.pacific_day(NOW)) == 0
    assert news_watch.CODEX_DAILY_CALLS >= 100 and news_watch.DAILY_BUDGET_USD == 12.00


def test_no_second_sweep_within_three_hours_but_a_changed_espn_entry_gets_a_targeted_call(store):
    fake, sent = Fake(), []
    run(store, NOW, fake, sent)
    assert run(store, NOW + timedelta(hours=1), fake, sent)['calls'] == []
    store.feed[MURRAY] = {**FEED[MURRAY], 'return_date': '2026-11-25'}
    result = run(store, NOW + timedelta(hours=2), fake, sent)
    assert [(c['kind'], c['players']) for c in result['calls']] == [('targeted', ['Dejounte Murray'])]
    assert len(sent) == 1  # Same class, conflict already true: no new push.
    assert [c['kind'] for c in run(store, NOW + timedelta(hours=3, minutes=1), fake, sent)['calls']] == ['sweep']


def test_skips_fresh_targeted_overlap_and_twice_daily_healthy(store):
    fake = Fake()
    first = run(store, NOW, fake, [])  # 12:00 Pacific: everyone is new.
    assert first['searched'] == 3 and first['skipped'] == {}
    # 13:00, Murray's ESPN date moves: one targeted call, him only.
    store.feed[MURRAY] = {**FEED[MURRAY], 'return_date': '2026-11-25'}
    result = run(store, NOW + timedelta(hours=1), fake, [])
    assert [(c['kind'], c['players']) for c in result['calls']] == [('targeted', ['Dejounte Murray'])]
    # 13:30 it moves again: the targeted call covers him for an hour, so nothing runs.
    store.feed[MURRAY] = {**FEED[MURRAY], 'return_date': '2026-11-26'}
    result = run(store, NOW + timedelta(hours=1, minutes=30), fake, [])
    assert result['calls'] == [] and result['skipped'] == {'targeted_recent': 1}
    # 14:05: out of cover, still changed, so a targeted call again.
    result = run(store, NOW + timedelta(hours=2, minutes=5), fake, [])
    assert [c['players'] for c in result['calls']] == [['Dejounte Murray']]
    # 15:10 sweep: Murray is fresh (65 minutes, unchanged); Green, routine healthy, gets his evening search;
    # Mobley, a trade-watch target, is searched every sweep.
    calls = len(fake.calls)
    result = run(store, NOW + timedelta(hours=3, minutes=10), fake, [])
    assert result['skipped'] == {'fresh': 1}
    assert [(c['kind'], sorted(c['players'])) for c in result['calls']] == [('sweep', ['Evan Mobley', 'Jalen Green'])]
    assert len(fake.calls) == calls + 1  # One call, each player once.
    # 18:15 sweep: Green was searched this evening already; Murray and Mobley are searched.
    result = run(store, NOW + timedelta(hours=6, minutes=15), fake, [])
    assert result['skipped'] == {'healthy_twice_daily': 1}
    # Murray, alert tier since his first away-from-team answer, on Opus; Mobley on Terra.
    assert [(c['provider'], c['players']) for c in result['calls']] == [
        ('claude', ['Dejounte Murray']), ('codex', ['Evan Mobley'])]
    # The sweep row carries the reasons, and the report counts them.
    report = news_watch.report(store, NOW + timedelta(hours=6, minutes=15))
    assert report['last_sweep']['skipped'] == {'healthy_twice_daily': 1} and report['last_sweep']['searched'] == 2
    assert 'skipped: healthy (twice daily) 1' in news_watch.text(report)


def test_a_changed_official_status_or_a_flag_ends_the_skip(store):
    run(store, NOW, Fake(), [])
    news_watch.init(store.db)
    store.db.execute('CREATE TABLE absence_runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_at TEXT, payload TEXT)')
    store.db.execute('INSERT INTO absence_runs(run_at,payload) VALUES(?,?)', (NOW.isoformat(), json.dumps(
        {'records': [{'id': GREEN, 'official': {'status': 'Out'}}]})))
    store.db.commit()
    # Green's official status changed from none to Out: classified 30 minutes ago, searched anyway.
    result = run(store, NOW + timedelta(minutes=30), Fake(), [])
    assert [(c['kind'], c['players']) for c in result['calls']] == [('targeted', ['Jalen Green'])]
    assert news_watch.latest(store.db)[GREEN]['official'] == 'Out'
    # A pre-official classification compares on ESPN alone, so the first run after deploy is not a burst.
    assert not news_watch.changed({'espn': {'x': 1}}, {'espn': {'x': 1}, 'official': 'Out'})
    # His absence record flags him, so the 15:35 and 18:40 sweeps both search him once he is not fresh.
    for minutes in (215, 400):
        result = run(store, NOW + timedelta(minutes=minutes), Fake(), [])
        assert 'Jalen Green' in [n for c in result['calls'] for n in c['players']]


def test_push_on_class_change_into_an_alert_class_only(store):
    sent = []
    run(store, NOW, Fake(murray='out_short', conflicts=False), sent)
    assert sent == []
    run(store, NOW + timedelta(hours=4), Fake(murray='indefinite', conflicts=False), sent)
    assert len(sent) == 1 and sent[0].startswith('Dejounte Murray: out indefinitely. ')


def test_claude_daily_cap_stops_paid_calls_and_uses_sol(store):
    fake = Fake(cost=0.75)
    result = run(store, NOW, fake, [], daily_budget=1.00, provider='claude')
    assert [c['status'] for c in result['calls']] == ['done']
    run(store, NOW + timedelta(hours=4), fake, [], daily_budget=1.00, provider='claude')
    cmd = fake.calls[1]
    assert cmd[cmd.index('--max-budget-usd') + 1] == '0.25'  # The second call got only what was left.
    result = run(store, NOW + timedelta(hours=8), fake, [], daily_budget=1.00, provider='claude')
    assert result['budget_exhausted'] and len(fake.calls) == 5
    assert all(c[c.index('-m') + 1] == news_watch.SOL_MODEL for c in fake.calls[2:])


def test_outside_window_and_manual_runs(store):
    fake = Fake()
    night = NOW + timedelta(hours=12)  # 00:00 Pacific
    assert run(store, night, fake, [])['skipped']
    result = run(store, night, fake, [], only=[MURRAY, MOBLEY])
    assert result['calls'][0]['kind'] == 'manual' and set(result['calls'][0]['players']) == {'Dejounte Murray', 'Evan Mobley'}


@pytest.mark.parametrize('broken', [
    lambda o: o['players'].pop(),
    lambda o: o['players'][0].update(status_class='gone'),
    lambda o: o['players'][0].update(expected_return='Nov 20'),
    lambda o: o['players'][0].update(expected_return='2026-11-20', return_basis='none'),
    lambda o: o['players'][0].update(sources=[]),
    lambda o: o['players'][0].update(summary='word ' * 51),
    lambda o: o['players'][0].update(extra=1),
    lambda o: o['players'][0]['sources'][0].update(url='javascript:alert(1)'),
])
def test_malformed_output_is_rejected_and_nothing_is_frozen(store, broken):
    batch = [{'id': MURRAY, 'name': 'Dejounte Murray', 'role': 'ours', 'espn': {}},
             {'id': GREEN, 'name': 'Jalen Green', 'role': 'ours', 'espn': {}}]
    output = {'players': [entry(MURRAY, 'indefinite'), entry(GREEN, 'healthy')]}
    broken(output)
    with pytest.raises(ValueError):
        news_watch.validate(output, batch)


def test_tables_are_append_only(store):
    run(store, NOW, Fake(), [])
    with pytest.raises(sqlite3.DatabaseError):
        store.db.execute("UPDATE news_classifications SET payload='{}'")
    store.db.execute("INSERT INTO news_discarded(call_key,player_id,discarded_at,payload) VALUES('k',1,'t','{}')")
    with pytest.raises(sqlite3.DatabaseError):
        store.db.execute("DELETE FROM news_discarded")


# -- alert tier and sticky alerts (owner 2026-11-14) -------------------------------------------------

class Split(Fake):
    """Murray answers by provider: `terra` from Codex, `opus` (class, newest source date) from Claude."""
    def __init__(self, terra='out_short', opus=('away_from_team', '2026-11-13'), **kw):
        super().__init__(**kw)
        self.terra, self.opus, self.provider = terra, opus, None

    def answer(self, players):
        out = super().answer(players)
        for row in out['players']:
            if row['player_id'] == MURRAY:
                status, published = (self.terra, '2026-11-14') if self.provider == 'codex' else self.opus
                row.update(status_class=status, conflicts_espn=status in news_watch.ALERT and status != 'out_extended',
                           sources=[{'url': 'https://x.test/a', 'outlet': 'X', 'published': published}])
        return out

    def __call__(self, cmd, **kw):
        self.provider = 'codex' if cmd[0] == news_watch.CODEX else 'claude'
        return super().__call__(cmd, **kw)


def murray_away(store, sent=None):
    """Opus finds the trade request at noon: his standing alert."""
    run(store, NOW, Split(), sent if sent is not None else [], provider='claude')
    assert news_watch.standing(store.db)[MURRAY]['status_class'] == 'away_from_team'


def test_alert_tier_rule(store):
    news_watch.init(store.db)
    players = [{'id': MURRAY}, {'id': GREEN, 'ir': True}, {'id': MOBLEY}, {'id': 7}, {'id': 8}]
    assert news_watch.tier(store.db, players, {}) == {GREEN: ['ir']}
    murray_away(store)
    store.db.execute('CREATE TABLE absence_runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_at TEXT, payload TEXT)')
    store.db.execute('INSERT INTO absence_runs(run_at,payload) VALUES(?,?)', (NOW.isoformat(), json.dumps({'records': [
        {'id': MOBLEY, 'official': {'status': 'Out'}, 'non_injury': None},  # an injury absence: not alert tier
        {'id': 7, 'official': None, 'non_injury': {'category': 'personal', 'source': 'official'}}]})))
    store.db.execute('CREATE TABLE limbo_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT, kind TEXT, '
                     'player_id INTEGER, observed_at TEXT, payload TEXT)')
    for pid, days in ((8, 6), (MOBLEY, 8)):  # Mobley's event is older than 7 days.
        store.db.execute('INSERT INTO limbo_events(event_key,kind,player_id,observed_at,payload) VALUES(?,?,?,?,?)',
                         (f'k{pid}', 'team_change', pid, (NOW - timedelta(days=days)).isoformat(), '{}'))
    store.db.commit()
    _, flagged, reasons = news_watch.context(store.db, NOW)
    assert news_watch.tier(store.db, players, reasons) == {MURRAY: ['alert'], GREEN: ['ir'], 7: ['non_injury'],
                                                         8: ['limbo']}
    assert MOBLEY in flagged  # Still flagged for the skip rules, just not alert tier.
    # An Opus downgrade with a newer source ends the standing alert; so the tier.
    run(store, NOW + timedelta(hours=4), Split(opus=('day_to_day', '2026-11-14')), [], provider='claude')
    assert MURRAY not in news_watch.standing(store.db)


def test_alert_tier_routes_to_opus_and_routine_to_terra(store):
    store.set_preference('radar:acct:2027', {'roster_review': [
        {'id': MURRAY, 'name': 'Dejounte Murray', 'injury': 'OUT', 'slot': 13},  # our IR slot
        {'id': GREEN, 'name': 'Jalen Green', 'injury': 'ACTIVE', 'slot': 0}]})
    fake = Split(opus=('away_from_team', '2026-11-13'))
    result = run(store, NOW, fake, [])
    assert result['alert_tier'] == {'Dejounte Murray': ['ir']}
    assert [(c['provider'], c['players']) for c in result['calls']] == [
        ('claude', ['Dejounte Murray']), ('codex', ['Evan Mobley', 'Jalen Green'])]
    assert news_watch.latest(store.db)[MURRAY]['model'] == 'claude-opus-5-5'
    cmd = fake.calls[0]
    assert cmd[cmd.index('--model') + 1] == 'claude-opus-5-5' and cmd[cmd.index('--max-budget-usd') + 1] == '0.75'


def test_terra_cannot_downgrade_an_alert_and_opus_confirms_in_the_same_run(store, monkeypatch):
    sent = []
    murray_away(store, sent)
    pushes = len(sent)
    # Tier routing missed him (or any non-Opus path answered): Terra's out-short answer is refused, kept
    # visible, and Opus confirms him in the same run.
    monkeypatch.setattr(news_watch, 'tier', lambda db, players, reasons: {})
    fake = Split(terra='out_short', opus=('away_from_team', '2026-11-13'))
    result = run(store, NOW + timedelta(hours=4), fake, sent)
    assert [(c['kind'], c['provider'], c.get('discarded')) for c in result['calls']] == [
        ('sweep', 'codex', {'Dejounte Murray': 'non_opus_downgrade'}), ('confirm', 'claude', None)]
    assert [c['players'] for c in result['calls']][1] == ['Dejounte Murray']
    newest = news_watch.latest(store.db)[MURRAY]
    assert newest['status_class'] == 'away_from_team' and newest['provider'] == 'claude'
    [(raw,)] = store.db.execute('SELECT payload FROM news_discarded').fetchall()
    kept = json.loads(raw)
    assert (kept['status_class'], kept['provider'], kept['reason'], kept['alert_class']) == (
        'out_short', 'codex', 'non_opus_downgrade', 'away_from_team')
    assert len(sent) == pushes  # The reconfirmed alert is not news.
    report = news_watch.report(store, NOW + timedelta(hours=4))
    assert report['discarded'][0]['reason'] == 'non_opus_downgrade'
    assert 'discarded' in news_watch.text(report) and 'only Opus downgrades an alert' in news_watch.text(report)


def test_only_opus_with_a_newer_source_downgrades(store):
    murray_away(store)  # Alert sources dated 2026-11-13.
    stale = run(store, NOW + timedelta(hours=4), Split(opus=('out_short', '2026-11-13')), [], provider='claude')
    assert stale['calls'][0]['discarded'] == {'Dejounte Murray': 'no_newer_source'}
    assert stale['calls'][0]['confirm'] == []  # Opus already answered: no second call.
    assert news_watch.latest(store.db)[MURRAY]['status_class'] == 'away_from_team'
    run(store, NOW + timedelta(hours=8), Split(opus=('out_short', '2026-11-14')), [], provider='claude')
    assert news_watch.latest(store.db)[MURRAY]['status_class'] == 'out_short'
    # Undated alert sources compare on the alert's Pacific day.
    alert = {'classified_at': NOW.isoformat(), 'sources': [{'published': None}]}
    assert news_watch.newer_source({'sources': [{'published': '2026-11-13'}]}, alert)
    assert not news_watch.newer_source({'sources': [{'published': '2026-11-12'}, {'published': None}]}, alert)


def test_legacy_terra_downgrade_leaves_the_alert_standing_and_opus_does_not_repush(store):
    sent = []
    murray_away(store, sent)
    news_watch.init(store.db)
    store.db.execute('INSERT INTO news_classifications(call_key,player_id,classified_at,payload) VALUES(?,?,?,?)', (
        'manual:codex:x', MURRAY, (NOW + timedelta(hours=1)).isoformat(), json.dumps(
            {**entry(MURRAY, 'out_short'), 'name': 'Dejounte Murray', 'role': 'ours', 'espn': {}, 'provider': 'codex',
             'model': 'gpt-6.1-terra'})))
    store.db.commit()
    assert news_watch.standing(store.db)[MURRAY]['status_class'] == 'away_from_team'
    pushes = len(sent)
    run(store, NOW + timedelta(hours=4), Split(), sent, only=[MURRAY])
    assert news_watch.latest(store.db)[MURRAY]['provider'] == 'claude' and len(sent) == pushes


def test_alert_tier_spends_only_under_the_claude_caps(store):
    murray_away(store)  # $0.40 spent.
    fake = Split()
    result = run(store, NOW + timedelta(hours=4), fake, [], daily_budget=0.45)
    # Under the $0.10 minimum allowance: Sol covers the alert, while Terra handles routine players.
    assert [(c['provider'], c['status'], c['players']) for c in result['calls']] == [
        ('claude', 'daily_cap', ['Dejounte Murray']), ('codex', 'done', ['Dejounte Murray']),
        ('codex', 'done', ['Evan Mobley', 'Jalen Green'])]
    assert result['budget_exhausted'] and [c[0] for c in fake.calls] == [news_watch.CODEX, news_watch.CODEX]
    assert result['spent_today'] == pytest.approx(.4)
    assert (news_watch.CALL_BUDGET_USD, news_watch.DAILY_BUDGET_USD) == (0.75, 12.00)


def test_grade_played_and_return_against_espn():
    row = {'classified_at': NOW.isoformat(), 'status_class': 'out_extended', 'expected_return': '2026-11-24',
           'espn': {'feed': {'return_date': '2026-11-20'}}}
    box = [(NOW + timedelta(days=11), 30, False)]  # First game back Nov 24 (ET).
    assert news_watch.grade(row, box, NOW + timedelta(days=13)) is None
    graded = news_watch.grade(row, box, NOW + timedelta(days=14))
    assert graded['played_7'] == 0 and graded['played_14'] == 1
    assert graded['return_hit'] == 1 and graded['espn_return_hit'] == 0


def test_suggestion_only_never_sets_the_override(store):
    run(store, NOW, Fake(), [])
    [s] = news_watch.suggestions(store, NOW)
    assert s['id'] == MURRAY and s['until'] == '2026-11-27' and 'courtside policy --no-timeline' in s['command']
    assert get_policy(store).get('no_timeline', []) == []


# -- owner no-timeline override ----------------------------------------------------------------------

def slate(day, team=10):
    return {'date': day, 'games': {team: {'state': 'pre', 'start': f'{day}T23:00:00Z'}}}


def test_no_timeline_prices_no_games_before_until_and_leaves_readiness_alone(store):
    cfg_before = autopilot.config_fingerprint(autopilot.config(store))
    set_no_timeline(store, MURRAY, 'Dejounte Murray', '2026-11-27')
    assert autopilot.config_fingerprint(autopilot.config(store)) == cfg_before  # Policy store, not config.
    card = {'id': MURRAY, 'name': 'Dejounte Murray', 'team': 10, 'injury': 'OUT', 'projection': 30.0, 'slot': 0,
            'eligible': [0, 12], 'lineup_locked': False,
            'injury_report': {'status': 'Out', 'type': 'Ankle', 'return_date': '2026-11-20', 'date': '2026-11-12'}}
    slates = [slate('2026-11-21'), slate('2026-11-28')]
    now = datetime(2026, 11, 21, 12, tzinfo=timezone.utc)
    before = [market.scheduled_day([card], slates, {0: 1}, now, i, as_of='2026-11-21')[0] for i in range(2)]
    assert [len(d) for d in before] == [1, 1]  # ESPN's Nov 20 date prices Nov 21.
    [planned] = no_timeline_cards([card], get_policy(store))
    assert planned['injury_report']['return_date'] == '2026-11-27'
    assert planned['injury_report']['espn_return_date'] == '2026-11-20'
    after = [market.scheduled_day([planned], slates, {0: 1}, now, i, as_of='2026-11-21')[0] for i in range(2)]
    assert [len(d) for d in after] == [0, 1]
    # An ESPN ACTIVE listing does not price him either while the override holds.
    active = no_timeline_cards([{**card, 'injury': 'ACTIVE', 'injury_report': None}], get_policy(store))
    assert market.scheduled_day(active, slates, {0: 1}, now, 0, as_of='2026-11-21')[0] == []
    clear_no_timeline(store, MURRAY)
    assert no_timeline_cards([card], get_policy(store)) == [card]


def test_free_lane_never_reactivates_while_out():
    roster = [{'id': MURRAY, 'slot': 13, 'injury': 'OUT', 'team': 10},
              {'id': 5, 'slot': 12, 'injury': 'ACTIVE', 'team': 10, 'projection': 10, 'droppable': True}]
    lifecycle = {'out_id': MURRAY, 'placeholder_id': 5}
    assert free_moves.return_decision(roster, lifecycle, today='2026-11-21', playing={10})['kind'] == 'hold'


@pytest.mark.parametrize('failure', ['exit', 'prose', 'timeout'])
def test_opus_failure_uses_sol_once_and_records_the_model(store, failure):
    fake = Fake()

    def fail_opus(cmd, **kw):
        if cmd[0] == news_watch.CLAUDE:
            fake.calls.append(cmd)
            if failure == 'timeout':
                raise subprocess.TimeoutExpired(cmd, kw['timeout'])
            if failure == 'exit':
                return SimpleNamespace(returncode=1, stdout='', stderr='rate limited')
            result = {'type': 'result', 'subtype': 'success', 'structured_output': {'wrong': []}}
            return SimpleNamespace(returncode=0, stdout=json.dumps(result), stderr='')
        return fake(cmd, **kw)

    result = run(store, NOW, fail_opus, [], provider='claude')
    assert [(c['provider'], c['status']) for c in result['calls']] == [
        ('claude', 'invalid_output' if failure == 'prose' else 'model_error'), ('codex', 'done')]
    assert fake.calls[-1][fake.calls[-1].index('-m') + 1] == news_watch.SOL_MODEL
    assert news_watch.latest(store.db)[MURRAY]['model'] == news_watch.SOL_MODEL
    assert news_watch.codex_calls(store.db, news_watch.pacific_day(NOW)) == 1
    reservations = [json.loads(r) for r, in store.db.execute(
        "SELECT payload FROM news_calls WHERE status='reserved' AND cost_usd=0")]
    assert reservations == [{'provider': 'codex', 'model': news_watch.SOL_MODEL}]


def test_terra_and_opus_failure_reach_sol_without_looping(store):
    fake = Fake()

    def fail_primaries(cmd, **kw):
        if cmd[0] == news_watch.CLAUDE or cmd[cmd.index('-m') + 1] == news_watch.CODEX_MODEL:
            fake.calls.append(cmd)
            return SimpleNamespace(returncode=1, stdout='', stderr='unavailable')
        return fake(cmd, **kw)

    result = run(store, NOW, fail_primaries, [])
    assert [(c['provider'], c['status']) for c in result['calls']] == [
        ('codex', 'model_error'), ('claude', 'model_error'), ('codex', 'done')]
    assert news_watch.latest(store.db)[MURRAY]['model'] == news_watch.SOL_MODEL
    assert len(fake.calls) == 3
    assert news_watch.codex_calls(store.db, news_watch.pacific_day(NOW)) == 2


def test_sol_respects_the_shared_codex_cap(store):
    fake = Fake()
    result = run(store, NOW, fake, [], provider='claude', daily_budget=0, codex_daily_calls=0)
    assert [c['status'] for c in result['calls']] == ['daily_cap', 'daily_cap']
    assert result['budget_exhausted'] and not fake.calls


def test_sol_cannot_clear_a_standing_alert_or_repeat_failed_opus(store):
    murray_away(store)
    fake = Fake(murray='healthy', conflicts=False)

    def fail_opus(cmd, **kw):
        if cmd[0] == news_watch.CLAUDE:
            fake.calls.append(cmd)
            return SimpleNamespace(returncode=1, stdout='', stderr='rate limited')
        return fake(cmd, **kw)

    result = run(store, NOW + timedelta(hours=4), fail_opus, [], only=[MURRAY])
    assert len(fake.calls) == 2  # No same-run confirmation retry of the failed Opus search.
    assert result['calls'][-1]['discarded'] == {'Dejounte Murray': 'non_opus_downgrade'}
    assert news_watch.latest(store.db)[MURRAY]['status_class'] == 'away_from_team'


def test_failed_sol_stops_without_a_fallback_loop(store):
    fake = Fake(codex='prose')
    result = run(store, NOW, fake, [], provider='claude', daily_budget=0)
    assert [c['status'] for c in result['calls']] == ['daily_cap', 'invalid_output']
    assert len(fake.calls) == 1 and not news_watch.latest(store.db)


def test_one_push_per_alert_episode_while_opus_rewords_it(store):
    """Owner 2026-11-26: Murray's trade request pushed five times in three days as Opus moved him between
    away, indefinite and day-to-day. Alert-to-alert moves never push; a re-entry within 7 days is a repeat."""
    sent = []
    murray_away(store, sent)
    assert len(sent) == 1
    steps = [('indefinite', '2026-11-14'), ('day_to_day', '2026-11-15'), ('away_from_team', '2026-11-16')]
    for hours, opus in zip((4, 8, 12), steps):
        run(store, NOW + timedelta(hours=hours), Split(opus=opus), sent, provider='claude', only=[MURRAY])
    assert news_watch.latest(store.db)[MURRAY]['status_class'] == 'away_from_team' and len(sent) == 1
    statuses = [s for s, in store.db.execute('SELECT status FROM news_pushes ORDER BY seq')]
    assert statuses == ['sent', 'repeat']
    # Season over always pushes; so does a fresh episode once a week has passed.
    run(store, NOW + timedelta(hours=16), Split(opus=('season_ending', '2026-11-17')), sent, provider='claude',
        only=[MURRAY])
    assert len(sent) == 2 and 'season over' in sent[1]
    run(store, NOW + timedelta(days=8), Split(opus=('day_to_day', '2026-11-21')), sent, provider='claude',
        only=[MURRAY])
    run(store, NOW + timedelta(days=16), Split(opus=('away_from_team', '2026-11-29')), sent, provider='claude',
        only=[MURRAY])
    assert len(sent) == 3
