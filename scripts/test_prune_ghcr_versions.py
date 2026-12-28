import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "prune_ghcr", Path(__file__).with_name("prune-ghcr-versions.py")
)
prune_ghcr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prune_ghcr)


def ver(vid, ts, tags, digest=None):
    return {
        "id": vid,
        "name": digest or f"sha256:{vid:064x}",
        "updated_at": ts,
        "metadata": {"container": {"tags": list(tags)}},
    }


class PruneGhcrTests(unittest.TestCase):
    def test_keeps_main_keep_digest_and_recent_tagged_and_prunes_untagged_and_old(self):
        versions = [
            ver(1, "2026-12-01T00:00:00Z", ["sha-old1"]),
            ver(2, "2026-12-02T00:00:00Z", []),
            ver(3, "2026-12-03T00:00:00Z", ["main"]),
            ver(4, "2026-12-04T00:00:00Z", ["sha-old2"]),
            ver(5, "2026-12-05T00:00:00Z", ["sha-keep1"]),
            ver(6, "2026-12-06T00:00:00Z", ["sha-keep2"]),
            ver(7, "2026-12-07T00:00:00Z", [], digest="sha256:pinned"),
        ]
        stale = prune_ghcr.select_for_deletion(versions, keep=2, keep_digest="sha256:pinned")
        self.assertEqual([v["id"] for v in stale], [1, 2, 4])

    def test_keeps_all_when_under_retention_limit(self):
        versions = [
            ver(1, "2026-12-01T00:00:00Z", ["sha-1"]),
            ver(2, "2026-12-02T00:00:00Z", ["main", "sha-2"]),
        ]
        self.assertEqual(prune_ghcr.select_for_deletion(versions, keep=10), [])


if __name__ == "__main__":
    unittest.main()
