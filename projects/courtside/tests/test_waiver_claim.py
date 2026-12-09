import json

import pytest

from courtside.storage import SQLiteStore
from espn import waiver_claim
from espn.roster_swap import SwapRefused, TransactionBusy, transaction_lock

SWID = "{ABC}"
ACCOUNT = {"id": "a", "swid": SWID}
POLICY = {"protected_players": [{"id": 7, "name": "Protected Guy"}], "guarded_holds": [{"id": 9}]}
CLAIM_ID = "11111111-2222-3333-4444-555555555555"


class FakeClient:
    def __init__(self, status="WAIVERS", record=True, budget=False, slots=4):
        self.roster = {1: ("Bench Guy", 0), 6: ("Pinned Guy", 0), 7: ("Protected Guy", 0), 9: ("Jared McCain", 0)}
        self.pool = {"id": 5, "status": status, "onTeamId": 0, "waiverProcessDate": 1794038400000,
                     "player": {"fullName": "Naji Marshall", "injuryStatus": "ACTIVE"}}
        self.pending, self.posts, self.record, self.budget, self.slots = [], [], record, budget, slots
        self.read_fresh = False

    def fresh_reads(self):
        from contextlib import contextmanager

        @contextmanager
        def fresh():
            self.read_fresh = True
            try:
                yield self
            finally:
                self.read_fresh = False
        return fresh()

    def get_league(self, views):
        assert self.read_fresh, "transaction reads must bypass the cache"
        entries = [{"playerId": pid, "lineupSlotId": slot, "playerPoolEntry": {"player": {"fullName": name}}}
                   for pid, (name, slot) in self.roster.items()]
        return {"scoringPeriodId": 18, "status": {"currentMatchupPeriod": 3, "latestScoringPeriod": 18},
                "settings": {"acquisitionSettings": {"matchupAcquisitionLimit": 7, "acquisitionType": "WAIVERS_TRADITIONAL",
                                                     "isUsingAcquisitionBudget": self.budget, "waiverProcessHour": 8},
                             "rosterSettings": {"lineupSlotCounts": {"0": self.slots, "13": 1}}},
                "pendingTransactions": list(self.pending),
                "teams": [{"id": 3, "waiverRank": 3, "owners": [SWID], "roster": {"entries": entries},
                           "transactionCounter": {"matchupAcquisitionTotals": {"3": 2}}}]}

    def get_available_players(self, limit, ids=None, offset=0):
        return [self.pool] if offset == 0 else []

    def transactions_url(self):
        return "https://writes.example/transactions/"

    def _post(self, url, body, what):
        self.posts.append(body)
        if body["executionType"] == "CANCEL":
            self.pending = [p for p in self.pending if p["id"] != body["relatedTransactionId"]]
        elif self.record:
            self.pending.append({"id": CLAIM_ID, "type": "WAIVER", "teamId": body["teamId"], "status": "PENDING",
                                 "bidAmount": 0, "items": body["items"]})
        return {"id": CLAIM_ID, "type": "WAIVER", "status": "PENDING"}


@pytest.fixture
def store():
    store = SQLiteStore(":memory:")
    store.set_preference("autopilot", {"pins": {"hold": [6], "droppable": []}})
    yield store
    store.close()


def claim(client, store, **kwargs):
    return waiver_claim.claim(client, ACCOUNT, POLICY, store, **{"add": "Naji Marshall", "drop": "Bench Guy", **kwargs})


def test_preview_shows_clear_time_priority_and_pending_without_posting(store):
    client = FakeClient()
    result = claim(client, store)
    assert result["status"] == "preview" and client.posts == []
    assert result["add"]["clears_at"] == "2026-11-07T16:00:00+00:00"
    assert result["our_priority"] == 3 and result["pending_claims"] == []
    assert result["drop"] == {"id": 1, "name": "Bench Guy"} and result["acquisitions"]["verified"]
    assert store.list_swaps("a") == []


def test_apply_posts_espn_app_claim_body_and_confirms_the_pending_claim(store):
    client = FakeClient()
    result = claim(client, store, apply=True)
    assert client.posts == [{"isLeagueManager": False, "teamId": 3, "type": "WAIVER", "memberId": SWID,
                             "scoringPeriodId": 18, "executionType": "EXECUTE", "bidAmount": None,
                             "items": [{"playerId": 5, "type": "ADD", "toTeamId": 3},
                                       {"playerId": 1, "type": "DROP", "fromTeamId": 3}]}]
    assert result["status"] == "pending" and result["claim"]["id"] == CLAIM_ID
    assert result["claim"]["add"] == {"id": 5, "name": "Naji Marshall"}
    events = store.list_swaps("a")
    assert [e["status"] for e in events] == ["submitting", "pending"]
    assert {e["kind"] for e in events} == {"waiver_claim"} and events[-1]["claim_id"] == CLAIM_ID


