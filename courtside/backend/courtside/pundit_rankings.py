"""Public Basketball Monster category ranks, compared with saved points-league values."""
from datetime import datetime, timedelta
from html.parser import HTMLParser
from urllib.request import build_opener

from espn.read_gateway import GatewayError
from espn.reads import NoRedirect, gateway

from .pundits import normalize

URL = 'https://basketballmonster.com/playerrankings.aspx'
KEY = 'pundit-rankings:basketball-monster'
REFRESH = timedelta(hours=23)


class RankTable(HTMLParser):
    """Read the public ranking table by header names; ignore other tables."""
    def __init__(self):
        super().__init__()
        self.active = False
        self.cell = None
        self.row = []
        self.rows = []

    def handle_starttag(self, tag, attrs):
        if tag == 'table':
            self.active = 'modern-stats-table' in dict(attrs).get('class', '').split()
        if not self.active:
            return
        if tag == 'tr':
            self.row = []
        if tag in ('th', 'td'):
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if not self.active:
            return
        if tag in ('th', 'td') and self.cell is not None:
            self.row.append(''.join(self.cell).strip())
            self.cell = None
        if tag == 'tr' and self.row:
            self.rows.append(self.row)
        if tag == 'table':
            self.active = False


def parse(raw):
    table = RankTable()
    table.feed(raw.decode('utf-8'))
    header, *rows = table.rows or [[]]
    if not {'Rank', 'Name'} <= set(header):
        raise ValueError('Public player ranking table unavailable')
    rank, name = header.index('Rank'), header.index('Name')
    pairs = [(normalize(cells[name]), int(cells[rank])) for cells in rows
             if len(cells) > max(rank, name) and cells[rank].isdigit() and cells[name]]
    if not pairs:
        raise ValueError('Public player ranking table is empty')
    ranks = {}
    for player, value in pairs:
        ranks[player] = value if player not in ranks else None
    return ranks


def capture(store, now):
    """Runs on the existing pundit job. One public GET a day, retaining the last successful rank list."""
    saved = store.get_preference(KEY, {})
    attempted = saved.get('last_poll')
    if attempted and now - datetime.fromisoformat(attempted) < REFRESH:
        return
    try:
        ranks = gateway().get(URL, host='basketball-monster', endpoint='basketball-monster-rankings',
                              decode=parse, result_type='basketball-monster-ranks', ttl=REFRESH.total_seconds(),
                              opener=build_opener(NoRedirect()).open, timeout=8, max_bytes=2_000_000)
        saved = {'ranks': ranks, 'as_of': now.isoformat()}
    except (GatewayError, OSError, ValueError):
        saved = {**saved, 'failed': True}
    store.set_preference(KEY, {**saved, 'last_poll': now.isoformat()})


def comparison(saved, groups, values):
    ranks = saved.get('ranks') or {}
    return {'last_poll': saved.get('last_poll'), 'as_of': saved.get('as_of'), 'failed': saved.get('failed', False),
            'groups': [{'label': g['label'], 'players': [
                {'id': p['id'], 'name': p['name'], 'monster': ranks.get(normalize(p['name'])),
                 'espn': (p.get('market_inputs') or {}).get('total_ranking'),
                 'corrected': values.get(str(p['id']))}
                for p in g['players']]} for g in (groups[0], groups[-1])]}
