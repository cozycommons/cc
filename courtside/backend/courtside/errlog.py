"""Timestamps on what lands in launchd's *.error.log files and server-error.log.

On 2026-11-17 the lock incident's tracebacks had no times, so they could not be matched to a writer. install()
stamps uncaught exceptions (main and worker threads) and log lines; stamp() is for code that prints its own
traceback (the HTTP server's request errors). The watchdog's db-locks check counts these files.
"""
import logging
import sys
import threading
from datetime import datetime, timezone

FORMAT = '%(asctime)s %(levelname)s %(name)s: %(message)s'


class _Stderr(logging.StreamHandler):
    """Writes to whatever sys.stderr is now (like logging's last-resort handler), not the stream at install."""
    stream = property(lambda self: sys.stderr, lambda self, value: None)


def stamp(stream=None):
    (stream or sys.stderr).write(f"[{datetime.now(timezone.utc).isoformat(timespec='seconds')}]\n")


def install():
    """Idempotent: CLI and server entrypoints both call it."""
    if getattr(sys.excepthook, '_courtside', False):
        return
    root = logging.getLogger()
    if not root.handlers:
        handler = _Stderr()
        handler.setFormatter(logging.Formatter(FORMAT))
        handler.setLevel(logging.WARNING)
        root.addHandler(handler)
    previous, previous_thread = sys.excepthook, threading.excepthook

    def hook(kind, value, trace):
        stamp()
        previous(kind, value, trace)

    def thread_hook(args):
        stamp()
        previous_thread(args)

    hook._courtside = True
    sys.excepthook, threading.excepthook = hook, thread_hook
