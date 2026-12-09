"""Agent publishing goes through the same validation and activation as the admin upload."""
import hashlib
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastmcp.exceptions import ToolError

from arcade import agent_tools
from arcade.package_store import BUCKET, PackageStore
from tests.test_arcade_package import package_bytes


class Query:
    def __init__(self, client, name):
        self.client, self.name, self.filters, self.count = client, name, [], None

    def select(self, *_):
        return self

    def eq(self, column, value):
        self.filters.append((column, value))
        return self

    def order(self, column, desc=False):
        self.sort = (column, desc)
        return self

    def limit(self, count):
        self.count = count
        return self

    def upsert(self, row, on_conflict=None, ignore_duplicates=False):
        rows = self.client.tables.setdefault(self.name, [])
        key = "digest" if self.name == "arcade_package_versions" else "singleton"
        found = [existing for existing in rows if existing[key] == row[key]]
        if found and not ignore_duplicates:
            found[0].update(row)
        elif not found:
            rows.append(dict(row))
        self.client.writes += 1
        self.filters = None
        return self

    def execute(self):
        if self.filters is None:
            return SimpleNamespace(data=[])
        rows = [row for row in self.client.tables.get(self.name, [])
                if all(row.get(column) == value for column, value in self.filters)]
        return SimpleNamespace(data=rows[:self.count] if self.count else rows)


class Bucket:
    def __init__(self, objects):
        self.objects = objects

    def upload(self, key, content, file_options):
        self.objects[key] = content

    def download(self, key):
        if key not in self.objects:
            raise KeyError(key)
        return self.objects[key]

    def remove(self, keys):
        for key in keys:
            self.objects.pop(key, None)

    def list(self, prefix):
        return [{"name": key.rsplit("/", 1)[1], "created_at": "2026-01-01T00:00:00Z"}
                for key in self.objects if key.startswith(prefix + "/")]

    def create_signed_upload_url(self, path):
        return {"signed_url": f"https://storage.example.test/object/upload/sign/{BUCKET}/{path}?token=t"}


class Client:
    def __init__(self):
        self.tables, self.objects, self.writes = {}, {}, 0
        self.storage = SimpleNamespace(from_=lambda name: Bucket(self.objects))

    def table(self, name):
        return Query(self, name)


@pytest.fixture
def setup(monkeypatch):
    client = Client()
    store = PackageStore(client)
    roles = {}
    monkeypatch.setattr(agent_tools, "store_for", lambda _client: store)
    monkeypatch.setattr(agent_tools, "user_role", lambda _client, user_id: roles.get(user_id, "member"))
    admin = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    roles[admin.id] = "admin"
    return SimpleNamespace(client=client, store=store, admin=admin, roles=roles)


def upload(setup, user, content):
    ticket = agent_tools.begin_upload(setup.client, user)
    assert ticket["method"] == "PUT" and f"uploads/{user.id}/{ticket['upload_id']}" in ticket["upload_url"]
    setup.client.objects[f"uploads/{user.id}/{ticket['upload_id']}.tar.gz"] = content
    return ticket["upload_id"]


def test_dry_run_validates_without_storing_then_publish_activates(setup):
    content = package_bytes()
    digest = hashlib.sha256(content).hexdigest()
    upload_id = upload(setup, setup.admin, content)
    preview = agent_tools.publish(setup.client, setup.admin, upload_id, digest, True)
    assert preview["dry_run"] and preview["created"] and not preview["active"]
    assert setup.client.writes == 0 and f"{digest}.tar.gz" not in setup.client.objects
    published = agent_tools.publish(setup.client, setup.admin, upload_id, digest, False)
    assert published["version"] == digest and published["created"]
    assert setup.store.active_digest() == digest
    assert not any(key.startswith("uploads/") for key in setup.client.objects), "the staged upload is removed"
    # The same bytes again record no new version.
    again = agent_tools.publish(setup.client, setup.admin, upload(setup, setup.admin, content), digest, False)
    assert not again["created"] and len(setup.client.tables["arcade_package_versions"]) == 1


def test_rollback_activates_an_earlier_version(setup):
    first, second = package_bytes(movie=b"one"), package_bytes(movie=b"two")
    for content in (first, second):
        agent_tools.publish(setup.client, setup.admin, upload(setup, setup.admin, content),
                            hashlib.sha256(content).hexdigest(), False)
    old = hashlib.sha256(first).hexdigest()
    preview = agent_tools.activate(setup.client, setup.admin, old, True)
    assert preview["would_activate"] == old and setup.store.active_digest() != old
    agent_tools.activate(setup.client, setup.admin, old, False)
    assert setup.store.active_digest() == old
    with pytest.raises(ToolError, match="No published version"):
        agent_tools.activate(setup.client, setup.admin, "0" * 64, False)


def test_only_a_verified_admin_may_publish(setup):
    member = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    unverified = SimpleNamespace(id=setup.admin.id, email_confirmed_at=None)
    for user in (member, unverified):
        with pytest.raises(ToolError, match="Only a verified Commons admin"):
            agent_tools.begin_upload(setup.client, user)
        assert agent_tools.status(setup.client, user)["in_use"] is False
    assert agent_tools.status(setup.client, setup.admin)["in_use"] is True


def test_an_upload_is_its_publishers_alone_and_bad_archives_change_nothing(setup):
    content = package_bytes()
    digest = hashlib.sha256(content).hexdigest()
    upload_id = upload(setup, setup.admin, content)
    other = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    setup.roles[other.id] = "admin"
    with pytest.raises(ToolError, match="No uploaded archive"):
        agent_tools.publish(setup.client, other, upload_id, digest, False)
    with pytest.raises(ToolError, match="not " + "1" * 64):
        agent_tools.publish(setup.client, setup.admin, upload_id, "1" * 64, False)
    bad = package_bytes(bad_path=True)
    bad_id = upload(setup, setup.admin, bad)
    with pytest.raises(ToolError, match="Nothing was published"):
        agent_tools.publish(setup.client, setup.admin, bad_id, hashlib.sha256(bad).hexdigest(), False)
    assert setup.store.active_digest() is None and setup.client.writes == 0
    with pytest.raises(ToolError, match="No uploaded archive"):
        agent_tools.publish(setup.client, setup.admin, bad_id, hashlib.sha256(bad).hexdigest(), False)


def test_begin_upload_sweeps_the_publishers_expired_uploads(setup):
    stale = f"uploads/{setup.admin.id}/{'a' * 32}.tar.gz"
    setup.client.objects[stale] = b"old"
    agent_tools.begin_upload(setup.client, setup.admin)
    assert stale not in setup.client.objects
