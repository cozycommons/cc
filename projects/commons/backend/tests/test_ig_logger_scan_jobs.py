"""Regression tests for platform /ig-logger scan-job poller authorization.

Verifies that:
- Service key (BELI_EATS_INGEST_KEY) can poll and complete 'all' and single-account jobs.
- Personal tokens (ccb_...) can only poll and complete their own single-account jobs.
- User A cannot poll User B's or 'all' pending jobs, cannot complete them (403),
  cannot mutate User B's sinks/watermarks, and never receives User B's digests.
"""

from __future__ import annotations

import os

import pytest

os.environ.setdefault("BELI_CREDENTIALS_KEY", "")

from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ig_logger import routes as ig_routes
from ig_logger import runner
from ig_logger.sinks.beli import accounts
from ig_logger.sinks.beli import sink as beli_sink


@pytest.fixture()
def fernet_key(monkeypatch):
    key = Fernet.generate_key().decode()
    monkeypatch.setenv("BELI_CREDENTIALS_KEY", key)
    return key


class FakeTable:
    def __init__(self, store, counter):
        self._store = store
        self._counter = counter
        self._rows = None
        self._eq = []
        self._order = None
        self._limit = None
        self._pending_update = None
        self._pending_insert = None

    def select(self, *a):
        self._rows = list(self._store)
        return self

    def eq(self, k, v):
        self._eq.append((k, v))
        base = self._rows if self._rows is not None else self._store
        self._rows = [r for r in base if r.get(k) == v]
        return self

    def in_(self, k, values):
        base = self._rows if self._rows is not None else self._store
        self._rows = [r for r in base if r.get(k) in values]
        return self

    def order(self, k, desc=False):
        self._order = (k, desc)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def update(self, values):
        self._pending_update = values
        return self

    def insert(self, values):
        self._pending_insert = values
        return self

    def execute(self):
        if self._pending_insert is not None:
            self._counter[0] += 1
            row = dict(self._pending_insert)
            row.setdefault("id", f"job-{self._counter[0]}")
            row.setdefault(
                "created_at", f"2026-09-27T18:00:{self._counter[0]:02d}Z"
            )
            self._store.append(row)
            rows = [row]
        else:
            rows = self._rows if self._rows is not None else list(self._store)
            if self._order:
                k, desc = self._order
                rows = sorted(rows, key=lambda r: r.get(k) or "", reverse=desc)
            if self._limit is not None:
                rows = rows[: self._limit]
            if self._pending_update is not None:
                for r in self._store:
                    if all(r.get(k) == v for k, v in self._eq):
                        r.update(self._pending_update)

        class R:
            data = rows

        return R()


class FakeSupabase:
    def __init__(self, accounts_rows, source_rows, jobs_rows=None):
        self._tables = {
            "beli_accounts": accounts_rows,
            "ig_sources": source_rows,
            "ig_scan_jobs": jobs_rows if jobs_rows is not None else [],
        }
        self._counter = [0]

    def table(self, name):
        assert name in self._tables, name
        return FakeTable(self._tables[name], self._counter)

    @property
    def jobs(self):
        return self._tables["ig_scan_jobs"]

    def watermark(self, account_id, handle="beli_eats"):
        for r in self._tables["ig_sources"]:
            if r["account_id"] == account_id and r["handle"] == handle:
                return r.get("last_seen_ts")
        return None


def _account_row(account_id, label, token, opted_in=True):
    return {
        "id": account_id,
        "label": label,
        "beli_id_enc": accounts.encrypt_secret(f"{label}@example.com"),
        "password_enc": accounts.encrypt_secret("s3cret"),
        "token_hash": accounts.hash_token(token),
        "watcher_opt_in": opted_in,
    }


def _source_row(account_id, handle="beli_eats", enabled=True, last_seen=""):
    return {
        "account_id": account_id,
        "handle": handle,
        "enabled": enabled,
        "last_seen_ts": last_seen,
    }


def _app(sb, monkeypatch, service_key="svc-key-123"):
    if service_key is None:
        monkeypatch.delenv("BELI_EATS_INGEST_KEY", raising=False)
    else:
        monkeypatch.setenv("BELI_EATS_INGEST_KEY", service_key)
    app = FastAPI()
    app.state.supabase = sb
    app.include_router(ig_routes.router, prefix="/ig-logger")
    return TestClient(app)


@pytest.fixture()
def two_accounts(fernet_key):
    alice_token = "ccb_alice_token_1"
    bob_token = "ccb_bob_token_2"
    account_rows = [
        _account_row("a1", "alice", alice_token, True),
        _account_row("b2", "bob", bob_token, True),
    ]
    source_rows = [_source_row("a1"), _source_row("b2")]
    return FakeSupabase(account_rows, source_rows), alice_token, bob_token


def _posts():
    return [
        {
            "created_at": "2026-09-26T17:14:52+00:00",
            "post_caption": "hello",
        }
    ]


def _fake_process(monkeypatch):
    processed_accounts = []

    def fake_process(self, posts, account):
        processed_accounts.append(account["id"])
        return {
            "account": account["label"],
            "checked": len(posts),
            "bookmarked": [f"Place for {account['label']}"],
            "already": [],
            "skipped": [],
            "newest_ts": "2026-09-26T17:14:52+00:00",
        }

    monkeypatch.setattr(beli_sink.BeliSink, "process", fake_process)
    return processed_accounts


