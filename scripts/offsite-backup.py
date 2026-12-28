#!/usr/bin/env python3
"""Bundle Compute and Cozy Chat state into one encrypted archive for off-host storage.

Coolify's own database is never read or included (docs/ops-fleet.md, guardrail 4).

A bundle is a plain tar holding payload.tar.gz.enc and auth.json. The payload is standard
`openssl enc` output, so it can be restored without this script. auth.json holds an
HMAC-SHA256 of the ciphertext, because `openssl enc` cannot do authenticated AES-GCM.
"""

import argparse
from datetime import datetime, timezone
import hashlib
import hmac
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import io
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

DEFAULT_PASSPHRASE = Path("/etc/cozy-backups/passphrase")
DEFAULT_OUT_DIR = Path("/var/backups/cozy-offsite")
# Coolify names volume archives volume-<volume name>-<unix time>.tar.gz. Chat's volume
# kept its original board-data name.
CHAT_ARCHIVES = "volume-*board-data-*.tar.gz"
KEEP = 7
MIN_PASSPHRASE = 20
ITERATIONS = 600_000
CIPHER = ("enc", "-aes-256-cbc", "-pbkdf2", "-iter", str(ITERATIONS), "-md", "sha256")
FORMAT = "cozy-offsite-v1"
PAYLOAD, AUTH, MANIFEST = "payload.tar.gz.enc", "auth.json", "manifest.json"
BUNDLE_RE = re.compile(r"cozy-offsite-\d{8}T\d{6}Z\.tar")
CHUNK = 1 << 20


class Failure(Exception):
    pass


def load_verify_backups():
    here = Path(__file__).resolve().parent
    for name in ("verify-backups.py", "cozy-verify-backups"):
        if (here / name).is_file():
            loader = SourceFileLoader("verify_backups", str(here / name))
            module = module_from_spec(spec_from_loader(loader.name, loader))
            sys.dont_write_bytecode = True
            loader.exec_module(module)
            return module
    raise Failure("verify-backups.py must be installed next to this script")


def read_passphrase(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as err:
        raise Failure(f"cannot open the passphrase file: {err.strerror}") from None
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_uid != os.geteuid()):
            raise Failure("the passphrase file must be a mode-0600 regular file owned by the user running this")
        text = handle.read(1024)
    if text.endswith(b"\n"):
        text = text[:-1]
    # openssl reads one line of at most 1023 bytes, so anything else would not match a manual restore.
    if not MIN_PASSPHRASE <= len(text) < 1000 or any(byte < 33 or byte > 126 for byte in text):
        raise Failure(f"the passphrase must be one line of {MIN_PASSPHRASE} to 999 printable characters without spaces")
    return text


def refuse_coolify_database(path):
    path = Path(path).resolve()
    if path.suffix == ".dmp" or any(
        part.startswith(("coolify-db", "pg-dump")) or "coolify-db" in part for part in path.parts
    ):
        raise Failure("refusing a path that belongs to Coolify's database")


def latest_chat_archive(volume_dir, pattern, max_age_hours, now=None):
    refuse_coolify_database(volume_dir)
    archives = [path for path in Path(volume_dir).rglob(pattern) if path.is_file()]
    if not archives:
        raise Failure("no Cozy Chat volume archive found")
    newest = max(archives, key=lambda path: (path.stat().st_mtime, path.name))
    refuse_coolify_database(newest)
    age = ((time.time() if now is None else now) - newest.stat().st_mtime) / 3600
    if age > max_age_hours:
        raise Failure(f"the newest Cozy Chat archive is {age:.0f}h old, the limit is {max_age_hours:g}h")
    return newest


class HashingReader:
    def __init__(self, handle):
        self.handle = handle
        self.digest = hashlib.sha256()

    def read(self, size=-1):
        data = self.handle.read(size)
        self.digest.update(data)
        return data


def openssl(args, passphrase, **streams):
    """Start openssl with the passphrase on a private pipe, never in argv or the environment."""
    reader, writer = os.pipe()
    try:
        os.write(writer, passphrase + b"\n")
        os.close(writer)
        writer = None
        return subprocess.Popen(
            ["openssl", *CIPHER, *args, "-pass", f"fd:{reader}"],
            pass_fds=(reader,), stderr=subprocess.DEVNULL, **streams,
        )
    except FileNotFoundError:
        raise Failure("openssl is not installed") from None
    finally:
        os.close(reader)
        if writer is not None:
            os.close(writer)


