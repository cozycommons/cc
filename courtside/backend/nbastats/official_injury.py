"""The NBA's official injury report, read straight from official.nba.com (absence-v1, display only).

The league publishes a PDF every 15 minutes on game days; its index page lists them. SportsDataverse's
daily `injury_report` file carries the same rows a day late. Both reads go through the shared gateway's
`nba-official` bucket (espn/reads.py), never ESPN's. The PDF is plain WinAnsi text drawn one table cell
per text block, so the standard library reads it: each block's first position picks its column, and
date, time, matchup and team carry down to the rows below them. Token-free; no cookies.
"""
import re
import zlib
from datetime import datetime

INDEX_URL = 'https://official.nba.com/nba-injury-report-2026-27-season/'
PDF = re.compile(r'https://ak-static\.cms\.nba\.com/referee/injury/Injury-Report_(\d{4}-\d{2}-\d{2})_(\d{2})_?(\d{2})?(AM|PM)\.pdf')
# Left edges of the table's columns, in PDF points (header row of the 2026-27 layout).
COLUMNS = ((100, 'game_date'), (190, 'game_time'), (260, 'matchup'), (420, 'team'), (580, 'player'),
           (660, 'status'))
STATUSES = ('Out', 'Doubtful', 'Questionable', 'Probable', 'Available')


def latest_url(html):
    """The newest report PDF linked from the index page, by its stamped time."""
    def stamp(m):
        hour = int(m.group(2)) % 12 + (12 if m.group(4) == 'PM' else 0)
        return m.group(1), hour, int(m.group(3) or 0)
    found = list(PDF.finditer(html))
    return max(found, key=stamp).group(0) if found else None


def _strings(block):
    out = []
    for raw in re.findall(r'\(((?:\\.|[^\\)])*)\)\s*Tj', block):
        out.append(re.sub(r'\\(.)', r'\1', raw))
    return re.sub(r'(\w)- (\w)', r'\1-\2', ' '.join(out))  # words split at a line-wrapped hyphen


def _column(x):
    for edge, name in COLUMNS:
        if x < edge:
            return name
    return 'reason'


def parse(pdf):
    """{'report_at': 'YYYY-MM-DDTHH:MM' (ET), 'rows': [{game_date, team, player, status, reason}]}."""
    text = ''
    for stream in re.findall(rb'stream\r?\n(.*?)\r?\nendstream', pdf, re.S):
        try:
            text += zlib.decompress(stream).decode('latin-1') + '\n'
        except zlib.error:
            continue  # images and fonts
    report_at, rows, carry, row = None, [], {}, None
    for block in re.findall(r'BT(.*?)ET', text, re.S):
        words = _strings(block)
        if not words:
            continue
        title = re.match(r'Injury Report: (\d{2}/\d{2}/\d{2}) (\d{2}:\d{2}) (AM|PM)', words)
        if title:
            stamp = datetime.strptime(' '.join(title.groups()), '%m/%d/%y %I:%M %p')
            report_at = report_at or stamp.strftime('%Y-%m-%dT%H:%M')
            continue
        position = re.search(r'(-?[\d.]+)\s+(-?[\d.]+)\s+Td', block)
        if not position or words.startswith(('Page ', 'Game Date', 'Game Time', 'Matchup', 'Team', 'Player Name',
                                             'Current Status', 'Reason')):
            continue
        column = _column(float(position.group(1)))
        if column in ('game_date', 'game_time', 'matchup', 'team'):
            carry[column] = words
            row = None  # a team's "NOT YET SUBMITTED" reason belongs to no player
        elif column == 'player':
            row = {'game_date': carry.get('game_date'), 'team': carry.get('team'), 'player': words,
                   'status': None, 'reason': None}
            rows.append(row)
        elif column == 'status' and row is not None and words in STATUSES:
            row['status'] = words
        elif column == 'reason' and row is not None and row['reason'] is None and row['status']:
            row['reason'] = words
    for r in rows:
        if r['game_date']:
            r['game_date'] = datetime.strptime(r['game_date'], '%m/%d/%Y').date().isoformat()
    return {'report_at': report_at, 'rows': [r for r in rows if r['status']]}


def fetch(*, read=None):
    """(url, parsed report) for the newest official PDF. Raises the gateway's errors."""
    if read is None:
        from espn.reads import nba_official_bytes as read
    html = read(INDEX_URL).decode('utf-8', 'replace')
    url = latest_url(html)
    if url is None:
        raise ValueError('no injury report PDF linked from the index page')
    return url, parse(read(url))
