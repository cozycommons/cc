"""Display the position overlap of ESPN depth charts and the saved injury report."""
import json
from collections import defaultdict
from datetime import timedelta

POSITIONS = ('PG', 'SG', 'SF', 'PF', 'C')
FRESH = timedelta(hours=36)


def depth_rows(db, season, now):
    """The latest usable saved chart per team, within the display freshness window."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='pickup_role_cache'").fetchone():
        return []
    return db.execute("""
        SELECT team_id, payload FROM (
            SELECT team_id, payload, row_number() OVER (PARTITION BY team_id ORDER BY fetched_at DESC) AS rank
            FROM pickup_role_cache
            WHERE kind='depth' AND season=? AND fetched_at BETWEEN ? AND ?
                AND payload IS NOT NULL AND payload NOT IN ('null', '{}')
        ) WHERE rank=1
        """, (season, (now - FRESH).isoformat(), now.isoformat())).fetchall()


class PositionAbsences:
    def __init__(self, db, season, now, feed=None):
        from .fraud_watch import latest_feed

        self.feed = latest_feed(db, now) if feed is None else feed
        self.depth = {team: json.loads(raw) for team, raw in depth_rows(db, season, now)}
        self.players = defaultdict(lambda: defaultdict(list))
        for team, chart in self.depth.items():
            for pos in POSITIONS:
                for player in chart.get(pos, ()):
                    self.players[player['id']][team].append(pos)

    def line(self, pid):
        teams = self.players.get(pid, {})
        if len(teams) != 1:
            return None
        (team, positions), = teams.items()
        groups = []
        for pos in positions:
            absences = []
            for player in self.depth[team][pos]:
                mate = player['id']
                report = self.feed.get(mate) or {}
                if mate == pid or report.get('team') != team or report.get('status') != 'Out':
                    continue
                name, back = report.get('name'), report.get('return_date')
                if name:
                    absences.append(f'{name} back {back[5:]}' if back else f'{name} out, return unknown')
            if absences:
                groups.append(f'{pos} minutes open: ' + ', '.join(absences))
        return ' · '.join(groups) or None
