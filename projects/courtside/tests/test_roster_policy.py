"""Local preference changes preserve approval rules and never need ESPN."""
from copy import deepcopy

from courtside.roster_policy import POLICY, get_policy, protected_ids, unprotect
from courtside.storage import SQLiteStore


def test_default_mccain_is_eligible_but_exact_transaction_approval_is_required():
    assert 4683778 not in protected_ids(POLICY)
    assert POLICY["roster_transactions"] == "explicit_approval_required"


def test_unprotect_preserves_other_settings_is_idempotent_and_does_not_mutate_defaults():
    store = SQLiteStore(":memory:")
    saved = {"protected_players": [{"id":4683778,"name":"Jared McCain"},
                                   {"id":99,"name":"Keep me"}],
             "ir_holds": [{"id":88,"until":"2026-11-07"}],
             "roster_transactions":"explicit_approval_required", "custom":"preserve"}
    original = deepcopy(saved)
    store.set_preference("policy", saved)
    assert get_policy(store) == original  # Reading never removes a saved protection.
    assert store.get_preference("policy") == original
    result = unprotect(store, 4683778)
    assert result["before"] == [99,4683778] and result["after"] == [99]
    assert result["espn_write"] is False
    expected = {**original, "protected_players": original["protected_players"][1:]}
    assert get_policy(store) == store.get_preference("policy") == expected
    assert unprotect(store,4683778)["after"] == [99]
    assert saved == original and POLICY["protected_players"] == []
    # A later explicit protection still works; no name/id exception overrides it.
    store.set_preference("policy", original)
    assert 4683778 in protected_ids(get_policy(store))
    store.close()


def test_cli_unprotect_runs_without_an_espn_account_or_client(tmp_path, monkeypatch, capsys):
    import json
    import sys
    from courtside import cli
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    with_store = SQLiteStore()
    with_store.set_preference("policy", {**POLICY, "protected_players":[{"id":4683778}]})
    with_store.close()
    def forbidden(*args, **kwargs):
        raise AssertionError("Local policy command must not construct an ESPN client")
    monkeypatch.setattr(cli, "EspnClient", forbidden)
    monkeypatch.setattr(sys, "argv", ["courtside", "policy", "--unprotect", "4683778"])
    cli.main()
    result = json.loads(capsys.readouterr().out)
    assert result["before"] == [4683778] and result["after"] == []
    assert result["espn_write"] is False
