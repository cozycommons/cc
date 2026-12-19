"""Credential-free Cozy Coach thin client for local demo discovery, parsing, and upload.

This CLI deliberately holds NO credentials, API keys, cookies, or bearer tokens.
Uploads use only an ephemeral single-use presigned PUT URL supplied per invocation
by a signed-in user's agent (via Cozy Commons MCP) or browser.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import gzip
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

CLIENT_DIR = Path(__file__).resolve().parent
if str(CLIENT_DIR) not in sys.path:
    sys.path.insert(0, str(CLIENT_DIR))

import replay_ingest  # noqa: E402

MAX_REPLAY_BYTES = 25 * 1024 * 1024
DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")
MATCH_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
LOCAL_HTTP_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def default_demos_dir() -> Path:
    if env := os.environ.get("COACH_DEMOS_DIR"):
        return Path(env)
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        return Path(local_app) / "VALORANT" / "Saved" / "Demos"
    return Path.home() / ".local" / "share" / "cozy-coach" / "demos"


PARSER_NAMES = ("CliReader.dll", "CliReader.exe", "CliReader")
PARSER_HOMES = ("cozy-coach", "kayo-lab")


def _parser_in(path: Path) -> Path | None:
    if path.is_file():
        return path
    if path.is_dir():
        for name in PARSER_NAMES:
            if (path / name).is_file():
                return path / name
    return None


def discover_vrf_parser(explicit: Path | None = None) -> Path | None:
    candidates: list[Path] = []
    if explicit is not None:
        candidates.append(explicit)
    if env := os.environ.get("COACH_VRF_CLI"):
        candidates.append(Path(env))
    if local_app := os.environ.get("LOCALAPPDATA"):
        candidates.extend(Path(local_app) / home / "vrf-cli" for home in PARSER_HOMES)
    candidates.append(Path.home() / ".local" / "share" / "cozy-coach" / "vrf-cli")
    if found := shutil.which("CliReader"):
        candidates.append(Path(found))
    for cand in candidates:
        if (hit := _parser_in(cand)) is not None:
            return hit
    return None


def discover_dotnet(parser: Path) -> str | None:
    if env := os.environ.get("COACH_DOTNET"):
        return env
    for name in ("dotnet.exe", "dotnet"):
        bundled = parser.parent.parent / "dotnet" / name
        if bundled.is_file():
            return str(bundled)
    return shutil.which("dotnet")


def parser_command(parser: Path) -> list[str]:
    if parser.suffix.lower() != ".dll":
        return [str(parser)]
    dotnet = discover_dotnet(parser)
    if dotnet is None:
        raise FileNotFoundError(f"{parser.name} needs the .NET runtime. Set COACH_DOTNET or put dotnet on PATH.")
    return [dotnet, str(parser)]


def load_match_json(path: Path) -> dict:
    if path.name.lower().endswith(".gz"):
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            doc = json.load(fh)
    else:
        doc = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(doc, dict) and isinstance(doc.get("data"), dict) and "metadata" in doc["data"]:
        doc = doc["data"]
    if not isinstance(doc, dict):
        raise ValueError("Match JSON root must be an object")
    return doc


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def list_local_demos(
    demos_dir: Path,
    *,
    exclude_match_ids: set[str] | None = None,
    limit: int = 25,
) -> list[dict]:
    """Scan local .vrf demos (newest first), optionally filtering already-uploaded IDs."""
    if not demos_dir.is_dir():
        return []
    excluded = exclude_match_ids or set()
    found: list[dict] = []
    for path in demos_dir.glob("*.vrf"):
        match_id = path.stem.strip()
        if not MATCH_ID_RE.fullmatch(match_id) or match_id in excluded:
            continue
        try:
            st = path.stat()
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        found.append({
            "game_id": "valorant",
            "match_id": match_id,
            "path": str(path),
            "size_bytes": st.st_size,
            "modified_at": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
        })
    found.sort(key=lambda item: item["modified_at"], reverse=True)
    return found[: max(1, limit)]


def _atomic_replace(tmp: Path, target: Path, *, attempts: int = 8, delay: float = 0.05) -> None:
    for attempt in range(attempts):
        try:
            tmp.replace(target)
            return
        except PermissionError:
            if attempt + 1 == attempts:
                raise
            time.sleep(delay * (attempt + 1))


def parse_demo_to_gz(
    demo_path: Path,
    *,
    out_path: Path | None = None,
    parser_path: Path | None = None,
    match_id: str | None = None,
    match_json: Path | None = None,
    runner=subprocess.run,
) -> dict:
    """Convert a local .vrf (or pre-parsed .json/.json.gz) into a verified compact .json.gz."""
    if not demo_path.is_file():
        raise FileNotFoundError(f"Demo file not found: {demo_path}")
    if match_json is not None and not match_json.is_file():
        raise FileNotFoundError(f"Match JSON not found: {match_json}")

    resolved_match_id = (match_id or demo_path.name.split(".", 1)[0]).strip()
    if not MATCH_ID_RE.fullmatch(resolved_match_id):
        raise ValueError(f"Invalid match_id derived from {demo_path.name!r}")

    target = out_path or (Path(tempfile.gettempdir()) / "cozy-coach-parsed" / f"{resolved_match_id}.json.gz")
    target.parent.mkdir(parents=True, exist_ok=True)

    lower_name = demo_path.name.lower()
    if lower_name.endswith(".json.gz"):
        with gzip.open(demo_path, "rb") as fh:
            doc = json.loads(fh.read().decode("utf-8"))
        if not isinstance(doc, dict):
            raise ValueError("Replay JSON root must be an object")
        if demo_path.resolve() == target.resolve():
            size = target.stat().st_size
            if size <= 0 or size > MAX_REPLAY_BYTES:
                raise ValueError(f"Parsed replay size {size} bytes is outside 1..{MAX_REPLAY_BYTES}")
        else:
            fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=target.parent)
            os.close(fd)
            tmp = Path(tmp_name)
            try:
                shutil.copyfile(demo_path, tmp)
                size = tmp.stat().st_size
                if size <= 0 or size > MAX_REPLAY_BYTES:
                    raise ValueError(f"Parsed replay size {size} bytes is outside 1..{MAX_REPLAY_BYTES}")
                _atomic_replace(tmp, target)
            finally:
                tmp.unlink(missing_ok=True)
    elif lower_name.endswith(".json"):
        doc = json.loads(demo_path.read_text(encoding="utf-8"))
        if not isinstance(doc, dict):
            raise ValueError("Replay JSON root must be an object")
        compact = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=target.parent)
        tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as raw_fh:
                with gzip.GzipFile(filename="", mode="wb", fileobj=raw_fh, mtime=0, compresslevel=6) as gz:
                    gz.write(compact)
            size = tmp.stat().st_size
            if size <= 0 or size > MAX_REPLAY_BYTES:
                raise ValueError(f"Parsed replay size {size} bytes is outside 1..{MAX_REPLAY_BYTES}")
            _atomic_replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
    elif lower_name.endswith(".vrf"):
        if match_json is None:
            raise replay_ingest.ReplayPrerequisiteError(
                "Parsing a .vrf needs the match's JSON (HenrikDev v4 match shape) to identify players and align "
                "rounds. Pass --match-json PATH."
            )
        cli = discover_vrf_parser(parser_path)
        if cli is None:
            raise FileNotFoundError(
                "ValorantReplayParser CliReader not found. Run setup_vrf.ps1, pass --parser PATH or set COACH_VRF_CLI."
            )
        doc = replay_ingest.compact_replay(
            demo_path,
            load_match_json(match_json),
            parser_command(cli),
            match_id=resolved_match_id,
            runner=runner,
        )
        fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=target.parent)
        os.close(fd)
        tmp = Path(tmp_name)
        try:
            replay_ingest.write_compact(doc, tmp)
            size = tmp.stat().st_size
            if size <= 0 or size > MAX_REPLAY_BYTES:
                raise ValueError(f"Parsed replay size {size} bytes is outside 1..{MAX_REPLAY_BYTES}")
            _atomic_replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
    else:
        raise ValueError(f"Unsupported demo file extension: {demo_path.name!r}")

    digest = sha256_file(target)
    result = {
        "game_id": "valorant",
        "match_id": resolved_match_id,
        "output_path": str(target),
        "sha256": digest,
        "bytes": size,
    }
    if lower_name.endswith(".vrf"):
        result["summary"] = replay_ingest.summary(doc)
    return result


def _validate_upload_url(url: str) -> str:
    parsed = urlsplit((url or "").strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and host:
        return parsed.geturl()
    if parsed.scheme == "http" and host in LOCAL_HTTP_HOSTS:
        return parsed.geturl()
    raise ValueError("put_url must use https:// (or http://localhost for local testing)")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl) -> None:
        return None


def urlopen(req: Request, timeout: float = 120.0):
    return build_opener(NoRedirect()).open(req, timeout=timeout)


class UploadError(RuntimeError):
    def __init__(self, status: int):
        super().__init__(f"Presigned upload failed with HTTP {status}")
        self.status = status


def upload_to_presigned_url(
    file_path: Path | bytes | None,
    put_url: str,
    *,
    expected_sha256: str | None = None,
    timeout: float = 120.0,
    raw_bytes: bytes | None = None,
) -> dict:
    """PUT a compact .json.gz replay directly to a single-use presigned URL with zero auth headers."""
    safe_url = _validate_upload_url(put_url)
    if raw_bytes is not None:
        raw = raw_bytes
    elif isinstance(file_path, (bytes, bytearray)):
        raw = bytes(file_path)
    else:
        if file_path is None or not file_path.is_file():
            raise FileNotFoundError(f"Replay file not found: {file_path}")
        raw = file_path.read_bytes()
    if not raw or len(raw) > MAX_REPLAY_BYTES:
        raise ValueError(f"Replay size {len(raw)} bytes is outside 1..{MAX_REPLAY_BYTES}")

    actual_sha = hashlib.sha256(raw).hexdigest()
    if expected_sha256 is not None:
        wanted = expected_sha256.strip().lower()
        if not DIGEST_RE.fullmatch(wanted):
            raise ValueError("expected_sha256 must be a 64-character lowercase hex digest")
        if actual_sha != wanted:
            raise ValueError(f"File sha256 {actual_sha} does not match expected {wanted}")

    # Intentionally sends ZERO Authorization / Cookie headers — presigned URL is the sole capability.
    req = Request(
        safe_url,
        data=raw,
        method="PUT",
        headers={
            "Content-Type": "application/gzip",
            "Content-Length": str(len(raw)),
        },
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            status = int(resp.status)
    except HTTPError as err:
        err.close()
        raise UploadError(err.code) from None
    except (URLError, TimeoutError, HTTPException, ConnectionError):
        raise RuntimeError("Presigned upload network error") from None

    if not 200 <= status < 300:
        raise UploadError(status)

    return {
        "ok": True,
        "status": status,
        "sha256": actual_sha,
        "bytes": len(raw),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List local .vrf demos")
    p_list.add_argument("--demos-dir", type=Path, default=None)
    p_list.add_argument("--exclude-match-ids", default="", help="Comma-separated match IDs already uploaded")
    p_list.add_argument("--limit", type=int, default=25)

    p_parse = sub.add_parser("parse", help="Parse a local .vrf (or .json) demo into a compact .json.gz")
    p_parse.add_argument("--demo", type=Path, required=True)
    p_parse.add_argument("--out", type=Path, default=None)
    p_parse.add_argument("--parser", type=Path, default=None)
    p_parse.add_argument("--match-id", default=None)
    p_parse.add_argument("--match-json", type=Path, default=None, help="Local match JSON (.json or .json.gz), required for .vrf")

    p_upload = sub.add_parser("upload", help="Upload a parsed .json.gz to a single-use presigned PUT URL")
    p_upload.add_argument("--file", type=Path, required=True)
    p_upload.add_argument("--put-url", required=True)
    p_upload.add_argument("--expected-sha256", default=None)

    p_inspect = sub.add_parser("inspect", help="Print sha256 and byte size of a parsed replay file")
    p_inspect.add_argument("--file", type=Path, required=True)

    args = parser.parse_args(argv)
    if args.command == "list":
        excluded = {item.strip() for item in args.exclude_match_ids.split(",") if item.strip()}
        result = {"demos": list_local_demos(args.demos_dir or default_demos_dir(), exclude_match_ids=excluded, limit=args.limit)}
    elif args.command == "parse":
        result = parse_demo_to_gz(args.demo, out_path=args.out, parser_path=args.parser, match_id=args.match_id,
                                  match_json=args.match_json)
    elif args.command == "upload":
        result = upload_to_presigned_url(args.file, args.put_url, expected_sha256=args.expected_sha256)
    elif args.command == "inspect":
        if not args.file.is_file():
            raise SystemExit(f"File not found: {args.file}")
        result = {"file": str(args.file), "sha256": sha256_file(args.file), "bytes": args.file.stat().st_size}
    else:
        raise SystemExit(2)

    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
