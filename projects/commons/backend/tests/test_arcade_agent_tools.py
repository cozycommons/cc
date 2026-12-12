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
        self.client, self.name, self.filters, self.count, self.sort = client, name, [], None, None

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
        if self.sort:
            col, desc = self.sort
            rows = sorted(rows, key=lambda r: r.get(col) or "", reverse=desc)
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

    def list(self, prefix="", options=None):
        seen = {}
        for key, value in self.objects.items():
            if not prefix:
                if "/" in key:
                    head = key.split("/", 1)[0]
                    seen.setdefault(head, {"name": head, "id": None, "metadata": None})
                else:
                    seen[key] = {"name": key, "id": key, "created_at": "2026-01-01T00:00:00Z",
                                 "metadata": {"size": len(value)}}
            elif key.startswith(prefix + "/"):
                rest = key[len(prefix) + 1:]
                if "/" in rest:
                    head = rest.split("/", 1)[0]
                    seen.setdefault(head, {"name": head, "id": None, "metadata": None})
                else:
                    seen[rest] = {"name": rest, "id": key, "created_at": "2026-01-01T00:00:00Z",
                                  "metadata": {"size": len(value)}}
        return list(seen.values())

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


def test_multipart_upload_and_chunked_storage_roundtrip(setup, monkeypatch):
    from arcade import package_store
    content = package_bytes(movie=b"chunked-payload-" * 80)
    digest = hashlib.sha256(content).hexdigest()
    # Force chunking on a small synthetic archive.
    monkeypatch.setattr(package_store, "SINGLE_OBJECT_LIMIT", 200)
    monkeypatch.setattr(package_store, "CHUNK_SIZE", 120)

    ticket = agent_tools.begin_upload(setup.client, setup.admin, parts=3)
    assert len(ticket["parts"]) == 3 and "upload_url" not in ticket
    step = (len(content) + 2) // 3
    for i in range(3):
        key = f"uploads/{setup.admin.id}/{ticket['upload_id']}.part{i:03d}.tar.gz"
        setup.client.objects[key] = content[i * step:(i + 1) * step]

    preview = agent_tools.publish(setup.client, setup.admin, ticket["upload_id"], digest, True, parts=3)
    assert preview["dry_run"] and preview["version"] == digest
    published = agent_tools.publish(setup.client, setup.admin, ticket["upload_id"], digest, False, parts=3)
    assert published["chunked"] is True and published["parts"] >= 2
    assert not any(k.startswith("uploads/") for k in setup.client.objects)
    assert any(k.startswith("parts/") for k in setup.client.objects)

    # A fresh PackageStore downloads the chunk manifest + parts and verifies integrity.
    cold = PackageStore(setup.client)
    bundle = cold.version(digest)
    assert bundle is not None and bundle.digest == digest
    assert bundle.file("main/movie.swf")[0].read_bytes() == b"chunked-payload-" * 80

    # Tampering with any stored part fails checksum verification.
    part_key = next(k for k in setup.client.objects if k.startswith("parts/"))
    setup.client.objects[part_key] = b"x" * len(setup.client.objects[part_key])
    tampered = PackageStore(setup.client)
    with pytest.raises(ValueError, match="part is damaged"):
        tampered.version(digest)


def test_prune_preserves_active_standalone_live_recipes_and_recent(setup, monkeypatch):
    import time
    from arcade import package_store, practice
    monkeypatch.setattr(package_store, "AUTO_PRUNE_KEEP", 20)  # test explicit prune cleanly
    monkeypatch.setattr(package_store, "SINGLE_OBJECT_LIMIT", 200)
    monkeypatch.setattr(package_store, "CHUNK_SIZE", 120)

    digests = []
    for idx in range(5):
        body = package_bytes(movie=f"ver-{idx}-".encode() * 40)
        d = hashlib.sha256(body).hexdigest()
        up = upload(setup, setup.admin, body)
        agent_tools.publish(setup.client, setup.admin, up, d, False)
        # Ensure strictly increasing published_at order for deterministic sort.
        for row in setup.client.tables["arcade_package_versions"]:
            if row["digest"] == d:
                row["published_at"] = f"2026-12-0{idx + 1}T00:00:00+00:00"
        digests.append((d, body))

    # Protect standalone practice blob and one live recipe digest (ver-0); expire ver-1 recipe.
    setup.client.objects[f"{practice.STANDALONE_VERSION}.tar.gz"] = b"standalone"
    setup.client.tables["arcade_recipes"] = [
        {"recipe_id": "a" * 16, "channel": "preview", "package_digest": digests[0][0],
         "expires_at": int(time.time()) + 3600},
        {"recipe_id": "b" * 16, "channel": "preview", "package_digest": digests[1][0],
         "expires_at": int(time.time()) - 60},
    ]
    stale_upload = f"uploads/other-user/{'f' * 32}.tar.gz"
    setup.client.objects[stale_upload] = b"stale"
    orphan_part = f"parts/{'9' * 64}.tar.gz"
    setup.client.objects[orphan_part] = b"orphan"

    # keep_recent=2 keeps ver-4 (active) + ver-3, plus standalone + live recipe ver-0.
    # ver-1 (expired recipe) and ver-2 should be pruned along with orphan_part and stale_upload.
    preview = agent_tools.prune(setup.client, setup.admin, keep_recent=2, dry_run=True)
    assert preview["dry_run"] is True
    assert set(preview["pruned_versions"]) == {digests[1][0], digests[2][0]}
    assert orphan_part.split("/", 1)[1][:-7] in preview["pruned_parts"]
    assert preview["pruned_uploads"] == 1
    assert f"{digests[1][0]}.tar.gz" in setup.client.objects  # dry_run touched nothing

    applied = agent_tools.prune(setup.client, setup.admin, keep_recent=2, dry_run=False)
    assert applied["dry_run"] is False
    assert f"{digests[1][0]}.tar.gz" not in setup.client.objects
    assert f"{digests[2][0]}.tar.gz" not in setup.client.objects
    assert f"{digests[0][0]}.tar.gz" in setup.client.objects  # live recipe protected
    assert f"{digests[3][0]}.tar.gz" in setup.client.objects  # keep_recent protected
    assert f"{digests[4][0]}.tar.gz" in setup.client.objects  # active protected
    assert f"{practice.STANDALONE_VERSION}.tar.gz" in setup.client.objects
    assert orphan_part not in setup.client.objects
    assert stale_upload not in setup.client.objects

    # Pruned version cannot be activated, while kept chunked versions still load cleanly.
    with pytest.raises(ToolError, match="No published version"):
        agent_tools.activate(setup.client, setup.admin, digests[1][0], False)
    cold = PackageStore(setup.client)
    assert cold.version(digests[0][0]) is not None
    assert cold.version(digests[4][0]) is not None

    # Re-publishing a previously pruned version restores its blob cleanly.
    re_up = upload(setup, setup.admin, digests[1][1])
    repub = agent_tools.publish(setup.client, setup.admin, re_up, digests[1][0], False)
    assert repub["version"] == digests[1][0] and f"{digests[1][0]}.tar.gz" in setup.client.objects
    assert PackageStore(setup.client).version(digests[1][0]) is not None
