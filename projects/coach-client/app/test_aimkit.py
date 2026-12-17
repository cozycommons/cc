import math

import replay_ingest
from aimkit import cs2, spray, valorant
from aimkit.model import Hit, Kill, Match, Sample, Shot

ME, FOE, MATE, OTHER = "me", "foe", "mate", "other"
HEAD = (10.0, 0.0, 1.6)  # the foe's head, 10 m down +x at eye height


def still(player: str, head: tuple, t0: float = 0.0, t1: float = 5.0) -> list[Sample]:
    return [Sample(t0 + i * 0.1, player, head) for i in range(int((t1 - t0) * 10) + 1)]


def burst(player: str, n: int, climb: float, t0: float = 1.0, first_id: int = 0, view_drop: float = 0.0) -> list[Shot]:
    """n Vandal shots 0.1 s apart from the origin at eye height, each `climb` degrees higher than the last;
    the player's own aim drops `view_drop` degrees per shot."""
    return [Shot(first_id + i, t0 + i * 0.1, player, "Vandal", "rifle", (0.0, 0.0, 1.6), 0.0, i * climb, 0.0,
                 0.0, -i * view_drop) for i in range(n)]


def match(shots, hits=(), kills=()) -> Match:
    return Match("m1", "Bind", {ME: "A", MATE: "A", FOE: "B", OTHER: "B"}, list(shots),
                 {FOE: still(FOE, HEAD), OTHER: still(OTHER, (0.0, 10.0, 1.6))}, list(hits), list(kills))


def test_bullets_take_the_most_hit_enemy_and_measure_drift_from_its_head():
    shots = burst(ME, 8, 1.0)
    hits = [Hit(s.t, ME, FOE, "head" if s.id == 0 else "body", 40, s.id) for s in shots[:3]]
    rows = spray.bullets(match(shots, hits))
    assert [r.index for r in rows] == list(range(1, 9)) and {r.target for r in rows} == {FOE}
    assert [r.hit for r in rows] == [True] * 3 + [False] * 5
    assert rows[0].head and not rows[1].head
    assert math.isclose(rows[7].drift, 7.0, abs_tol=0.01) and math.isclose(rows[7].rise, 7.0, abs_tol=0.01)
    s = spray.summary(rows)
    assert s["sprays"] == 1 and s["lengths"]["10-20 m"]["n"] == 1  # 10.0 m falls in the 10-20 m band


def test_a_spray_that_hit_nobody_needs_a_fight_with_an_enemy_in_its_cone():
    shots = burst(ME, 4, 0.0)
    assert spray.bullets(match(shots)) == []  # foe in the cone, but nobody died: could be a wall between
    rows = spray.bullets(match(shots, kills=[Kill(2.5, FOE, ME)]))
    assert {r.target for r in rows} == {FOE} and not any(r.hit for r in rows)
    # OTHER killed you, but stood 90 degrees off your aim, so this spray wasn't at them.
    assert spray.bullets(match(shots, kills=[Kill(2.5, OTHER, ME)])) == []


def test_bullets_after_the_target_dies_are_dropped():
    shots = burst(ME, 6, 0.0)
    hits = [Hit(shots[1].t, ME, FOE, "head", 160, shots[1].id)]
    rows = spray.bullets(match(shots, hits, kills=[Kill(shots[1].t, ME, FOE)]))
    assert [r.index for r in rows] == [1, 2] and rows[0].length == 6  # the spray still counts all six fired


def test_pull_is_the_share_of_recoil_dragged_back_down():
    # Recoil lifts each bullet 2 degrees above the player's aim per shot; the player drags down 1 per shot.
    shots = [Shot(i, 1 + i * 0.1, ME, "Vandal", "rifle", (0, 0, 1.6), 0, i * 1.0, 0, 0, -i * 1.0) for i in range(10)]
    rows = spray.bullets(match(shots, kills=[Kill(3.0, FOE, ME)]))
    assert rows[6].kick == 12 and rows[6].pull == 6
    assert spray.summary(rows * 2)["bands"]["7+"]["pull"] == 0.5


