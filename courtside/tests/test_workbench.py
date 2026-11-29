"""Offline analytical contracts, with no ESPN access."""
import copy
from datetime import date

import pytest
from courtside import market_heat, trade_lenses, trades, workbench
from test_trades import league, nba_schedule, player, NOW

WEIGHTS = [{'stat_id': k, 'points': v} for k, v in {0:1,6:1,3:2,2:4,1:4,11:-2,13:2,14:-1,15:1,16:-1,17:1}.items()]


def test_exact_league_decomposition():
    stats = {'0':20,'6':8,'3':5,'2':2,'1':1,'11':3,'13':8,'14':17,'15':3,'16':4,'17':1}
    p = {'stats':[{'seasonId':2027,'statSourceId':1,'statSplitTypeId':0,'averageStats':stats}]}
    result = workbench.decomposition(p, 2027, WEIGHTS)
    assert result['total'] == 43
    assert result['stocks'] == 12
    assert next(r['value'] for r in result['components'] if r['label']=='Shooting adjustment') == -1
    del stats['2']
    assert workbench.decomposition(p,2027,WEIGHTS) is None


def test_injury_exit_annotation_never_mutates_history():
    history = [{'tipoff':'2026-10-23T01:00:00+00:00','minutes':v,'event_id':str(i),'fga':1} for i,v in enumerate([30,32,5])]
    before=copy.deepcopy(history)
    flagged=workbench.role_games(history,{'injuryStatus':'OUT'},NOW.isoformat())
    assert [g['possible_injury_exit'] for g in flagged] == [False,False,True]
    assert not any(g['possible_injury_exit'] for g in workbench.role_games(history,{'injuryStatus':'ACTIVE'},NOW.isoformat()))
    assert history == before


def fixture(policy=None):
    payload=league()
    payload['teams'][0]['roster']['entries'].append(player(4683778,0,name='Jared McCain'))
    payload['settings']['scoringSettings']['scoringItems'] = [{'statId':i['stat_id'],'points':i['points']} for i in WEIGHTS]
    for t in payload['teams']:
        for e in t['roster']['entries']:
            e['playerPoolEntry']['player']['droppable']=True
    projected=trades.projection_payload(payload)
    lenses={e['playerId']:{'id':e['playerId'],'name':e['playerPoolEntry']['player']['fullName'],'team_id':t['id'],**trade_lenses.player_lens(e['playerPoolEntry']['player'],2027,[],WEIGHTS)} for t in payload['teams'] for e in t['roster']['entries']}
    lenses=market_heat.build_lenses(payload,lenses)
    free=player(99,4,10)['playerPoolEntry']['player']
    return workbench.snapshot(payload,projected,nba_schedule(),1,lenses,{},date(2026,10,24),date(2026,11,20),NOW.isoformat(),[{'onTeamId':0,'status':'FREEAGENT','player':free}],policy=policy)


def test_mccain_and_validation():
    saved=fixture()
    mccain=next(p for p in saved['players'] if p['id']==4683778)
    assert mccain['selectable']
    assert workbench.evaluate(saved,2,[4683778],[3])['teams']
    guarded = fixture({'protected_players':[{'id':4683778}]})
    assert not next(p for p in guarded['players'] if p['id']==4683778)['selectable']
    assert 4683778 not in guarded['teams'][0]['drops']
    with pytest.raises(ValueError): workbench.evaluate(guarded,2,[4683778],[3])
    for give,get in [([1,1],[3]),([3],[1]),([],[3])]:
        with pytest.raises(ValueError): workbench.evaluate(saved,2,give,get)
    assert not any(k.startswith('_') for k in workbench.public_snapshot(saved))


def test_uneven_trade_marginal_stream_and_forced_drop():
    saved=fixture()
    result=workbench.evaluate(saved,2,[1,2],[3])
    ours,theirs=result['teams']
    assert theirs['drops']==['Player 4']
    assert theirs['caps_before']['centers']==2
    assert theirs['caps_after']['centers']==0
    assert ours['freed_slots']==1
    assert ours['stream_player'] is None  # Full legal lineup: no acquisition for zero gain.
    assert ours['values']['public']['stream'] >= 0
    assert ours['values']['public']['gain']==pytest.approx(ours['values']['public']['after']-ours['values']['public']['before'])
    assert result['odds'] is None
    # Removing pool evidence must remove all hypothetical free-agent credit.
    saved['replacement']=None
    saved['_entries']=[e for e in saved['_entries'] if e['playerId']!=99]
    result=workbench.evaluate(saved,2,[1,2],[3])
    assert result['teams'][0]['values']['public']['stream']==0
    saved['teams'][1]['drops']=[]
    with pytest.raises(ValueError): workbench.evaluate(saved,2,[1,2],[3])


