"""The public snapshot gate rewrites known markers and refuses what it must not rewrite; synthetic markers only."""
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('export_public', ROOT / 'scripts/export_public.py')
export_public = importlib.util.module_from_spec(spec)
sys.modules['export_public'] = export_public  # dataclasses resolve their module by name
spec.loader.exec_module(export_public)


def _markers():
    m = export_public.Markers()
    m.rewrite('league', 'Hoop Dreamers', 'Team 4', case=True)
    m.rewrite('host', 'box.secret-net.ts.net', 'courtside.example.ts.net')
    m.block('credential', '{SYNTHETIC-SWID}', short_ok=True)
    m.block('person', 'Pat Rival', case=True)
    return m


def test_rewrites_team_names_case_sensitively_and_hosts_after_a_scheme():
    m = _markers()
    text = 'Hoop Dreamers traded with https://box.secret-net.ts.net:8444; hoop dreamers is prose.'
    assert export_public.public_text(text, m) == ('Team 4 traded with https://courtside.example.ts.net:8444; '
                                                  'hoop dreamers is prose.')


def test_a_name_holding_an_earlier_nickname_rewrites_whole():
    m = export_public.Markers()
    m.rewrite('host', 'Zed9', 'Team 7')
    m.rewrite('league', "Zed9's Crew", 'Team 7', case=True)
    assert export_public.public_text("Zed9's Crew offered; Zed9 declined", m) == 'Team 7 offered; Team 7 declined'


def test_a_marker_equal_to_an_earlier_one_keeps_its_order():
    m = export_public.Markers()
    m.rewrites.append((export_public.re.compile(r'(^|(?<=\n))\bQuinn\b'), 'The owner'))
    m.rewrite('person', 'Quinn', 'the owner')
    assert export_public.public_text('Quinn wrote it.\nThen Quinn left.', m) == 'The owner wrote it.\nThen the owner left.'


def test_names_with_apostrophes_match_either_quote_and_any_case():
    m = export_public.Markers()
    m.rewrite('league', "Pat's Picks", 'Team 2')
    assert export_public.public_text("PAT'S PICKS beat Pat’s Picks (Pat's Picks' week)", m) == \
        "Team 2 beat Team 2 (Team 2' week)"


def test_blocked_markers_survive_rewriting_and_fail_the_file(tmp_path, monkeypatch):
    monkeypatch.setattr(export_public, 'ROOT', tmp_path)
    (tmp_path / 'ok.py').write_text('team = "Hoop Dreamers"\n')
    (tmp_path / 'leak.md').write_text('cookie {SYNTHETIC-SWID} from Pat Rival\n')
    snapshot, hits = export_public.build(['ok.py', 'leak.md'], _markers())
    assert snapshot['ok.py'] == b'team = "Team 4"\n'
    assert hits == {'leak.md': {'credential': 1, 'person': 1}}


def test_private_blocks_are_dropped_and_an_unclosed_one_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(export_public, 'ROOT', tmp_path)
    (tmp_path / 'a.md').write_text('keep\n<!-- private -->\n| Pat Rival | 4.7 |\n<!-- /private -->\nalso keep\n')
    (tmp_path / 'b.md').write_text('oops <!-- private --> never closed\n')
    (tmp_path / 'c.md').write_text('First.<!-- private --> Ours.<!-- /private -->\n\nNext paragraph.\n')
    snapshot, hits = export_public.build(['a.md', 'b.md', 'c.md'], _markers())
    assert snapshot['a.md'] == b'keep\nalso keep\n'
    assert snapshot['c.md'] == b'First.\n\nNext paragraph.\n'
    assert hits == {'b.md': {'unclosed private block': 1}}


def test_raster_images_never_enter_the_snapshot():
    for path in ('docs/images/app.png', 'frontend/logo.JPG', 'docs/a.webp'):
        assert export_public.RASTER_IMAGE.search(path)
    assert not export_public.RASTER_IMAGE.search('frontend/icon.svg')


def test_a_rival_first_name_on_its_own_becomes_a_rival_but_players_stay():
    m = export_public.Markers()
    export_public.rival_first_name(m, 'Quinn')
    text = "Quinn's adds held; learn from Quinn. Quinn Cook and De'Quinn played; 'manager': 'Quinn'"
    assert export_public.public_text(text, m) == \
        "a rival's adds held; learn from a rival. Quinn Cook and De'Quinn played; 'manager': 'a rival'"
