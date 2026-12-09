"""Size cap for the launchd job logs under COURTSIDE_DATA_DIR (owner cleanup, 2026-11-17: out-starter.log
had reached 74 MB). launchd opens StandardOutPath/StandardErrorPath with O_APPEND, so copying a log to
`<name>.1` and truncating it in place is safe even for the long-running server and pundit watch: their
next write lands at the new end of file. One generation is kept; a line written between the copy and the
truncate can be lost."""
import shutil
from pathlib import Path

LIMIT_BYTES = 20 * 1024 * 1024


def rotate(root: Path, limit: int = LIMIT_BYTES) -> list[str]:
    rotated = []
    for path in sorted([*root.glob('*.log'), *(root / 'logs').glob('*.log')]):
        try:
            if path.stat().st_size <= limit:
                continue
            shutil.copyfile(path, path.with_name(path.name + '.1'))
            with open(path, 'r+b') as handle:
                handle.truncate(0)
        except OSError:
            continue  # A log another process is replacing is retried on the next run.
        rotated.append(path.name)
    return rotated
