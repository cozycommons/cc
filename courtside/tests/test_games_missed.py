import json
import sqlite3
from datetime import datetime, timezone

import pytest

from courtside import games_missed as gm


def row(pid, played, season=2022, minutes=32, games=82):
    return dict(pid=pid, name=str(pid), season=season, minutes=minutes, age=28,
                played=played, games=games)


def test_shrinkage_and_multi_season_absences():
    pool = [row(i, 70) for i in range(10, 30)]
    thin = gm.estimate_v1(pool+[row(1, 10, games=12)], 1, 2023)
    assert 10/12 < thin['share'] < thin['prior']
    rows = pool+[row(pid, plays, s) for s in (2022, 2023, 2024)
                 for pid, plays in ((1, 35), (2, 80))]
    assert gm.estimate(rows, 1, 2025)['share'] < gm.estimate(rows, 2, 2025)['share']


def test_bench_dnps_do_not_set_an_injury_price():
    rows = [row(1, 12, minutes=8), row(2, 80)]
    assert gm.estimate(rows, 1, 2023) is None
    assert gm.estimate(rows, 2, 2023)['prior'] == pytest.approx(80/82)


def test_walk_forward_excludes_held_and_future_rows(monkeypatch):
    original = gm.estimate_v1
    def checked(rows, pid, target):
        assert all(r['season'] < target for r in rows)
        return original(rows, pid, target)
    monkeypatch.setattr(gm, 'estimate_v1', checked)
    score = gm.scorecard([row(i, 50+i, s) for s in (2022, 2023, 2024, 2025, 2030) for i in range(1, 12)])
    assert [f['season'] for f in score['folds']] == [2023, 2024, 2025]
    assert score['player_seasons'] == 33


def test_read_only_report_unknown_and_current_settled_boxes(tmp_path):
    db = sqlite3.connect(tmp_path/'isolated.sqlite3')
    db.executescript('CREATE TABLE accounts(id,season); INSERT INTO accounts VALUES("a",2027); '
                     'CREATE TABLE breakout_games(account_id,season,player_id,payload);')
    for day, dnp in ((1, False), (2, True)):
        g = dict(tipoff=f'2026-11-0{day}T01:00:00Z', observed_at=f'2026-11-0{day}T05:00:00Z',
                 minutes=30 if not dnp else 0, dnp=dnp)
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)', ('a',2027,999999,json.dumps(g)))
    db.commit()
    rows, season = gm.history(db, now=datetime(2026,11,3,tzinfo=timezone.utc))
    current = next(r for r in rows if r['pid'] == 999999)
    assert (current['played'], current['games']) == (1, 2)
    assert gm.estimate(rows, 999999, season) is not None
    assert 'Nobody Unknown: unknown' in gm.read_only_report('Nobody Unknown', tmp_path/'isolated.sqlite3')
    db.close()


def test_whatif_lines_known_and_unknown():
    from courtside.whatif import trade_text
    def piece(pid, price, risk):
        return dict(id=pid, name=str(pid), form=dict(fpts=None), potential=None,
                    projection=dict(espn=price, ours=price), injury='ACTIVE',
                    autopilot_ppg=price, season_risk=risk)
    risk = gm.estimate([row(1, 40), row(2,80)], 1, 2023)
    players = dict(give=[piece(1, 50, risk)], get=[piece(2, 40, None)])
    result = dict(basis='test', captured_at='2026-11-11', window=dict(start='a',end='b'), partner='Rival',
                  players=players, our_price_gain=-10, projected=dict(ours=0,ours_espn=0,partner=0),
                  acceptance_gate=True, drops={})
    text = trade_text(result)
    assert 'expected remaining share' in text and 'measured on 2025 holdout, unproven prospectively' in text
    assert '2: games-missed-v2.1 unknown' in text
    assert 'games-missed-v2.1 our-price check (unproven, display only): unknown' in text
    players['get'][0]['season_risk'] = gm.estimate([row(1,40),row(2,80)],2,2023)
    text = trade_text(result)
    assert 'games-missed-v2.1 our-price check (unproven, display only): +' in text


