"""Append-only trial ledger (ledger.jsonl): every scoring pass, its protocol hash, commit and data.

Entries are never rewritten. ``cumulative_candidates`` counts candidates over every scored or
invalidated pass, so the bar can be raised as the search grows; ``proposed_z`` is a proposal only.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path

from scipy.stats import norm

LEDGER = Path(__file__).resolve().parent/'ledger.jsonl'
COUNTED = {'scored', 'invalidated'}


def entries(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def append(path: Path, entry: dict) -> dict:
    entry = {'recorded_at': datetime.now(timezone.utc).isoformat(timespec='seconds'), **entry}
    with path.open('a') as f:
        f.write(json.dumps(entry, sort_keys=True, allow_nan=False) + '\n')
    return entry


def holdout_opened(path: Path, protocol_sha256: str, season: int) -> bool:
    return any(e.get('protocol_sha256') == protocol_sha256 and e.get('holdout') == season
               and e.get('event') in ('holdout_opened', 'scored') for e in entries(path))


def cumulative_candidates(path: Path) -> int:
    return sum(int(e.get('candidates', 0)) for e in entries(path) if e.get('event') in COUNTED)


def proposed_z(total: int, alpha: float = .05) -> float:
    """Proposal: one-sided Bonferroni over every candidate ever scored (about 3 near 70 candidates,
    in line with Harvey, Liu and Zhu's t > 3). Not applied by any gate; the owner decides."""
    return float(norm.isf(alpha/max(total, 1)))