def test_compare_pools_your_accounts_and_takes_the_median_of_other_players():
    mine = burst(ME, 3, 0.0)
    mate = burst(MATE, 3, 0.0, t0=2.0, first_id=10)
    hits = [Hit(s.t, ME, FOE, "body", 30, s.id) for s in mine] + [Hit(mate[0].t, MATE, FOE, "body", 30, mate[0].id)]
    rows = spray.bullets(match(mine + mate, hits)) * 3  # three copies so each band clears MIN_BULLETS
    c = spray.compare(rows, {ME})
    assert c["you"]["bands"]["1-3"]["hit"] == 1.0
    assert c["lobby"]["bands"]["1-3"]["hit"] == {"median": round(1 / 3, 3), "players": 1}


def test_valorant_adapter_converts_cm_to_m_and_puts_the_head_at_eye_height():
    doc = {"match_id": "m", "map": "Bind", "rounds": [{"start": 0, "buy_end": 1000}],
           "players": {ME: {"team": "A"}, FOE: {"team": "B"}},
           "tracks": {FOE: [[2000, 1000, 0, 100, 0, 0, 0]]},
           "shots": [{"t": 2000, "puuid": ME, "weapon": "Vandal", "category": "rifle", "x": 0, "y": 0, "z": 176, "yaw": 0, "pitch": 0,
                      "speed": 300, "view_yaw": 0, "view_pitch": -1},
                     {"t": 2100, "puuid": ME, "weapon": "Overdrive", "category": "ability", "x": 0, "y": 0, "z": 0, "yaw": 0, "pitch": 0}],
           "damage": [{"t": 2000, "puuid": ME, "victim": FOE, "part": "head", "damage": 160, "shot": 0}]}
    match_api = {"kills": [{"round": 0, "time_in_round_in_ms": 1000, "killer": {"puuid": ME}, "victim": {"puuid": FOE}}],
                 "players": [{"puuid": FOE, "tier": {"name": "Gold 2"}}, {"puuid": ME, "tier": {"name": "Unrated"}}]}
    m = valorant.from_replay(doc, match_api)
    assert len(m.shots) == 1 and m.shots[0].origin == (0, 0, 1.76) and m.shots[0].speed == 3.0
    assert m.samples[FOE][0].head == (10.0, 0.0, 1.76)
    assert m.hits[0].shot == 0 and m.kills[0].t == 2.0 and m.tiers == {FOE: 11}
    assert valorant.tier_name(11) == "Gold 2"


def test_ingest_ties_a_damage_rpc_to_its_shot_and_the_nearest_character():
    tracks = {1: replay_ingest.Track(), 2: replay_ingest.Track()}
    for c, x in ((1, 0), (2, 1000)):
        tracks[c].add({"time_ms": 5000, "position": {"x": x, "y": 0, "z": 100}, "velocity": {"x": 0, "y": 0}, "yaw": 0, "pitch": 0})
    chars = {1: ME, 2: FOE}
    shot = lambda z: {"location": {"x": 0, "y": 0, "z": 176}, "attack_vectors": [{"x": 1000, "y": 0, "z": z}]}  # noqa: E731
    rows = [(5000, 1, shot(-100)), (5000, 1, shot(0))]  # two shots in the same ms; the second points at the impact
    rpc = {"time_ms": 5000, "payload": {"RegionalDamage": "regional_damage__headshot", "DamageImpactLocation": {"x": 990, "y": 0, "z": 176},
                                        "EventInstigatorPawn": {"net_guid": 1}, "DamageDealt": 160, "DamageKilledTarget": True}}
    d = replay_ingest.bullet_damage(rpc, chars, tracks, rows)
    assert d and d["victim"] == FOE and d["part"] == "head" and d["shot"] == 1 and d["killed"]
    rpc["payload"]["DamageImpactLocation"]["x"] = 600  # 4 m from anyone: a wall or a utility object, not a player
    assert replay_ingest.bullet_damage(rpc, chars, tracks, rows) is None