def test_spells_count_team_opportunities_and_b2b_singles():
    days = ['2024-01-01','2024-01-02','2024-01-04','2024-01-10','2024-01-11','2024-01-13']
    assert gm.absence_spells(days, [days[1],days[2],days[4]]) == dict(spells=[1,1,1], b2b_singles=2)
    assert gm.absence_spells(days, [days[2]]) == dict(spells=[2,3], b2b_singles=0)
    assert gm.absence_spells(days, days) == dict(spells=[], b2b_singles=0)
    assert gm.absence_spells([], []) == dict(spells=[], b2b_singles=0)


def test_selection_refuses_holdout_and_discards_future(monkeypatch):
    for seasons in ((2025,), (2023,2025), (2030,)):
        with pytest.raises(ValueError, match='holdout is sealed'):
            gm.select_variant([], seasons=seasons)
    def checked(rows, *, seasons, variant):
        assert max(r['season'] for r in rows) == 2024
        assert tuple(seasons) == (2023,2024)
        return dict(mae=dict(model=gm.VARIANTS.index(variant)))
    monkeypatch.setattr(gm, 'scorecard', checked)
    assert gm.select_variant([row(1,60,s) for s in (2022,2023,2024,2025,2030)])['winner'] == 'v1'


@pytest.mark.parametrize('variant', gm.VARIANTS)
def test_experimental_estimates_never_read_future(variant):
    rows = [dict(row(i,50+i,s), spells=[3,8]) for s in (2022,2023) for i in (1,2,3)]
    expected = gm.experimental_estimate(rows,1,2024,variant)
    assert gm.experimental_estimate(rows+[dict(row(1,0,2024),spells=[82]),row(2,0,2030)],1,2024,variant) == expected


def test_v2_shrinks_and_reprices_consistently():
    rows = [row(1,30),row(2,80),row(3,70)]
    old = gm.estimate_v1(rows,1,2023)
    new = gm.estimate(rows,1,2023)
    league = 180/246
    assert new['share'] == pytest.approx((old['share']+league)/2)
    assert new['factor'] == pytest.approx(new['share']/.97)
    assert new['interval'] == pytest.approx([(x+league)/2 for x in old['interval']])
    assert gm.estimate(rows,999,2023) is None


def test_freeze_immutable_and_only_scores_future_settled_opportunities(tmp_path,monkeypatch):
    source = sqlite3.connect(tmp_path/'source.sqlite3')
    source.executescript('CREATE TABLE accounts(id,season); INSERT INTO accounts VALUES("a",2027); '
                         'CREATE TABLE breakout_games(account_id,season,player_id,payload);')
    rows = [row(1,60),row(2,80)]
    monkeypatch.setattr(gm,'history',lambda db,now=None: (rows,2027))
    dest = sqlite3.connect(tmp_path/'freezes.sqlite3')
    stamp = datetime(2026,11,11,18,tzinfo=timezone.utc)
    assert gm.freeze(source,dest,now=stamp) == 2
    frozen = dest.execute('SELECT * FROM games_missed_freezes').fetchall()
    rows[0]['played'] = 10
    gm.freeze(source,dest,now=stamp)
    assert dest.execute('SELECT * FROM games_missed_freezes').fetchall() == frozen
    for day,observed,dnp in ((10,10,False),(12,12,True),(13,15,False),(15,15,False)):
        g = dict(tipoff=f'2026-11-{day}T20:00:00Z',observed_at=f'2026-11-{observed}T23:00:00Z',
                 dnp=dnp,minutes=0 if dnp else 30)
        source.execute('INSERT INTO breakout_games VALUES(?,?,?,?)',('a',2027,1,json.dumps(g)))
    scores = gm.prospective_scores(source,dest,now=datetime(2026,11,14,tzinfo=timezone.utc))
    assert scores[0]['games'] == 1 and scores[0]['realized'] == 0
    assert scores[1]['games'] == 0 and scores[1]['realized'] is None
    assert source.execute("SELECT name FROM sqlite_master WHERE name='games_missed_freezes'").fetchone() is None
    source.close()
    dest.close()