def test_claim_missing_from_reread_is_a_mismatch_that_autopilot_sees_as_unresolved(store):
    from courtside import autopilot
    result = claim(FakeClient(record=False), store, apply=True)
    assert result["status"] == "verify_mismatch"
    assert [a["status"] for a in autopilot.unresolved_swaps(store, "a")] == ["verify_mismatch"]


def test_failed_post_is_journaled_unknown_without_exception_text(store):
    client = FakeClient()
    def boom(*args, **kwargs):
        raise RuntimeError("cookie=secret")
    client._post = boom
    with pytest.raises(RuntimeError):
        claim(client, store, apply=True)
    events = store.list_swaps("a")
    assert [e["status"] for e in events] == ["submitting", "unknown"]
    assert "secret" not in json.dumps(events)


@pytest.mark.parametrize("kwargs, client, message", [
    ({"drop": "Jared McCain"}, FakeClient(), "owner hold"),
    ({"drop": "Pinned Guy"}, FakeClient(), "owner hold"),
    ({"drop": "Protected Guy", "allow_held_drop": True}, FakeClient(), "protected"),
    ({}, FakeClient(status="FREEAGENT"), "use courtside swap"),
    ({}, FakeClient(budget=True), "FAAB"),
    ({"drop": None}, FakeClient(), "no verified open roster spot"),
    ({"add": "naji"}, FakeClient(), "exactly one player"),
])
def test_refusals_never_post(store, kwargs, client, message):
    with pytest.raises(SwapRefused, match=message):
        claim(client, store, apply=True, **kwargs)
    assert client.posts == [] and store.list_swaps("a") == []


def test_held_drop_needs_the_owner_override_and_records_it(store):
    client = FakeClient()
    result = claim(client, store, drop="Jared McCain", allow_held_drop=True, apply=True)
    assert result["status"] == "pending" and result["held_drop_override"] is True
    assert store.list_swaps("a")[0]["held_drop_override"] is True


def test_open_spot_allows_an_add_only_claim(store):
    client = FakeClient(slots=5)
    assert claim(client, store, drop=None, apply=True)["status"] == "pending"
    assert client.posts[0]["items"] == [{"playerId": 5, "type": "ADD", "toTeamId": 3}]


def test_duplicate_pending_claim_is_refused(store):
    client = FakeClient()
    claim(client, store, apply=True)
    with pytest.raises(SwapRefused, match="already pending"):
        claim(client, store, apply=True)
    assert len(client.posts) == 1


def test_claim_shares_the_swap_transaction_lock(store):
    client = FakeClient()
    with transaction_lock(), pytest.raises(TransactionBusy):
        claim(client, store, apply=True)
    assert client.posts == []


def test_list_and_cancel_preview_then_apply(store):
    client = FakeClient()
    claim(client, store, apply=True)
    listed = waiver_claim.list_claims(client, ACCOUNT)["pending_claims"]
    assert [(c["id"], c["add"]["name"], c["drop"]["name"]) for c in listed] == [(CLAIM_ID, "Naji Marshall", "Bench Guy")]
    assert waiver_claim.cancel(client, ACCOUNT, store, CLAIM_ID)["status"] == "preview"
    assert len(client.posts) == 1
    result = waiver_claim.cancel(client, ACCOUNT, store, CLAIM_ID, apply=True)
    assert result["status"] == "cancelled"
    assert client.posts[-1] == {"isLeagueManager": False, "teamId": 3, "type": "WAIVER", "memberId": SWID,
                                "scoringPeriodId": 18, "executionType": "CANCEL", "relatedTransactionId": CLAIM_ID}
    with pytest.raises(SwapRefused, match="no pending claim"):
        waiver_claim.cancel(client, ACCOUNT, store, CLAIM_ID, apply=True)


def test_injured_add_needs_the_owner_override_and_records_it(store):
    client = FakeClient()
    client.pool["player"]["injuryStatus"] = "OUT"
    with pytest.raises(SwapRefused, match="--allow-injured"):
        claim(client, store, apply=True)
    assert client.posts == [] and store.list_swaps("a") == []
    result = claim(client, store, allow_injured=True, apply=True)
    assert result["status"] == "pending" and result["injured_add_override"] == "OUT"
    assert store.list_swaps("a")[0]["injured_add_override"] == "OUT"


def test_used_up_allowance_needs_the_next_matchup_override_and_records_it(store):
    client = FakeClient()
    client.used = 7
    original = client.get_league
    def league(views):
        payload = original(views)
        payload["teams"][0]["transactionCounter"]["matchupAcquisitionTotals"]["3"] = 7
        return payload
    client.get_league = league
    with pytest.raises(SwapRefused, match="--next-matchup"):
        claim(client, store, apply=True)
    assert client.posts == []
    result = claim(client, store, allow_next_matchup=True, apply=True)
    assert result["status"] == "pending" and result["next_matchup_override"] is True
    assert store.list_swaps("a")[0]["next_matchup_override"] is True
