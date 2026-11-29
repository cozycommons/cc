"""Guard behaviour on saved synthetic inputs. No ESPN or production data."""
from copy import deepcopy
from datetime import datetime, timezone
import pytest
from courtside import lead_guard, whatif
from test_whatif import ctx, card, roster, snapshot, AP, DAYS, PG, LIVE, NOW, DATES


def fixture(c=None):
    c = c or ctx()
    c['rest_risk'] = {'status': 'off', 'factors': {}}
    days = []
    for i, slate in enumerate(c['slates']):
        from courtside.market import scheduled_day
        from espn.lineup import _match_scheduled
        available, slots = scheduled_day(c['roster'], c['slates'], c['counts'], c['now'], i)
        chosen = _match_scheduled(available, slots)
        ours = [dict(id=p['player_id'], mean=p['mean'], p_play=p['p_play']) for p in available if p['player_id'] in chosen]
        days.append(dict(date=slate['date'], players=[ours, [dict(id=100, mean=60, p_play=.97)]]))
    capture = dict(version='scenario-v2', date=DATES[0], through=DATES[2], scores=[0, 0], days=days)
    return c, capture


def test_only_start_loss_blocks_tight_match_but_passes_huge_lead():
    c, capture = fixture()
    drop = c['roster'][2]
    assert lead_guard.odds_delta(capture, c, drop=drop, effective=DATES[0])['verdict'] == 'blocked'
    capture['scores'] = [1000, 0]
    assert lead_guard.odds_delta(capture, c, drop=drop, effective=DATES[0])['verdict'] == 'ok'


def test_safe_date_never_comes_from_cutting_a_better_player():
    # P9 (18) beats nobody; P3 (20) passes the guard after his Saturday game but is the better player.
    c, capture = fixture()
    add = {**c['pool'][0], 'injury': 'OUT', 'injury_report': {'return_date': '2026-11-10'}}
    c['roster'] = [dict(p, never_drop=p['id'] != 3) for p in c['roster']]
    result = lead_guard.safe_dates(add, capture, c, LIVE, effective=DATES[0])
    assert result['safe'] is None
    assert all(r['ros_per_game'] < 0 for r in result['rows'])


def test_return_after_matchup_earns_no_points_and_safe_date_follows_last_game():
    c, capture = fixture(whatif.context(snapshot(roster(), [card(9, 24, 1, [PG])]), DAYS, active_play=AP))
    add = {**c['pool'][0], 'injury': 'OUT', 'injury_report': {'return_date': '2026-11-10'}}
    baseline, after = lead_guard.scenarios(capture, c, add, c['roster'][2], DATES[0])
    assert not any(p['id'] == add['id'] for d in after for p in d['players'][0])
    # Only Saturday's center is droppable; first passing date is Sunday.
    c['roster'] = [dict(p, never_drop=p['id'] != 3) for p in c['roster']]
    result = lead_guard.safe_dates(add, capture, c, LIVE, effective=DATES[0])
    assert result['safe']['date'] == DATES[2]


def test_named_drop_prices_every_date_with_that_drop_even_when_protected():
    # `whatif --add X --drop Y --when`: the owner's exact cut, priced per date, never swapped for the engine's pick.
    c, capture = fixture()
    c['roster'] = [dict(p, never_drop=p['id'] == 2) for p in c['roster']]
    result = lead_guard.safe_dates(c['pool'][0], capture, c, LIVE, effective=DATES[0], drop_id=2)
    assert result['rows'] and {r['drop']['id'] for r in result['rows']} == {2}
    free = lead_guard.safe_dates(c['pool'][0], capture, c, LIVE, effective=DATES[0])
    assert all(r['drop'] is None or r['drop']['id'] != 2 for r in free['rows'])


def test_rest_scales_probability_in_both_scenarios_without_mutating_capture():
    c, capture = fixture()
    original = deepcopy(capture)
    c['rest_risk'] = {'status': 'ok', 'factors': {'1': {DATES[1]: .52}}}
    before, after = lead_guard.scenarios(capture, c, c['pool'][0], c['roster'][2], DATES[0])
    for days in (before, after):
        p = next(p for p in days[1]['players'][0] if p['id'] == 1)
        old = next(p for p in capture['days'][1]['players'][0] if p['id'] == 1)
        assert p['p_play'] == pytest.approx(old['p_play'] * .52)
        assert p['mean'] == pytest.approx(old['mean'])
    assert capture == original