def test_selection_reuses_an_opened_fold_only_when_asked_and_records_the_look(monkeypatch, tmp_path):
    from courtside import research_looks
    monkeypatch.setattr(research_looks, 'LOOKS', tmp_path/'looks.jsonl')
    monkeypatch.setattr(gm, 'scorecard', lambda rows, *, seasons, variant: dict(mae=dict(model=gm.VARIANTS.index(variant))))
    with pytest.raises(ValueError, match='holdout is sealed'):
        gm.select_variant([], seasons=(2023, 2025))
    assert not research_looks.entries()
    with pytest.raises(ValueError, match='holdout is sealed'):
        gm.select_variant([], seasons=(2022, 2025), reuse=True)  # 2022 is warmup, not an opened fold
    result = gm.select_variant([row(1, 60, s) for s in (2023, 2024, 2025)], seasons=(2023, 2024, 2025), reuse=True)
    assert result['looks'] == [dict(study='games-missed selection', split='games-missed:2025', look_count=1,
                                    reused=True, evidence=research_looks.WEAKER)]
    gm.select_variant([], seasons=(2025,), reuse=True)
    assert [e['look_count'] for e in research_looks.entries()] == [1, 2]
    assert 'looks' not in gm.select_variant([], seasons=(2023, 2024), reuse=True)