def encrypt_files(files, target, passphrase, created):
    """Stream the files and their manifest through openssl. No plaintext archive reaches disk."""
    manifest = {"format": FORMAT, "created": created, "files": {}}
    process = openssl(["-salt", "-out", str(target)], passphrase, stdin=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdin, mode="w|gz") as tar:
            for name, path in files.items():
                with open(path, "rb") as handle:
                    info = tarfile.TarInfo(name)
                    status = os.fstat(handle.fileno())
                    info.size, info.mtime, info.mode = status.st_size, int(status.st_mtime), 0o600
                    reader = HashingReader(handle)
                    tar.addfile(info, reader)
                manifest["files"][name] = {"sha256": reader.digest.hexdigest(), "bytes": info.size}
            # The manifest goes last so it records exactly the bytes that were archived.
            body = json.dumps(manifest, indent=2, sort_keys=True).encode()
            info = tarfile.TarInfo(MANIFEST)
            info.size, info.mode = len(body), 0o600
            tar.addfile(info, io.BytesIO(body))
        process.stdin.close()
    except BaseException as err:
        process.kill()
        process.wait()
        if isinstance(err, OSError):
            raise Failure("encryption failed") from None
        raise
    if process.wait():
        raise Failure("encryption failed")
    return manifest


def authenticate(chunks, passphrase, salt):
    # A separate salt and prefix give the HMAC its own key, unrelated to the AES key.
    key = hashlib.pbkdf2_hmac("sha256", passphrase, FORMAT.encode() + b"-mac" + salt, ITERATIONS)
    tag = hmac.new(key, digestmod="sha256")
    for chunk in chunks:
        tag.update(chunk)
    return tag.hexdigest()


def read_chunks(handle):
    return iter(lambda: handle.read(CHUNK), b"")


def build_bundle(files, target, workdir, passphrase, created):
    encrypted = Path(workdir) / PAYLOAD
    manifest = encrypt_files(files, encrypted, passphrase, created)
    salt = os.urandom(16)
    with open(encrypted, "rb") as handle:
        tag = authenticate(read_chunks(handle), passphrase, salt)
    auth = json.dumps({"format": FORMAT, "salt": salt.hex(), "hmac_sha256": tag}).encode()
    with tarfile.open(target, "w") as tar:
        info = tarfile.TarInfo(AUTH)
        info.size, info.mode = len(auth), 0o600
        tar.addfile(info, io.BytesIO(auth))
        tar.add(encrypted, arcname=PAYLOAD, filter=private_member)
    encrypted.unlink()
    return manifest


def private_member(info):
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    info.mode = 0o600
    return info


def verify_bundle(path, passphrase):
    """Check the HMAC, then decrypt in memory and compare every file with the manifest."""
    try:
        with tarfile.open(path, "r:") as bundle:
            auth = json.loads(bundle.extractfile(AUTH).read(4096))
            if auth["format"] != FORMAT:
                raise Failure("unknown bundle format")
            salt, expected = bytes.fromhex(auth["salt"]), auth["hmac_sha256"]
            tag = authenticate(read_chunks(bundle.extractfile(PAYLOAD)), passphrase, salt)
            if not hmac.compare_digest(tag, expected):
                raise Failure("wrong passphrase, or the bundle was changed")
            with tempfile.TemporaryFile(dir=Path(path).parent) as encrypted:
                shutil.copyfileobj(bundle.extractfile(PAYLOAD), encrypted, CHUNK)
                encrypted.seek(0)
                return compare_with_manifest(encrypted, passphrase)
    except (tarfile.TarError, KeyError, TypeError, ValueError, AttributeError, EOFError, OSError) as err:
        raise Failure(f"the bundle is not readable ({type(err).__name__})") from None


def compare_with_manifest(encrypted, passphrase):
    process = openssl(["-d"], passphrase, stdin=encrypted, stdout=subprocess.PIPE)
    found, manifest = {}, None
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|gz") as tar:
            for member in tar:
                if not member.isfile() or manifest is not None or member.name in found:
                    raise Failure("the bundle holds an unexpected member")
                handle = tar.extractfile(member)
                if member.name == MANIFEST:
                    manifest = json.loads(handle.read())
                    continue
                digest = hashlib.sha256()
                for chunk in read_chunks(handle):
                    digest.update(chunk)
                found[member.name] = {"sha256": digest.hexdigest(), "bytes": member.size}
        while process.stdout.read(CHUNK):
            pass
    except BaseException:
        process.kill()
        raise
    finally:
        process.stdout.close()
        code = process.wait()
    if code:
        raise Failure("decryption failed")
    if not found or manifest is None or manifest.get("files") != found:
        raise Failure("the decrypted files do not match the manifest")
    return manifest


def prune(out_dir, keep):
    bundles = sorted((path for path in out_dir.iterdir() if BUNDLE_RE.fullmatch(path.name)), reverse=True)
    for old in bundles[keep:]:
        old.unlink()
    return len(bundles[keep:])


