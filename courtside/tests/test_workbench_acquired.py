from courtside.workbench import acquired


def test_acquired_reads_espn_type_and_date():
    assert acquired({'acquisitionType': 'ADD', 'acquisitionDate': 1763683200000}) == {'how': 'add', 'date': '2025-11-21'}
    assert acquired({}) == {'how': None, 'date': None}


def test_acquired_adds_round_and_pick_for_the_drafting_team():
    entry = {'playerId': 7, 'acquisitionType': 'DRAFT'}
    picks = [{'playerId': 7, 'teamId': 3, 'roundId': 2, 'overallPickNumber': 18}]
    assert acquired(entry, 3, picks) | {'date': None} == {'how': 'draft', 'date': None, 'round': 2, 'pick': 18}
    assert 'round' not in acquired(entry, 4, picks)
