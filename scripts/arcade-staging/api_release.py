"""The production backend image's `python -m release`, behind the staging guard and on loopback."""
import os
import subprocess
import sys

from staging_guard import require_staging

API_PORT = "8871"


def main() -> None:
    require_staging()
    subprocess.run([sys.executable, "migration_runner.py", "--family", "all"], check=True)
    os.execv(sys.executable, [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1",
                              "--port", API_PORT, "--no-access-log"])


if __name__ == "__main__":
    main()
