"""Read-only feed filters keep pagination and the caller's cache policy; synthetic data only."""
import json

import pytest

from espn.espn_client import EspnClient, EspnError


def _client(monkeypatch, reply):
    client = EspnClient("synthetic", "{SYNTHETIC}", 1, 2027)
    calls = []

    def get(url, headers=None, what="", max_age=0):
        calls.append((url, json.loads(headers["X-Fantasy-Filter"]), max_age))
        return reply(url)

    monkeypatch.setattr(client, "_get", get)
    return client, calls


def test_feeds_send_pagination_ids_and_cache_policy(monkeypatch):
    def reply(url):
        if "communication" in url:
            return {"topics": [{"id": 1}]}
        if "mTransactions2" in url:
            return {"transactions": [{"id": "w1"}, "junk"]}
        return {"players": [{"id": 2}]}

    client, calls = _client(monkeypatch, reply)
    assert client.get_activity(offset=10, limit=20, max_age=30) == [{"id": 1}]
    assert client.get_available_players(limit=40, offset=30, ids=[2, 3]) == [{"id": 2}]
    assert client.get_waiver_transactions(21) == [{"id": "w1"}]
    (_, activity, age), (_, pool, pool_age), (url, waivers, _) = calls
    assert (activity["topics"]["offset"], activity["topics"]["limit"], age) == (10, 20, 30)
    assert (pool["players"]["offset"], pool["players"]["limit"]) == (30, 40)
    assert pool["players"]["filterIds"]["value"] == [2, 3] and pool_age == 0
    assert "scoringPeriodId=21" in url
    assert waivers["transactions"]["filterType"]["value"] == ["WAIVER", "WAIVER_ERROR"]


def test_unexpected_shapes_fail_closed(monkeypatch):
    client, _ = _client(monkeypatch, lambda url: [])
    with pytest.raises(EspnError, match="missing topics"):
        client.get_activity()
    with pytest.raises(EspnError, match="missing players"):
        client.get_available_players()
    with pytest.raises(EspnError, match="expected object"):
        client.get_waiver_transactions(1)