def test_equal_package_no_drop_or_stream_and_no_mutation():
    saved=fixture();before=copy.deepcopy(saved)
    result=workbench.evaluate(saved,2,[2],[4])
    assert all(t['drops']==[] and t['freed_slots']==0 for t in result['teams'])
    assert saved==before


def test_center_cap_is_reported_after_forced_drop():
    saved=fixture()
    saved['_settings']['rosterSettings']['positionLimits']={'5':1}
    saved['teams'][0]['positions']['5']=1
    # Our existing C is not in the simplified fixture but is in position counts,
    # representing an unavailable non-IR roster occupant as projection_payload does.
    result=workbench.evaluate(saved,2,[1],[3])
    assert result['teams'][0]['caps_after']['centers']==2
    assert not result['teams'][0]['caps_after']['legal']
    assert not result['acceptance_gate']


def test_report_only_returns_odds_for_exact_same_capture_and_package(tmp_path, monkeypatch):
    from courtside.storage import SQLiteStore
    from test_trades import ACCOUNT
    monkeypatch.setenv('COURTSIDE_DATA_DIR',str(tmp_path))
    with_store=SQLiteStore()
    try:
        with_store.save_account(ACCOUNT)
        saved=fixture()
        with_store.set_preference('workbench:fixture:2027',saved)
        odds={'our_before':20,'our_after':22,'partner_before':40,'partner_after':41}
        idea={'partner_team_id':2,'give':[{'id':2}],'get':[{'id':4}], 'public_odds':odds,'private_odds':odds}
        with_store.set_preference('trades:fixture:2027',{'generated_at':saved['captured_at'],'edge_trades':[idea]})
        result=workbench.report(with_store,{'partner':['2'],'give':['2'],'get':['4']})
        assert result['odds']['private']==odds
        assert workbench.report(with_store,{'partner':['2'],'give':['1'],'get':['4']})['odds'] is None
        assert 'error' in workbench.report(with_store,{'partner':['garbage']})
        assert '_entries' not in workbench.report(with_store,{})
    finally:
        with_store.close()


def test_out_forced_drop_discloses_zero_horizon_value_and_counts_caps():
    saved=fixture()
    saved['teams'][0]['drops'].append(88)
    saved['teams'][0]['positions']['5']=1
    saved['players'].append({'id':88,'name':'Injured fixture','injury':'OUT',
                            'public_ppg':40,'private_ppg':40,'perceived_ppg':40,'selectable':False})
    saved['_entries'].append(player(88,4,40,injury='OUT'))
    ours=workbench.evaluate(saved,2,[1],[3,4])['teams'][0]
    assert ours['drops']==['Injured fixture (OUT · valued 0 this horizon)']
    assert ours['caps_before']['centers']==1
    assert ours['caps_after']['centers']==2


def test_stream_only_credits_marginal_starts_with_available_slot():
    saved=fixture()
    saved['playoff_weight']=1  # Isolate marginal stream accounting from schedule preference.
    # Two center slots let the same observed replacement contribute legal starts.
    saved['_settings']['rosterSettings']['lineupSlotCounts']['4']=2
    ours=workbench.evaluate(saved,2,[1,2],[3])['teams'][0]
    assert ours['stream_player']['id']==99
    assert ours['values']['public']['stream']==17.5
    assert ours['values']['private']['stream']==17.5


def test_role_games_survives_a_player_who_has_only_logged_zero_minutes():
    history=[{'event_id':1,'tipoff':'2026-10-20T00:00:00+00:00','minutes':0,'fga':0}]
    assert workbench.role_games(history,{'injuryStatus':'ACTIVE'},NOW.isoformat())[0]['possible_injury_exit'] is False


def test_workbench_configured_protection_does_not_block_partner_players():
    saved = fixture({'protected_players':[{'id':3}, {'id':1}]})
    assert not next(p for p in saved['players'] if p['id']==1)['selectable']
    assert next(p for p in saved['players'] if p['id']==3)['selectable']
    assert 3 in saved['teams'][1]['drops']