def cs2_demo() -> cs2.Demo:
    """ME stands at the origin and fires a 3-bullet AK burst along +x at FOE, 500 units (12.7 m) away; bullet 2
    hits the head. Source angles: pitch is positive looking down. Recoil lifts each bullet 1 degree above the view
    while the player pulls the view down 0.5 per shot."""
    foe_rows = [[t, 500.0, 0.0, 0.0, 180.0, 0.0, 0.0, 0.0, 2] for t in range(0, 256, 4)]
    me_rows = [[t, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 3] for t in range(0, 256, 4)]  # fully ducked
    shots = [[64 + 6 * i, ME, 7, 0.0, 0.0, 46.0, 0.0, -0.5 * i, 0.0, 0.5 * i, 10.0] for i in range(3)]
    shots.append([200, ME, 42, 0.0, 0.0, 46.0, 0.0, 0.0, 0.0, 0.0, 0.0])  # a knife swing: not a gun
    return cs2.Demo("d1", "de_mirage", {ME: {"name": "Me", "team": "Blue"}, FOE: {"name": "Foe", "team": "Red"}},
                    [{"start": 32, "end": 240, "winner": "CT"}], {ME: me_rows, FOE: foe_rows}, shots,
                    hurts=[[70, ME, FOE, "head", 100.0], [90, ME, FOE, "generic", 20.0]],  # the second is a grenade: no shot that tick
                    deaths=[[72, ME, FOE, "ak47", True, "TopofMid"]],
                    sights=[[60, ME, FOE, 0.0, 0.0, 46.0, 10.0, 0.0, 500.0, 0.0, 64.0]])


def test_cs2_adapter_converts_units_negates_pitch_and_joins_hits_by_tick():
    m = cs2.from_demo(cs2_demo())
    assert [s.weapon for s in m.shots] == ["AK-47"] * 3 and m.shots[1].t == 70 / 64
    s = m.shots[1]
    assert s.origin == (0.0, 0.0, 46 * 0.0254) and s.pitch == 0.5 and s.view_pitch == -0.5  # up positive
    assert math.isclose(s.speed, 0.254)
    assert m.samples[ME][0].head[2] == 46 * 0.0254 and m.samples[FOE][0].head == (12.7, 0.0, 64 * 0.0254)
    assert [(h.shot, h.part) for h in m.hits] == [(1, "head")] and m.kills == [Kill(72 / 64, ME, FOE)]
    rows = spray.bullets(m)
    assert [(r.index, r.hit, r.head) for r in rows] == [(1, False, False), (2, True, True)]  # bullet 3 came after the kill
    assert rows[1].kick == 1.0 and rows[1].pull == 0.5 and math.isclose(rows[0].m, math.dist((0, 0, 1.1684), (12.7, 0, 1.6256)))


def test_cs2_crosshair_is_the_view_angle_off_the_enemy_eye_at_first_sight():
    (angle,) = cs2.crosshair(cs2_demo())[ME]
    assert math.isclose(angle, spray.angle_between(10.0, 0.0, *spray.angles_to((0, 0, 46 * 0.0254), (12.7, 0, 64 * 0.0254))))


def test_cs2_round_payload_follows_the_viewer_format():
    """replay-round.md: metres, y mirrored, yaw and pitch negated, capsule centres, eye-origin shots."""
    r = cs2.round_payload(cs2_demo(), 0, me={ME})
    assert r["map"] == "de_mirage" and r["round"] == 0 and r["start"] == -0.5
    assert r["players"][ME] == {"name": "Me", "team": "CT", "me": True} and r["players"][FOE]["team"] == "T"
    assert r["tracks"][FOE][0] == [-0.5, 12.7, -0.0, 0.9144, -180.0, -0.0, 0]
    assert r["tracks"][ME][0][3] == round(27 * 0.0254, 4)  # ducked capsule centre
    assert r["shots"][1] == [round(38 / 64, 3), ME, 0.0, -0.0, 1.1684, -0.0, 0.5, -0.0, -0.5, True, "AK-47", True]
    assert [s[9] for s in r["shots"]] == [False, True, False]
    assert r["kills"] == [{"t": 0.625, "killer": ME, "victim": FOE, "weapon": "ak47", "callout": "TopofMid"}]
