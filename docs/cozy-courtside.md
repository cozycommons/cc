# Courtside

Courtside (`courtside/`) is a self-hosted fantasy basketball lab for one ESPN points league per install. Its
guide is [courtside/README.md](../courtside/README.md).

## Why it is its own runtime

Courtside is not mounted by the shared API and does not use Supabase. It keeps persistent local state (SQLite and
an encrypted ESPN cookie under its data directory), runs scheduled jobs on the owner's machine, and writes to
ESPN only from the owner's CLI or its guarded autopilot. Keeping it in one directory with its own `pyproject.toml`,
tests and hash-locked `requirements.txt` keeps those writes and that state out of every hosted service.

## CI

Changes under `courtside/` run only the `courtside` job (Python 3.14, `courtside/requirements.txt`; the
frontend tests once `courtside/frontend/` exists). It is part of the required backend gate.

## Relation to `backend/espn/`

Courtside carries its own ESPN client in `courtside/backend/espn/`, which started as a copy of `backend/espn/`.
Generic fixes flow both ways as separate PRs; merging the two clients is planned, not started.