def test_ig_logger_pending_blocks_cross_account_and_all_jobs_for_personal_token(
    two_accounts, monkeypatch
):
    sb, alice_token, bob_token = two_accounts
    client = _app(sb, monkeypatch)

    # Queue an 'all' job and a Bob-scoped job.
    all_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": "Bearer svc-key-123"},
    ).json()["job_id"]
    bob_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": f"Bearer {bob_token}"},
    ).json()["job_id"]

    # Alice sees neither the 'all' job nor Bob's job.
    r = client.get(
        "/ig-logger/scans/pending",
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert r.status_code == 204

    # Bob sees only his own job, not the older 'all' job.
    r = client.get(
        "/ig-logger/scans/pending",
        headers={"Authorization": f"Bearer {bob_token}"},
    )
    assert r.status_code == 200
    assert r.json()["job_id"] == bob_job
    assert r.json()["scope"] == "b2"

    # Once Alice queues her own job, she sees only hers (not 'all' or Bob's).
    alice_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": f"Bearer {alice_token}"},
    ).json()["job_id"]
    r = client.get(
        "/ig-logger/scans/pending",
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert r.status_code == 200
    assert r.json()["job_id"] == alice_job
    assert r.json()["scope"] == "a1"

    # Service key poller sees the oldest pending job across all scopes ('all').
    r = client.get(
        "/ig-logger/scans/pending",
        headers={"Authorization": "Bearer svc-key-123"},
    )
    assert r.status_code == 200
    assert r.json()["job_id"] == all_job
    assert r.json()["scope"] == "all"


def test_ig_logger_complete_forbids_personal_token_on_other_user_or_all_jobs(
    two_accounts, monkeypatch
):
    sb, alice_token, bob_token = two_accounts
    processed = _fake_process(monkeypatch)
    client = _app(sb, monkeypatch)

    all_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": "Bearer svc-key-123"},
    ).json()["job_id"]
    bob_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": f"Bearer {bob_token}"},
    ).json()["job_id"]

    for target_job in (all_job, bob_job):
        r = client.post(
            f"/ig-logger/scans/{target_job}/complete",
            json={"posts": _posts()},
            headers={"Authorization": f"Bearer {alice_token}"},
        )
        assert r.status_code == 403

    # Neither job changed state, no sink ran, and Bob's watermark was untouched.
    assert [j["status"] for j in sb.jobs] == ["pending", "pending"]
    assert processed == []
    assert sb.watermark("b2") == ""


def test_ig_logger_complete_personal_token_never_leaks_other_users_digests(
    two_accounts, monkeypatch
):
    sb, alice_token, _ = two_accounts
    client = _app(sb, monkeypatch)
    alice_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": f"Bearer {alice_token}"},
    ).json()["job_id"]

    seen_scope = []

    def fake_run_ingest(_sb, _posts, _source, only_account_id=None):
        seen_scope.append(only_account_id)
        # Even if a buggy runner returned another account's digest, the route must filter it.
        return [
            {"account_id": "a1", "account": "alice", "checked": 1, "sinks": {}},
            {"account_id": "b2", "account": "bob", "checked": 1, "sinks": {}},
        ]

    monkeypatch.setattr(runner, "run_ingest", fake_run_ingest)
    r = client.post(
        f"/ig-logger/scans/{alice_job}/complete",
        json={"posts": _posts()},
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert r.status_code == 200
    assert seen_scope == ["a1"]
    assert [d["account_id"] for d in r.json()["digests"]] == ["a1"]


def test_ig_logger_service_key_and_own_account_flows_work_cleanly(
    two_accounts, monkeypatch
):
    sb, alice_token, _ = two_accounts
    processed = _fake_process(monkeypatch)
    client = _app(sb, monkeypatch)

    # 1. Service key enqueues, polls, and completes an 'all' job.
    all_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": "Bearer svc-key-123"},
    ).json()["job_id"]
    polled = client.get(
        "/ig-logger/scans/pending",
        headers={"Authorization": "Bearer svc-key-123"},
    )
    assert polled.status_code == 200
    assert polled.json()["job_id"] == all_job

    done = client.post(
        f"/ig-logger/scans/{all_job}/complete",
        json={"posts": _posts()},
        headers={"Authorization": "Bearer svc-key-123"},
    )
    assert done.status_code == 200
    assert sorted(d["account_id"] for d in done.json()["digests"]) == ["a1", "b2"]
    assert sorted(processed) == ["a1", "b2"]

    # 2. Alice enqueues, polls, and completes her own job without affecting Bob.
    processed.clear()
    alice_job = client.post(
        "/ig-logger/scans",
        json={"source_handle": "beli_eats"},
        headers={"Authorization": f"Bearer {alice_token}"},
    ).json()["job_id"]
    polled = client.get(
        "/ig-logger/scans/pending",
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert polled.status_code == 200
    assert polled.json()["job_id"] == alice_job

    done = client.post(
        f"/ig-logger/scans/{alice_job}/complete",
        json={"posts": [{"created_at": "2026-09-27T17:14:52+00:00", "post_caption": "new"}]},
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert done.status_code == 200
    assert [d["account_id"] for d in done.json()["digests"]] == ["a1"]
    assert processed == ["a1"]
    assert sb.watermark("a1") == "2026-09-27T17:14:52+00:00"
    assert sb.watermark("b2") == "2026-09-26T17:14:52+00:00"


def test_ig_logger_pending_and_complete_reject_unauthenticated(
    two_accounts, monkeypatch
):
    sb, _, _ = two_accounts
    client = _app(sb, monkeypatch, service_key=None)
    assert client.get("/ig-logger/scans/pending").status_code == 401
    assert (
        client.get(
            "/ig-logger/scans/pending",
            headers={"Authorization": "Bearer svc-key-123"},
        ).status_code
        == 401
    )
    assert (
        client.post(
            "/ig-logger/scans/job-1/complete",
            json={"posts": []},
        ).status_code
        == 401
    )
