import json
from datetime import date

import pytest

from courtside.cli import run_horizon
from courtside import cli
from courtside.storage import SQLiteStore


def test_credentials_and_history_survive_restart_without_plaintext(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path / "private"))
    account = {"id": "one", "label": "test", "league_id": 1, "season": 2027,
               "espn_s2": "never-plaintext-cookie", "swid": "{private-swid}"}
    store = SQLiteStore()
    store.save_account(account)
    run = store.append_run({"account_id": "one", "scoring_period_id": 2, "status": "dry_run"})
    store.save_snapshot("one", "draft", {"picks": [1, 2]})
    store.set_preference("policy", {"protected_players": [4683778]})
    store.close()
    raw = (tmp_path / "private/courtside.sqlite3").read_bytes()
    assert account["espn_s2"].encode() not in raw
    assert account["swid"].encode() not in raw
    reopened = SQLiteStore()
    assert reopened.get_account() == account
    assert reopened.list_runs("one")["runs"][0]["id"] == run["id"]
    assert reopened.get_preference("policy") == {"protected_players": [4683778]}
    assert reopened.status() == {"storage": "sqlite", "accounts": 1, "runs": 1, "snapshots": 1, "publish_token": False}
    assert (tmp_path / "private").stat().st_mode & 0o777 == 0o700
    assert (tmp_path / "private/credentials.key").stat().st_mode & 0o777 == 0o600
    assert (tmp_path / "private/courtside.sqlite3").stat().st_mode & 0o777 == 0o600
    reopened.close()


def test_read_only_status_does_not_reveal_credentials(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    store = SQLiteStore()
    store.save_account({"id": "one", "league_id": 1, "season": 2027, "espn_s2": "secret", "swid": "secret"})
    assert "secret" not in json.dumps(store.status())
    assert "cookies" not in json.dumps(store.status())
    store.close()


def test_horizon_defaults_to_dry_run_and_stops_on_auth_failure(monkeypatch):
    calls = []

    def fake_run(store, account, client, **kwargs):
        calls.append(kwargs)
        return {"id": "one", "status": "auth_error", "moves": [], "conflicts": [], "error": "expired"}

    monkeypatch.setattr("courtside.cli.run_lineup", fake_run)
    result = run_horizon(None, {}, start=date(2026, 10, 20), client=object(), scoreboard=object())
    assert len(result) == 1
    assert calls == [{"dry_run": True, "date": "2026-10-20", "scoreboard": calls[0]["scoreboard"], "now": None,
                     "values": calls[0]["values"]}]
    assert callable(calls[0]["values"])


def test_horizon_uses_calendar_dates_and_explicit_lineup_apply(monkeypatch):
    calls = []

    def fake_run(store, account, client, **kwargs):
        calls.append(kwargs)
        return {"id": "one", "status": "noop", "moves": [], "conflicts": [], "error": None}

    monkeypatch.setattr("courtside.cli.run_lineup", fake_run)
    result = run_horizon(None, {}, start=date(2026, 10, 20), apply=True, client=object(), scoreboard=object())
    assert len(result) == 8
    assert [call["date"] for call in calls] == [f"2026-10-{day}" for day in range(20, 28)]
    assert all(call["dry_run"] is False for call in calls)


@pytest.mark.parametrize('flags,future_days,apply', [
    ([], 7, False), (['--dry-run'], 7, False),
    (['--future-days', '2'], 2, False),
    (['--apply-lineup'], 0, True),
    (['--apply-lineup', '--future-days', '0'], 0, True),
    (['--apply-lineup', '--future-days', '2'], 2, True),
])
def test_lineup_cli_defaults_and_explicit_future_warning(monkeypatch, capsys, flags, future_days, apply):
    store = SQLiteStore(':memory:')
    store.get_account = lambda account: {'id': 'one'}
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    calls = []
    monkeypatch.setattr(cli, 'run_horizon', lambda *a, **kw: calls.append(kw) or [])
    monkeypatch.setattr('urllib.request.urlopen', lambda *a, **k: pytest.fail('CLI tests must stay offline'))
    monkeypatch.setattr('sys.argv', ['courtside', 'lineup', *flags])
    cli.main()
    assert calls == [{'start': None, 'future_days': future_days, 'apply': apply}]
    output = capsys.readouterr()
    assert json.loads(output.out) == []
    if apply and future_days:
        assert output.err == f"Warning: {future_days} future lineups will be submitted in addition to today's lineup.\n"
    else:
        assert output.err == ''


def test_multiple_accounts_require_selection(tmp_path):
    store = SQLiteStore(tmp_path / "test.db")
    # No keys are needed to test account-selection ambiguity.
    store.db.executemany("INSERT INTO accounts VALUES(?,?,?,?,?)",
                         [("one", "one", 1, 2027, b"x"), ("two", "two", 2, 2027, b"x")])
    with pytest.raises(ValueError, match="--account"):
        store.get_account()
    store.close()
