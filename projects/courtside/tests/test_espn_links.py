from courtside import espn_links
from courtside.storage import SQLiteStore


def test_add_url_preselects_the_drop_and_claims_waiver_players():
    assert espn_links.add_url(100001, 2027, 3, 4600663, 6589) == (
        "https://fantasy.espn.com/basketball/rosterfix?leagueId=100001&seasonId=2027&teamId=3"
        "&players=4600663&type=add&outgoingPlayers=6589")
    assert espn_links.add_url(1, 2027, 3, 4, waivers=True).endswith("&players=4&type=claim")
    assert espn_links.add_url(1, 2027, None, 4, 5) is None


def test_league_reads_ids_only(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    store = SQLiteStore(tmp_path / "db.sqlite3")
    assert espn_links.league(store) is None
    store.db.execute("INSERT INTO accounts VALUES('a','ESPN',100001,2027,x'00')")
    assert espn_links.league(store) == {"league_id": 100001, "season": 2027}
    step = {"add": {"id": 4, "status": "WAIVERS"}, "drop": {"id": 5}}
    assert espn_links.step_url(store, {"our_team": 3}, step).endswith("&players=4&type=claim&outgoingPlayers=5")


def test_link_ids_never_carry_credentials(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    store = SQLiteStore(tmp_path / "db.sqlite3")
    store.save_account({"id": "a", "league_id": 100001, "season": 2027, "espn_s2": "s2-secret", "swid": "{swid-secret}"})
    assert espn_links.ids(store, {"our_team": 3}) == {"league_id": 100001, "season": 2027, "team_id": 3}


def test_the_link_adds_no_write_route():
    """The link is built for the owner's browser; the server still writes nothing but job runs."""
    import ast
    from pathlib import Path
    from courtside import server
    tree = ast.parse(Path(server.__file__).read_text())
    handler = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "Handler")
    assert {n.name for n in handler.body if isinstance(n, ast.FunctionDef) and n.name.startswith("do_")} == {
        "do_POST", "do_GET", "do_HEAD"}
    post = next(n for n in handler.body if isinstance(n, ast.FunctionDef) and n.name == "do_POST")
    assert "'jobs'" in ast.unparse(post) and "jobs.submit" in ast.unparse(post)