def _history_module(monkeypatch):
    import importlib.util
    from pathlib import Path
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]/'scripts'))
    spec = importlib.util.spec_from_file_location('gm_history',Path(__file__).resolve().parents[1]/'scripts/games_missed_history.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_history_experiment_reuse_keeps_the_first_result_and_labels_the_look(monkeypatch, tmp_path):
    from courtside import research_looks
    module = _history_module(monkeypatch)
    monkeypatch.setattr(research_looks, 'LOOKS', tmp_path/'looks.jsonl')
    monkeypatch.setattr(gm, 'select_variant', lambda rows: dict(winner='v1'))
    monkeypatch.setattr(gm, 'scorecard', lambda rows, **kw: dict(gaps=dict(league=dict(interval=[-.02, -.01]))))
    monkeypatch.setattr(gm, 'experimental_estimate', lambda rows, pid, season, variant: dict(share=pid/40))
    rows = [row(pid, 40+pid, 2025) for pid in range(1, 21)]
    first = tmp_path/'result.json'
    first.write_text('{"first": true}')
    with pytest.raises(FileExistsError):
        module.experiment(rows, first)
    assert not research_looks.entries()
    result = module.experiment(rows, first, reuse=True)
    assert json.loads(first.read_text()) == {'first': True}
    saved = json.loads((tmp_path/'result-look1.json').read_text())
    assert saved['reused'] is True and saved['look_count'] == 1 == result['look_count']
    assert saved['evidence'] == research_looks.WEAKER
    assert research_looks.entries()[0]['split'] == 'games-missed:2025'


def test_importer_spells_and_excludes_ambiguous_tenure(monkeypatch):
    from pathlib import Path
    module = _history_module(monkeypatch)
    boxes = [dict(season=2022,game_date=day,team_id=1,athlete_id=pid,
                  athlete_display_name=str(pid),mins=30)
             for day,pid in [('2022-01-01',1),('2022-01-02',2),('2022-01-04',1)]]
    boxes += [dict(boxes[0],team_id=2,athlete_id=3),dict(boxes[0],athlete_id=3)]
    monkeypatch.setattr(module,'query',lambda sql: boxes if 'player_box' in sql else [])
    records = module.build(Path('/unused'))
    assert {r['pid'] for r in records} == {1,2}
    assert records[0]['spells'] == [1] and records[0]['games'] == 3
    assert records[1]['spells'] == [1]
    with pytest.raises(FileExistsError):
        module.experiment([],Path(__file__))


def test_ranked_math_unknown_and_rank_change():
    rows = [row(1, 30, 2026), row(2, 80, 2026)]
    players = [dict(id=i, name=str(i), team_id=3 if i == 1 else 7) for i in (1,2,3)]
    ranked = gm.ranked_rows(players, {1:50, 2:48, 3:45}, rows, 2027)
    assert [p['id'] for p in ranked] == [2,3,1]
    assert ranked[0]['expected'] == pytest.approx(48*gm.estimate(rows,2,2027)['share']/gm.ACTIVE_LONG_PLAY)
    assert ranked[0]['absolute_expected'] == pytest.approx(48*ranked[0]['risk']['share'])
    assert ranked[0]['rank_change'] == 1
    assert ranked[1]['risk'] is None and ranked[1]['expected'] == 45
    assert gm.estimate(rows, 1, 2027)['history'][0]['season'] == 2026
    assert gm.estimate(rows, 1, 2025) is None


def test_ranked_team_filter_and_read_only_sqlite(tmp_path, monkeypatch):
    from courtside import trade_pricing
    from courtside.storage import SQLiteStore
    store = SQLiteStore(tmp_path/'isolated.sqlite3')
    store.db.execute('INSERT INTO accounts VALUES(?,?,?,?,?)',('a','test',1,2027,b''))
    entries = [dict(playerPoolEntry=dict(player=dict(id=i,fullName=str(i),stats=[]))) for i in (1,2)]
    saved = dict(captured_at='2026-11-11',our_team_id=3,roster_version='v',_entries=entries,_settings={},
                 teams=[dict(id=3,name='Team Seven'),dict(id=7,name='Rival')])
    store.set_preference('workbench:a:2027',saved)
    store.set_preference('roster_membership:a:2027',dict(version='v',teams={'3':[1],'7':[2]}))
    monkeypatch.setattr(trade_pricing,'our_prices',lambda *args: {1:50,2:60})
    monkeypatch.setattr(gm,'history',lambda db,now=None: ([row(1,60,2026),row(2,80,2026)],2027))
    store.close()
    result = gm.read_only_ranked(7,tmp_path/'isolated.sqlite3')
    assert [p['id'] for p in result['sections'][0]['rows']] == [2]
    assert {p['id'] for p in result['rows']} == {1,2}
    assert gm.read_only_ranked('Seven',tmp_path/'isolated.sqlite3')['sections'][0]['rows'][0]['id'] == 1
    assert len(gm.read_only_ranked(path=tmp_path/'isolated.sqlite3')['sections']) == 2
    with pytest.raises(ValueError,match='No unique team'):
        gm.read_only_ranked('absent',tmp_path/'isolated.sqlite3')


def test_scheduled_freeze_same_connection_daily_and_grading(tmp_path,monkeypatch):
    db = sqlite3.connect(tmp_path/'scheduled.sqlite3')
    db.executescript('CREATE TABLE accounts(id,season); INSERT INTO accounts VALUES("a",2027);')
    monkeypatch.setattr(gm,'history',lambda db,now=None: ([row(1,60,2026)],2027))
    first = datetime(2026,11,11,18,tzinfo=timezone.utc)
    gm.freeze(db,db,now=first)
    gm.freeze(db,db,now=first)
    assert db.execute('SELECT count(*) FROM games_missed_freezes').fetchone()[0] == 1
    gm.freeze(db,db,now=datetime(2026,11,12,18,tzinfo=timezone.utc))
    assert db.execute('SELECT count(*) FROM games_missed_freezes').fetchone()[0] == 2
    assert all(s['realized'] is None for s in gm.prospective_scores(db,db,now=first))


def schedule_db(tmp_path):
    db = sqlite3.connect(tmp_path/'schedule.sqlite3')
    db.executescript('CREATE TABLE accounts(id,season); INSERT INTO accounts VALUES("a",2027); '
                     'CREATE TABLE breakout_games(account_id,season,player_id,payload); '
                     'CREATE TABLE season_schedules(season,captured_at,payload); '
                     'CREATE TABLE injury_feed_snapshots(observed_at,payload);')
    db.execute('INSERT INTO season_schedules VALUES(?,?,?)', (2027,'2026-10-30T00:00:00Z',json.dumps(
        dict(days={f'2026-11-0{d}':[1,2] for d in range(1,5)}))))
    def roster(pid,team,day):
        db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?)',
                   (f'2026-{day}T12:00:00Z',json.dumps(dict(players={str(pid):dict(team=team)}))))
    def box(pid,day):
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)', ('a',2027,pid,json.dumps(dict(
            tipoff=f'2026-11-0{day}T20:00:00Z',observed_at=f'2026-11-0{day}T23:00:00Z',
            event_id=f'{pid}-{day}',dnp=False,minutes=30))))
    for pid,team in ((100,1),(200,2)):
        roster(pid,team,'10-31')
        for d in range(1,5):
            box(pid,d)
    return db,roster,box


