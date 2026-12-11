from courtside import autopilot, add_path


def test_fallback_shrinks_settled_form_and_leaves_unknown(monkeypatch):
    from courtside import market_heat
    from types import SimpleNamespace
    monkeypatch.setattr(market_heat, 'recent_form', lambda *args: {1: {'games': 5, 'fpts': 31}})
    cards = autopilot.fallback_pool(SimpleNamespace(db=None), {},
        [{'id': 1, 'projection': None}, {'id': 2, 'projection': None}, {'id': 3, 'projection': 40}], None, [])
    assert cards[0]['projection'] == 23
    assert cards[0]['price_label'] == autopilot.FALLBACK_LABEL
    assert cards[1]['projection'] is None
    assert cards[2]['projection'] == 40
    assert add_path.price({'keep_schedule': {f'2026-11-{d}': [1] for d in range(13, 20)}, 'team': 1, 'keep_value': None, 'replacement': 15},
                          '2026-11-12')['keep_cost'] is None
