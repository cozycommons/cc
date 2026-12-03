"""Conservative workload and draft-patience rules shared by owner decisions."""
from .acquisitions import roster_acquisition


def thin_minutes(lens):
    recent = lens.get('recent_minutes')
    prior = lens.get('projected_minutes')
    return (lens.get('recent_games', 0) >= 2 and recent is not None
            and (recent < 20 or (prior and recent < .65*prior)))


def patience_games(acquired):
    round_ = (acquired or {}).get('round')
    return 4 if round_ and round_ <= 3 else 3 if round_ and round_ <= 8 else 2


def patient_hold(entry, team_id, payload, lens):
    acquired = roster_acquisition(entry, team_id, (payload.get('draftDetail') or {}).get('picks', []))
    return (acquired is not None and acquired['how'] == 'draft'
            and payload.get('scoringPeriodId', 99) <= 21
            and lens.get('observed_games', lens.get('recent_games', 0)) < patience_games(acquired)
            and lens.get('private_ppg') is not None and lens.get('public_ppg') is not None
            and lens['private_ppg'] < lens['public_ppg'])


def last_season_role(player, season):
    import math
    split = next((s for s in player.get('stats', []) if s.get('seasonId') == season-1
                  and s.get('statSourceId') == 0 and s.get('statSplitTypeId') == 0), {})
    def valid(value):
        return value if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0 else None
    return {'last_season_minutes': valid(split.get('averageStats', {}).get('28')),
            'last_season_ppg': valid(split.get('appliedAverage'))}


def league_format(payload):
    kind = str(payload.get('settings', {}).get('scoringSettings', {}).get('scoringType', '')).upper()
    return 'categories' if 'CATEGOR' in kind or 'ROTO' in kind else 'points'


def injury_openings(card, cards):
    """Existing observed role-opening rule, reusable without changing tiers/values."""
    recent, prior = card.get('recent_minutes'), card.get('projected_minutes')
    openings = [p['name'] for p in cards if card['team'] and p['id'] != card['id'] and p['team'] == card['team']
                and p['injury'] in {'OUT', 'INJURY_RESERVE'}
                and set(p['eligible']).intersection(card['eligible']).intersection(range(5))]
    return openings if (card.get('recent_games', 0) >= 2 and recent is not None
                        and prior and recent >= prior+5 and recent >= 20) else []


def annotate(cards, *, roster_ids, slates, payload):
    """Role-confirmed injury openings; no return-date or rest probability guesses."""
    from datetime import date, timedelta
    for card in cards:
        playing = sorted(date.fromisoformat(s['date']) for s in slates if card['team'] in s['games'])
        dense = any(b-a == timedelta(days=1) for a, b in zip(playing, playing[1:]))
        card['scheduled_games'] = len(playing)
        card['rest_risk'] = bool(dense and (card.get('age', 0) >= 32 or card['injury'] == 'DAY_TO_DAY'))
        card['injury_opening'] = injury_openings(card, cards)
        card.update(classify(card, owned=card['id'] in roster_ids, format_=league_format(payload)))
    return cards


def classify(card, *, owned, format_='points'):
    if owned and (card.get('protected') or card['slot'] == 13
                  or card['injury'] in {'OUT', 'INJURY_RESERVE'}):
        return {'tier': 'hold', 'decision_reason': 'Protected or injured hold.'}
    if not owned and (card['injury'] != 'ACTIVE' or card.get('status', 'FREEAGENT') != 'FREEAGENT'):
        return {'tier': 'stream', 'decision_reason': 'Wait for availability.'}
    if format_ != 'points':
        return {'tier': 'hold' if owned else 'stream', 'decision_reason': 'Category review needed.'}
    if owned and card.get('patient_hold'):
        return {'tier': 'hold', 'decision_reason': 'Give the draft investment more games.'}
    count = card.get('observed_games', card.get('recent_games', 0))
    if thin_minutes(card):
        if owned and count < patience_games(card.get('acquired')):
            return {'tier': 'hold', 'decision_reason': 'Wait for more role evidence.'}
        return {'tier': 'drop', 'decision_reason': 'Minutes do not support a lasting roster spot.'}
    if owned:
        if card.get('injury_opening') or (card.get('recent_games', 0) >= 2 and card.get('recent_minutes', 48) < 24):
            return {'tier': 'stream', 'decision_reason': 'Temporary roster role.'}
        return {'tier': 'hold', 'decision_reason': 'Keep the current role.'}
    if card.get('rest_risk'):
        return {'tier': 'stream', 'decision_reason': 'Useful schedule; back-to-back rest risk.'}
    if card.get('injury_opening'):
        return {'tier': 'add', 'decision_reason': 'Larger role with ' + ', '.join(card['injury_opening']) + ' out.'}
    recent, prior = card.get('recent_minutes'), card.get('projected_minutes')
    shots, prior_shots = card.get('recent_fga'), card.get('projected_fga')
    growth = bool((recent is not None and prior and recent >= 1.2*prior)
                  or (shots is not None and prior_shots and shots >= 1.2*prior_shots))
    old, public = card.get('last_season_ppg'), card.get('public_ppg')
    supported = bool(old is not None and public and old >= .85*public)
    if (card.get('recent_games', 0) >= 3 and recent is not None and recent >= 24
            and (growth or supported)):
        return {'tier': 'add', 'decision_reason': 'Sustained minutes and supported production.'}
    return {'tier': 'stream', 'decision_reason': 'Short-term schedule value.'}


def saved_birthdates(db):
    """{player_id: 'YYYY-MM-DD'} saved by birthdates.refresh; empty before its first run."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='player_birthdates'").fetchone():
        return {}
    return dict(db.execute('SELECT player_id, born FROM player_birthdates'))


def player_age(player, now, born=None):
    """ESPN's fantasy player has no birth date; callers pass saved_birthdates()'s value as born."""
    from datetime import datetime, timezone
    age = player.get('age')
    if isinstance(age, (int, float)) and 18 <= age <= 60:
        return age
    born = player.get('dateOfBirth') or born
    try:
        birthday = (datetime.fromtimestamp(born/1000, timezone.utc).date()
                    if isinstance(born, (int, float)) else datetime.fromisoformat(born.replace('Z', '+00:00')).date())
        return now.year-birthday.year-((now.month, now.day) < (birthday.month, birthday.day))
    except (AttributeError, TypeError, ValueError, OverflowError, OSError):
        return 0