def test_schedule_three_missing_boxes_and_freeze_grade(tmp_path):
    db,roster,box = schedule_db(tmp_path)
    roster(1,1,'10-31')
    box(1,1)
    now=datetime(2026,11,5,12,tzinfo=timezone.utc)
    outcomes=gm.current_outcomes(db,'a',2027,now=now)[1]
    assert len(outcomes['opportunities']) == 4
    assert sum(g['dnp'] for g in outcomes['opportunities']) == 3
    assert outcomes['coverage'] == 'verified completed team schedule'
    rows,_=gm.history(db,now=now)
    r=next(r for r in rows if r['pid']==1 and r['season']==2027)
    assert (r['played'],r['games']) == (1,4)
    assert gm.estimate(rows,1,2027) is not None
    gm.freeze(db,db,now=datetime(2026,11,1,23,30,tzinfo=timezone.utc))
    score=next(s for s in gm.prospective_scores(db,db,now=now) if s['pid']==1)
    assert score['games']==3 and score['realized']==0
    assert score['coverage']=='verified completed team schedule'


def test_current_trade_unknown_gap_late_start_and_unverified_completion(tmp_path):
    db,roster,box=schedule_db(tmp_path)
    roster(1,1,'10-31'); roster(1,2,'11-03')
    box(1,1); box(1,3)
    roster(2,1,'11-03'); box(2,3)
    now=datetime(2026,11,5,12,tzinfo=timezone.utc)
    outcomes=gm.current_outcomes(db,'a',2027,now=now)
    assert [g['day'] for g in outcomes[1]['opportunities']]==['2026-11-01','2026-11-03','2026-11-04']
    assert outcomes[1]['unknown_games']==1
    assert len(outcomes[2]['opportunities'])==2
    db.execute('DELETE FROM breakout_games WHERE player_id=100')
    outcomes=gm.current_outcomes(db,'a',2027,now=now)
    assert len(outcomes[2]['opportunities'])==1
    assert 'partial schedule' in outcomes[2]['coverage']