def test_unknown_inputs_and_after_matchup():
    c, capture = fixture()
    assert lead_guard.odds_delta({}, c, effective=DATES[0])['verdict'] == 'unknown'
    c['rest_risk'] = {'status': 'stale'}
    assert lead_guard.odds_delta(capture, c, effective=DATES[0])['verdict'] == 'unknown'
    assert lead_guard.odds_delta(capture, c, effective='2026-11-09')['verdict'] == 'ok'


def test_locked_drop_preserves_start_and_slot():
    c, capture = fixture()
    c['roster'][0].update(slot=0, lineup_locked=True)
    before, after = lead_guard.scenarios(capture, c, c['pool'][0], c['roster'][0], DATES[0])
    assert next(p for p in after[0]['players'][0] if p['id'] == 1) == before[0]['players'][0][0]
    assert len(after[0]['players'][0]) <= 3


@pytest.mark.parametrize('verdict,override', [('blocked', False), ('unknown', False), ('blocked', True), ('unknown', True)])
def test_cli_apply_refuses_risk_unless_overridden(monkeypatch, capsys, verdict, override):
    from courtside import cli
    from espn import roster_swap
    from courtside.storage import SQLiteStore
    store = SQLiteStore(':memory:')
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    monkeypatch.setattr(store, 'get_account', lambda _: dict(id='a', espn_s2='fake', swid='fake', league_id=1, season=2027))
    monkeypatch.setattr(cli, 'EspnClient', lambda *a: object())
    monkeypatch.setattr(cli, 'roster_lock', lambda _: {})
    monkeypatch.setattr(cli, 'swap_lead_guard', lambda *a, **k: dict(verdict=verdict, reason='test'))
    calls = []
    def run(*a, **k):
        k['before_submit']({}, {})
        calls.append('submit')
        return {'status': 'preview'}  # Stop before the post-success watcher.
    monkeypatch.setattr(roster_swap, 'run_swap', run)
    monkeypatch.setattr('sys.argv', ['courtside', 'swap', '--add', 'A', '--drop', 'D', '--apply'] +
                        (['--allow-matchup-risk'] if override else []))
    if override:
        cli.main()
        assert calls == ['submit']
        assert '"allow_matchup_risk": true' in capsys.readouterr().out
    else:
        with pytest.raises(roster_swap.SwapRefused, match='lead guard'):
            cli.main()
        assert not calls


def test_request_local_draw_cache_preserves_paired_result():
    c, capture = fixture()
    expected = lead_guard.odds_delta(capture, c, c['pool'][0], c['roster'][2], effective=DATES[0])
    cache = {}
    actual = lead_guard.odds_delta(capture, c, c['pool'][0], c['roster'][2], effective=DATES[0], draw_cache=cache)
    assert actual == expected
    assert cache
    assert lead_guard.odds_delta(capture, c, c['pool'][0], c['roster'][2], effective=DATES[0], draw_cache=cache) == expected


def test_next_day_preview_before_the_lock_prices_tomorrow(monkeypatch):
    # 2026-11-14: a --next-day preview before the lock (effective date not set yet) read unknown,
    # effective_date_unverified. It prices the next scoring day; apply still refuses before the lock.
    from courtside import cli
    from datetime import timedelta
    today = datetime.now(whatif.PACIFIC).date()
    c, capture = fixture()
    monkeypatch.setattr(whatif, '_load', lambda store: (None, {}, c))
    monkeypatch.setattr(lead_guard, 'saved_capture', lambda store: capture)
    seen = []
    monkeypatch.setattr(lead_guard, 'odds_delta', lambda *a, effective, **k: seen.append(effective) or {'verdict': 'ok'})
    plan = {'add': {'id': c['pool'][0]['id']}, 'drop': {'id': c['roster'][0]['id']},
            'roster_lock': {'state': 'open', 'date': today.isoformat()},
            'effective': {'mode': 'next_day', 'date': None, 'refused': "next-day mode is for after today's lock"}}
    assert cli.swap_lead_guard(None, plan, True)['verdict'] == 'ok'
    assert seen == [(today + timedelta(days=1)).isoformat()]