def test_trade_whatif_cuts_a_healthy_player_first_and_shows_form(tmp_path, monkeypatch):
    from courtside import roster_versions, whatif
    from courtside.storage import SQLiteStore
    from test_trades import ACCOUNT
    monkeypatch.setenv('COURTSIDE_DATA_DIR',str(tmp_path))
    monkeypatch.setattr(roster_versions,'changed',lambda *a: False)
    saved=fixture()
    monkeypatch.setattr(whatif, '_trade_our_prices', lambda *a: {1: 10, 3: 40, 4: 20})
    saved['teams'][0]['drops'].append(88)
    saved['players'].append({'id':88,'name':'Injured fixture','team_id':1,'injury':'OUT',
                            'public_ppg':40,'private_ppg':40,'perceived_ppg':40,'selectable':False})
    saved['_entries'].append(player(88,4,40,injury='OUT'))
    store=SQLiteStore()
    try:
        store.save_account(ACCOUNT)
        store.set_preference('workbench:fixture:2027',saved)
        box={'players':{3:{'recent':{'fpts':12.0,'minutes':30.0,'games':5},
                           'tags':{}}}}
        result=whatif.trade(store,partner='2',give=['1'],get=['3','4'],box=box)
        # The OUT player is valued 0 all horizon, so cutting him looks free: a healthy cut leads.
        assert not any('Injured' in d for d in sum(result['drops'].values(),[]))
        assert result['out_cut']['drops']==['Injured fixture (OUT · valued 0 this horizon)']
        assert result['out_cut']['ours']>=result['projected']['ours']
        got=result['players']['get'][0]
        assert got['form']['fpts']==12.0 and 'potential' not in got and 'rebound' not in result
        text = whatif.trade_text(result)
        assert 'above our price' in text and 'disagreement:' in text and 'partner before form' in text
        monkeypatch.setattr(whatif, '_trade_our_prices', lambda *a: {1: 50, 3: 10, 4: 10})
        low = whatif.trade(store, partner='2', give=['1'], get=['3', '4'])
        assert 'below our price' in whatif.trade_text(low)
        monkeypatch.setattr(whatif, '_trade_our_prices', lambda *a: {})
        unknown = whatif.trade(store, partner='2', give=['1'], get=['3', '4'])
        assert 'unknown (autopilot value unavailable)' in whatif.trade_text(unknown)
        chosen=whatif.trade(store,partner='2',give=['1'],get=['3','4'],drop=['Injured'])
        assert 'out_cut' not in chosen and 'Injured' in sum(chosen['drops'].values(),[])[0]
        assert 'rebound' not in whatif.trade_text(result) and 'valued 0 all horizon' in whatif.trade_text(result)
    finally:
        store.close()


def test_trade_whatif_formats_saved_partner_odds_as_percentages(tmp_path, monkeypatch):
    from courtside import roster_versions, whatif
    from courtside.storage import SQLiteStore
    from test_trades import ACCOUNT

    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(roster_versions, 'changed', lambda *a: False)
    saved = fixture()
    row = {'partner_team_id': 2, 'give': [{'id': 2}], 'get': [{'id': 4}],
           'private_odds': {'our_before': 39.4, 'our_after': 53.65, 'partner_before': 1.2, 'partner_after': .5},
           'edge_confirmed': True, 'verdict': 'send'}
    board = {'generated_at': saved['captured_at'], 'edge_trades': [row]}
    store = SQLiteStore()
    try:
        store.save_account(ACCOUNT)
        store.set_preference('workbench:fixture:2027', saved)
        store.set_preference('trades:fixture:2027', board)
        result = whatif.trade(store, partner='2', give=['2'], get=['4'])
    finally:
        store.close()
    rendered = whatif.trade_text(result)
    assert '1.20% → 0.50% (-0.70 pp, private, saved board)' in rendered
    assert 'partner loses 0.70 pp in private playoff odds, unlikely' in rendered.splitlines()[1]
    assert 'verdict' not in result
    displayed = trades.with_package_context(board)['edge_trades'][0]
    assert displayed['partner_playoff_loss'] == {'basis': 'private', 'pp': .7}
    assert not displayed['edge_confirmed'] and 'verdict' not in displayed


def test_market_free_agent_uses_recent_form_while_the_stream_keeps_espn():
    payload = league()
    payload['settings']['scoringSettings']['scoringItems'] = [{'statId': i['stat_id'], 'points': i['points']} for i in WEIGHTS]
    projected = trades.projection_payload(payload)
    lenses = market_heat.build_lenses(payload, {e['playerId']: {'id': e['playerId'], 'name': 'x', 'team_id': t['id'],
        **trade_lenses.player_lens(e['playerPoolEntry']['player'], 2027, [], WEIGHTS)}
        for t in payload['teams'] for e in t['roster']['entries']})
    # A benched veteran on a stale 32 ESPN projection, scoring 18 lately; a 27 projection scoring 30.
    pool = [{'onTeamId': 0, 'status': 'FREEAGENT', 'player': player(98, 4, 32, name='Stale')['playerPoolEntry']['player']},
            {'onTeamId': 0, 'status': 'FREEAGENT', 'player': player(99, 4, 27, name='Rising')['playerPoolEntry']['player']}]
    saved = workbench.snapshot(payload, projected, nba_schedule(), 1, lenses, {}, date(2026, 10, 24), date(2026, 11, 20),
                               NOW.isoformat(), pool, form={98: {'games': 5, 'fpts': 18}, 99: {'games': 5, 'fpts': 30}})
    assert saved['replacement']['name'] == 'Stale'
    assert saved['market_free_agent'] | {'espn_ppg': None} == {
        'id': 99, 'name': 'Rising', 'espn_ppg': None, 'form_ppg': 30, 'form_games': 5, 'market_ppg': 28.5}
