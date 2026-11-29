

def test_our_drops_keeps_every_season_drop_and_the_readd_window_keeps_the_last(monkeypatch):
    from datetime import datetime, timezone
    from courtside import radar, sanity
    now = datetime(2026, 11, 18, 18, tzinfo=timezone.utc)
    ms = lambda d: datetime.fromisoformat(d + 'T20:00:00+00:00').timestamp() * 1000
    events = [{'date': ms(d), 'actions': [{'kind': 'DROP', 'team_id': team, 'player_id': 7}]}
              for d, team in (('2026-10-01', 3), ('2026-11-12', 3), ('2026-11-14', 5))]
    monkeypatch.setattr(radar, 'history', lambda store, account: events)
    monkeypatch.setattr(sanity, 'store_account', lambda db: ('a', 2027))

    class DB:
        def execute(self, *_):
            class R:
                def fetchone(self):
                    return (1,)
            return R()

    class Store:
        db = DB()

    assert sanity.our_drops(Store(), {'our_team': 3}, now) == {7: ['2026-10-01', '2026-11-12']}
    assert sanity._our_drops(Store(), {'our_team': 3}, now) == {7: '2026-11-12'}


def test_recent_drops_reads_our_drops_in_the_last_fourteen_days(monkeypatch):
    from datetime import datetime, timezone
    from courtside import autopilot, radar, sanity
    now = datetime(2026, 11, 21, 18, tzinfo=timezone.utc)
    ms = lambda d: datetime.fromisoformat(d + 'T20:00:00+00:00').timestamp() * 1000
    events = [{'date': ms(d), 'actions': [{'kind': 'DROP', 'team_id': team, 'player_id': pid}]}
              for d, team, pid in (('2026-11-01', 3, 5), ('2026-11-12', 3, 7), ('2026-11-14', 5, 8))]
    monkeypatch.setattr(radar, 'history', lambda store, account: events)
    monkeypatch.setattr(sanity, 'store_account', lambda db: ('a', 2027))

    class DB:
        def execute(self, *_):
            class R:
                def fetchone(self):
                    return (1,)
            return R()

    class Store:
        db = DB()

        def get_preference(self, key, default=None):
            return {'our_team': 3} if key == 'radar:a:2027' else default

    assert autopilot.recent_drops(Store(), now) == {7}  # 11-01 is too old; 11-14 was another team's drop.


def test_drop_form_check_flags_hot_runs_and_rival_magnets_only():
    from courtside import sanity
    assert sanity.form_check(None) is None
    assert sanity.form_check({'last5': None, 'season': 20, 'n5': 0, 'form14': None}) is None
    level, text = sanity.form_check({'last5': 30.4, 'season': 23.6, 'n5': 5, 'form14': 26.0})
    assert level == sanity.CAUTION and 'hot' in text and 'rival' in text      # Tre Jones, 11-25.
    level, text = sanity.form_check({'last5': 22.6, 'season': 29.9, 'n5': 5, 'form14': 22.0})
    assert level == sanity.OK and 'hot' not in text and 'last 5 22.6 vs season 29.9' in text  # Cold Peterson.
    level, text = sanity.form_check({'last5': 26.0, 'season': 25.0, 'n5': 5, 'form14': 25.5})
    assert level == sanity.CAUTION and 'hot' not in text and 'rival' in text  # Steady but rival-grade.


def _team_games(rows, now):
    from datetime import timedelta
    games = []
    for i, (dnp, starter) in enumerate(rows):
        tip = now - timedelta(days=2 * (len(rows) - i))
        games.append({'tip': tip, 'dnp': dnp, 'starter': None if dnp else starter,
                      'observed': None if dnp else tip + timedelta(hours=8)})
    return games


def test_context_check_flags_a_lost_start_missed_games_and_a_fresh_return():
    from datetime import datetime, timezone
    from courtside import sanity
    now = datetime(2026, 11, 29, 6, tzinfo=timezone.utc)
    steady = _team_games([(False, True)] * 7, now)
    assert sanity.context_check(steady, now) == ('ok', 'form context: played 7 of last 7 team games')
    benched = _team_games([(False, True)] * 6 + [(False, False)], now)
    level, text = sanity.context_check(benched, now)
    assert level == 'caution' and 'bench last game after starting 5 of the 5 before' in text
    missing = _team_games([(False, True), (True, None), (False, True), (True, None)] + [(False, True)] * 3, now)
    assert sanity.context_check(missing, now)[0] == 'caution'
    back = _team_games([(False, True)] * 3 + [(True, None)] * 3 + [(False, True)], now)
    level, text = sanity.context_check(back, now)
    assert level == 'caution' and '1 game back from 3 straight absences' in text


def test_context_check_ignores_an_absence_row_whose_box_line_is_not_collected_yet():
    from datetime import datetime, timedelta, timezone
    from courtside import sanity
    now = datetime(2026, 11, 29, 6, tzinfo=timezone.utc)
    games = _team_games([(False, True)] * 7, now)
    games.append({'tip': now - timedelta(hours=10), 'dnp': True, 'starter': None, 'observed': None})
    assert sanity.context_check(games, now) == ('ok', 'form context: played 7 of last 7 team games')
    games[-1]['tip'] = now - timedelta(hours=40)
    assert sanity.context_check(games, now)[0] == 'ok'  # one real miss is not two
