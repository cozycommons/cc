"""Every look at a research split, appended to research/looks.jsonl (docs/experiments.md#data-use).

A used split may be evaluated again with an explicit reuse flag. The run is stamped with
its look count and labeled weaker evidence, never a clean pass. Research tooling only:
no forecast, lineup, autopilot or publish path reads or writes this file.
"""
from datetime import datetime, timezone
import json
from pathlib import Path

LOOKS = Path(__file__).resolve().parents[2]/'research'/'looks.jsonl'
WEAKER = 'reused split: weaker evidence, never a clean pass or promotion evidence'


def entries(path=None):
    path = path or LOOKS
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def look_count(split, path=None):
    """Looks already recorded on this split, by any study."""
    return sum(e['split'] == split for e in entries(path))


def record(study, split, *, reused, note='', path=None):
    """Append one look and return its stamp: look_count includes this look."""
    path = path or LOOKS
    stamp = {'study': study, 'split': split, 'look_count': look_count(split, path)+1, 'reused': reused}
    if reused:
        stamp['evidence'] = WEAKER
    entry = {'at': datetime.now(timezone.utc).isoformat(timespec='seconds'), **stamp, 'note': note}
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as stream:
        stream.write(json.dumps(entry, sort_keys=True)+'\n')
    return stamp
