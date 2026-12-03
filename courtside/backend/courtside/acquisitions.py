"""Validated, public player acquisition metadata; no private ESPN fields."""


def public_acquisition(value):
    if not isinstance(value, dict):
        return None
    how = value.get('how')
    if how in ('add', 'trade'):
        return {'how': how}
    if how == 'draft' and all(type(value.get(key)) is int and value[key] >= 1
                              for key in ('round', 'pick')):
        return {'how': 'draft', 'round': value['round'], 'pick': value['pick']}
    return None


def roster_acquisition(entry, team_id, draft_picks):
    how = entry.get('acquisitionType')
    if how in ('ADD', 'TRADE'):
        return {'how': how.lower()}
    player_id = entry.get('playerId')
    if how != 'DRAFT' or type(player_id) is not int or type(team_id) is not int:
        return None
    for pick in draft_picks if isinstance(draft_picks, list) else []:
        if (isinstance(pick, dict) and type(pick.get('playerId')) is int
                and type(pick.get('teamId')) is int
                and pick['playerId'] == player_id and pick['teamId'] == team_id):
            return public_acquisition({'how': 'draft', 'round': pick.get('roundId'),
                                       'pick': pick.get('overallPickNumber')})
    return None