def test_historical_lost_season_and_multiteam_midpoint(monkeypatch):
    import importlib.util
    from pathlib import Path
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]/'scripts'))
    spec=importlib.util.spec_from_file_location('gm_history',Path(__file__).resolve().parents[1]/'scripts/games_missed_history.py')
    module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    players={};teams={}
    days=[f'2024-01-{d:02}' for d in range(1,21)]
    for year in (2023,2024):
        for team in (1,2): teams[year,team]=set(days)
    def player(year,pid,team,dates,mins):
        games=players.setdefault((year,pid),{})
        for d in dates: games[team,d]=dict(athlete_display_name=str(pid),mins=mins)
    player(2023,1,1,days,30);player(2023,2,1,days,8)
    for pid in (1,2,3):player(2024,pid,1,days,0)
    player(2023,4,1,days,30)
    player(2024,4,1,days[:5],30);player(2024,4,2,days[10:],30)
    records=module.stitch(players,teams,{})
    lost={r['pid']:r for r in records if r['season']==2024}
    assert gm.rotation(lost[1]) and lost[1]['played']==0 and lost[1]['games']==20
    assert not gm.rotation(lost[2]) and not gm.rotation(lost[3])
    assert lost[4]['played']==15 and lost[4]['games']==20
    assert lost[4]['coverage']=='approximate multi-team midpoint tenure'
    # Prior-season eligibility cannot use a future rotation season.
    assert not gm.rotation(next(r for r in records if r['pid']==3))


def test_pile_up_two_or_more_of_three_with_known_probabilities():
    # Exactly two: .5*.2*.9 + .5*.8*.1 + .5*.2*.1 = .14; all three: .01.
    assert gm.at_least_two([.5, .2, .1]) == pytest.approx(.15)
    assert gm.at_least_two([.5]) == 0
    assert gm.at_least_two([1., 1., 0.]) == pytest.approx(1.)


def test_pile_up_windows_top_n_and_a_dated_out_report():
    # One ten-game spell a season: a 7-game window is mostly out for 10+7-1-2*3 = 10 of 76 starts.
    pool = [dict(row(i, 72), spells=[10]) for i in range(10, 30)]
    rows = pool+[row(pid, plays, 2026) for pid, plays in ((1, 50), (2, 70), (3, 80), (4, 81))]  # No spells: pool only.
    factor = gm.clustering(rows)
    assert factor == pytest.approx((10/76)/(10/82))
    players = [dict(id=i, name=f'P {i}', value=v) for i, v in ((1, 40), (2, 35), (3, 30), (4, 5))]
    out = gm.pile_up(players, rows, 2027, {1: {'status': 'Out', 'return_date': '2026-11-25'}}, '2026-11-12', top=3)
    assert [p['id'] for p in out['players']] == [1, 2, 3]  # Top three by value only.
    base = [gm.window_out(gm.estimate(rows, i, 2027)['share'], factor) for i in (1, 2, 3)]
    near, semi, final = out['windows']
    assert near['p_two_plus'] == pytest.approx(gm.at_least_two([1., base[1], base[2]]))  # Back after the midpoint.
    assert semi['p_two_plus'] == final['p_two_plus'] == pytest.approx(gm.at_least_two(base))
    assert (semi['start'], final['end']) == ('2027-03-01', '2027-03-28')
    # No spell evidence leaves every player unknown rather than inventing a window rate.
    assert gm.pile_up(players, [row(1, 60, 2026)], 2027, {}, '2026-11-12')['windows'][0]['unknown'] == 4


def test_availability_display_leaves_values_and_hold_bar_alone(monkeypatch):
    from courtside import next_week
    rows = [row(1, 50, 2026), row(2, 80, 2026)]
    monkeypatch.setattr(gm, 'history', lambda db, now=None: (rows, 2027))
    monkeypatch.setattr(gm, 'latest_returns', lambda db: {})
    ours = [dict(id=1, name='A', value=40.), dict(id=2, name='B', value=30.), dict(id=3, name='C', value=20.)]
    before = [dict(c) for c in ours]
    live = dict(holds={1, 3}, guarded=set(), pins_hold={2})
    result = next_week._availability(None, ours, live, {'date': '2026-11-12'})
    assert [{k: c[k] for k in before[0]} for c in ours] == before
    a = ours[0]['availability']
    assert a['label'] == 'unproven' and a['expected'] == pytest.approx(40*a['share']/gm.ACTIVE_LONG_PLAY)
    assert ours[2]['availability'] is None
    assert [p['id'] for p in result['players']] == [1, 2, 3]