def upload(command, bundle):
    words = shlex.split(command)
    if not words:
        raise Failure("--fridge-cmd is empty")
    if not any("{bundle}" in word for word in words):
        words.append("{bundle}")
    words = [word.replace("{bundle}", str(bundle)) for word in words]
    try:
        # The command's output goes to stderr (2), so the report on stdout stays valid JSON.
        code = subprocess.run(words, stdin=subprocess.DEVNULL, stdout=2, timeout=3600).returncode
    except (OSError, subprocess.TimeoutExpired) as err:
        raise Failure(f"the upload command failed ({type(err).__name__}), the local bundle was kept") from None
    if code:
        raise Failure(f"the upload command exited with {code}, the local bundle was kept")


def create(args, passphrase):
    backups = load_verify_backups()
    out_dir = Path(args.out_dir)
    refuse_coolify_database(out_dir)
    out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if stat.S_IMODE(out_dir.stat().st_mode) & 0o077:
        raise Failure("the output directory must not be open to other users")

    database = backups.find_compute_db(args.compute_db)
    if not database:
        raise Failure("the Compute database was not found")
    refuse_coolify_database(database)
    archive = latest_chat_archive(args.volume_dir, args.chat_glob, args.max_chat_age_hours)

    moment = datetime.now(timezone.utc)
    target = out_dir / f"cozy-offsite-{moment:%Y%m%dT%H%M%SZ}.tar"
    if target.exists():
        raise Failure("a bundle with this timestamp already exists")
    with tempfile.TemporaryDirectory(prefix=".building-", dir=out_dir) as folder:
        work = Path(folder)
        snapshot = backups.snapshot_and_verify_sqlite(database, snapshot_dir=work)
        if not snapshot["ok"] or not snapshot.get("snapshot"):
            raise Failure("the Compute snapshot failed its integrity check")
        checked = backups.verify_volume_archive(
            archive.parent, archive.name, max_age_hours=args.max_chat_age_hours
        )
        if not checked["ok"] or checked.get("skipped"):
            raise Failure("the Cozy Chat archive failed its restore check")
        files = {
            f"compute/{snapshot['snapshot']}": work / snapshot["snapshot"],
            f"chat/{archive.name}": archive,
        }
        partial = work / "bundle.tar"
        manifest = build_bundle(files, partial, work, passphrase, f"{moment:%Y-%m-%dT%H:%M:%SZ}")
        if args.verify_decrypt:
            verify_bundle(partial, passphrase)
        os.chmod(partial, 0o600)
        partial.replace(target)
    pruned = prune(out_dir, args.keep)
    with open(target, "rb") as handle:
        digest = hashlib.sha256()
        for chunk in read_chunks(handle):
            digest.update(chunk)
    if args.fridge_cmd:
        upload(args.fridge_cmd, target)
    return {
        "ok": True,
        "bundle": str(target),
        "bytes": target.stat().st_size,
        "sha256": digest.hexdigest(),
        "files": manifest["files"],
        "decrypt_verified": bool(args.verify_decrypt),
        "uploaded": bool(args.fridge_cmd),
        "pruned": pruned,
    }


def keep_count(value):
    if not value.isdigit() or not 1 <= int(value) <= KEEP:
        raise argparse.ArgumentTypeError(f"choose 1 to {KEEP}")
    return int(value)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--passphrase-file", default=str(DEFAULT_PASSPHRASE))
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR))
    parser.add_argument("--compute-db", default=None)
    parser.add_argument("--volume-dir", default="/data/coolify/backups/volumes")
    parser.add_argument("--chat-glob", default=CHAT_ARCHIVES, help="file name pattern of Cozy Chat volume archives")
    parser.add_argument("--max-chat-age-hours", type=float, default=192.0, help="default allows a weekly archive")
    parser.add_argument("--keep", type=keep_count, default=KEEP, help=f"local bundles to keep, at most {KEEP}")
    parser.add_argument("--fridge-cmd", help="upload command; {bundle} is replaced by the path, or it is added last")
    parser.add_argument("--verify-decrypt", nargs="?", const=True, default=None, metavar="BUNDLE",
                        help="decrypt the new bundle and check it, or only check an existing BUNDLE")
    args = parser.parse_args(argv)

    os.umask(0o077)
    try:
        passphrase = read_passphrase(args.passphrase_file)
        if isinstance(args.verify_decrypt, str):
            manifest = verify_bundle(args.verify_decrypt, passphrase)
            report = {"ok": True, "decrypt_verified": True, "created": manifest["created"], "files": manifest["files"]}
        else:
            report = create(args, passphrase)
    except Failure as err:
        print(json.dumps({"ok": False, "error": str(err)}, indent=2))
        return 1
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
