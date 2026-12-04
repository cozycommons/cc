"""SQLite checkpoint helper executed inside the sandbox with standard Python."""
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile

DATA = Path("data")
MAGIC = b"SQLite format 3\x00"


def safe_path(root, relative):
    target = root / relative
    if not target.resolve().is_relative_to(root.resolve()) or target.resolve() != target.absolute():
        raise ValueError("Unsafe workspace path")
    return target


def copy_db(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(source.absolute().as_uri() + "?mode=ro", uri=True, timeout=5) as original:
        with sqlite3.connect(target, timeout=5) as copy:
            original.backup(copy)


def databases(root):
    if root.is_symlink():
        raise ValueError("Unsafe database directory")
    for path in root.rglob("*"):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open("rb") as file:
            if file.read(len(MAGIC)) == MAGIC:
                yield path.relative_to(root)


def backup(folder):
    folder.parent.mkdir(parents=True, exist_ok=True)
    pending = Path(tempfile.mkdtemp(dir=folder.parent))
    try:
        for relative in databases(DATA):
            copy_db(safe_path(DATA, relative), pending / relative)
        pending.rename(folder)
    finally:
        if pending.exists():
            shutil.rmtree(pending)


def restore(folder):
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError("Checkpoint unavailable")
    originals = [(safe_path(folder, relative), safe_path(DATA, relative)) for relative in databases(folder)]
    for source, target in originals:
        copy_db(source, target)


if __name__ == "__main__":
    action, directory = sys.argv[1:]
    {"backup": backup, "restore": restore}[action](Path(directory))
