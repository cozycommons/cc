import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ghcr_sync", Path(__file__).with_name("ghcr-sync.py"))
ghcr_sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ghcr_sync)

DIGEST_A = "sha256:" + "a" * 64
DIGEST_B = "sha256:" + "b" * 64


class GhcrSyncTests(unittest.TestCase):
    def test_latest_release_resolves_immutable_sha_tag_from_image_config(self):
        sha = "711f9a9b27b839034cf1393cd6d9173f3488caf8"

        def fake_ghcr(url, token=None, accept=None):
            if "ghcr.io/token" in url:
                return {}, {"token": "tok"}
            if url.endswith("/manifests/main"):
                return {"Docker-Content-Digest": DIGEST_A}, {"config": {"digest": "sha256:cfg"}}
            if url.endswith("/blobs/sha256:cfg"):
                return {}, {"config": {"Env": [f"IMAGE_SHA={sha}"]}}
            if url.endswith("/manifests/sha-711f9a9b27b8"):
                return {"Docker-Content-Digest": DIGEST_A}, {}
            raise AssertionError(f"unexpected {url}")

        with patch.object(ghcr_sync, "ghcr_json", fake_ghcr):
            self.assertEqual(ghcr_sync.latest_release("commons-web"), ("sha-711f9a9b27b8", DIGEST_A))

    def test_sync_skips_non_dockerimage_and_up_to_date_and_deploys_new_digest(self):
        with tempfile.TemporaryDirectory() as folder:
            state_dir = Path(folder)
            # Non-dockerimage app is skipped cleanly
            with patch.object(ghcr_sync, "coolify_app", return_value={"build_pack": "dockerfile"}):
                self.assertEqual(ghcr_sync.sync_app("frontend", state_dir, apply=True), 0)

            # New release triggers deploy and writes state
            deployed = []
            app = {"build_pack": "dockerimage", "docker_registry_image_tag": "sha-000000000000"}
            with (
                patch.object(ghcr_sync, "coolify_app", return_value=app),
                patch.object(ghcr_sync, "latest_release", return_value=("sha-711f9a9b27b8", DIGEST_B)),
                patch.object(ghcr_sync, "run_deploy", lambda a, t, d: deployed.append((a, t, d)) or 0),
            ):
                self.assertEqual(ghcr_sync.sync_app("frontend", state_dir, apply=True), 0)
            self.assertEqual(deployed, [("frontend", "sha-711f9a9b27b8", DIGEST_B)])
            self.assertEqual(json.loads((state_dir / "frontend.json").read_text())["digest"], DIGEST_B)

            # Same tag + digest is a no-op
            deployed.clear()
            app["docker_registry_image_tag"] = "sha-711f9a9b27b8"
            with (
                patch.object(ghcr_sync, "coolify_app", return_value=app),
                patch.object(ghcr_sync, "latest_release", return_value=("sha-711f9a9b27b8", DIGEST_B)),
                patch.object(ghcr_sync, "run_deploy", lambda a, t, d: deployed.append((a, t, d)) or 0),
            ):
                self.assertEqual(ghcr_sync.sync_app("frontend", state_dir, apply=True), 0)
            self.assertEqual(deployed, [])


if __name__ == "__main__":
    unittest.main()
