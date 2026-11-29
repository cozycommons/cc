#!/usr/bin/env python3
"""List deduplicated creator research sources from dated snapshots, offline."""
import json
from pathlib import Path


def catalog(root):
    creators = {}
    for path in sorted(Path(root).glob('*.json')):
        snapshot = json.loads(path.read_text())
        if snapshot.get('kind') != 'dated_research_snapshot':
            continue
        for source in snapshot.get('sources', []):
            creator = source.get('creator')
            if creator and source.get('url'):
                creators.setdefault(creator, {})[source['url']] = {
                    'url': source['url'], 'published': source.get('published_at') or source.get('published_on'),
                    'snapshot': path.name, 'observed': source.get('observed_on') or snapshot.get('observed_on'),
                    'scope': source.get('scope', 'unspecified'), 'format': source.get('format', 'unspecified'),
                    'findings': [m['finding'] for m in snapshot.get('method', []) if source.get('id') in m.get('sources', [])]}
    return {name: list(sources.values()) for name, sources in sorted(creators.items())}


if __name__ == '__main__':
    print(json.dumps(catalog(Path(__file__).resolve().parents[1]/'research'), indent=2))
