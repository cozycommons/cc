"""Tests strategy forks on positions written by `md-arena mine-alpha --forks`.

A fork is two kinds of move that are both legal in one position. Which two moves are compared is fixed by the
engine's rating before any game is played out, and each game counts once per fork.

    pick      scouted positions -> the positions and options to play out
    discover  played out positions -> one row per fork
    lock      discover's rows -> the few forks and directions to confirm
    confirm   fresh positions and a lock -> the verdicts
    replays   confirmed positions -> positions for the Playbook, judged on worlds that did not choose them
"""

import json
import math
import random
import re
import sys
from collections import namedtuple
from statistics import NormalDist

DISCOVERY = range(710_000, 720_000)
FRESH = range(720_000, 800_000)
Z99 = NormalDist().inv_cdf(0.995)
TWO_CARD = {"Brown", "DarkBlue", "Utility"}
PROPERTY_VALUE = {"Brown": 1, "LightBlue": 1, "Pink": 2, "Orange": 2, "Red": 3, "Yellow": 3, "Green": 4,
                  "DarkBlue": 4, "Railroad": 2, "Utility": 2}
WILD_VALUE = {"LightBlue/Brown Wild": 1, "Brown/LightBlue Wild": 1, "Pink/Orange Wild": 2, "Red/Yellow Wild": 3,
              "Railroad/Utility Wild": 2, "Rainbow Wild": 0}
# What the No Mercy action cards are worth in the bank. Two-color rents are worth $1M.
ACTION_VALUE = {"Deal Breaker": 3, "Just Say No": 4, "Pass Go Go Go": 1, "Go Again": 1, "Shack": 3, "Yoink!": 2, "Forced Debt": 2,
                "Heist": 4, "Unfair Trade": 4, "Tax Collector": 5, "Market Crash": 4, "Super Sly Deal": 3, "Repossession": 5,
                "Tough Luck": 5, "Wild Rent": 3, "Wild 2x Rent": 3}
SWEEPS = {"Repossession", "Market Crash", "Super Sly Deal"}
BOMBS = SWEEPS | {"Deal Breaker"}
ATTACKS = BOMBS | {"Yoink!", "Unfair Trade", "Tax Collector", "Heist"}
TAKES_PROPERTY = {"Repossession", "Deal Breaker", "Sly Deal", "Forced Deal"}
TAKES_CASH = {"Yoink!", "Debt Collector", "Wild Rent"}
LAYS = {"finish a set", "lay a wild", "open a new color", "grow a set"}


def card_value(name):
    """What a table property is worth in a payment."""
    if name.endswith(" Property"):
        return PROPERTY_VALUE[name.removesuffix(" Property")]
    return WILD_VALUE.get(name, 4)


def bill_value(name):
    """What a banked card pays in No Mercy."""
    money = re.match(r"\$(\d+)M Cash", name)
    return int(money.group(1)) if money else ACTION_VALUE.get(name, 1)


class Spot:
    """One position, seen by the player deciding."""

    def __init__(self, row):
        self.row = row
        p = row["position"]
        self.seat, self.hand, self.plays, self.owed = row["seat"], p["hand"], p["plays_left"], p["owed"]
        self.seats = p["seats"]
        self.me = self.seats[self.seat]
        self.rivals = {i: s for i, s in enumerate(self.seats) if i != self.seat}
        self.full = self.me["full_sets"]
        self.effect = row["effect"] or {}
        self.name = self.effect.get("name", "")
        self.amount = self.effect.get("amount", 0)

    @property
    def payable(self):
        held = sum(card_value(c) for s in self.me["sets"] for c in s["cards"])
        return self.me["bank"] + held + 3 * sum(len(s["buildings"]) for s in self.me["sets"])

    def defending(self):
        return self.row["topic"] == "jsn" and self.effect["defender"] == self.seat

    def bills(self):
        return [bill_value(c) for c in self.me["bank_cards"]]


def paid(act):
    return int(re.search(r"\(\$(\d+)M\)", act["label"]).group(1))


def creditor(spot, act):
    seat = re.search(r" to (You|Seat (\d+)) \(settle", act["label"])
    return spot.seats[int(seat.group(2) or 0)]


def colors(seat):
    return {s["color"] for s in seat["sets"]}


def cash(act):
    return int(act["card"][1:].split("M")[0]) if re.match(r"\$\d+M Cash", act["card"] or "") else None


def gives(test):
    return lambda s, a: a["class"] == "settle a debt" and test(s, a)


def small_bill(s, a):
    return a["class"] == "settle a debt" and (cash(a) or 99) <= 3


def dead_rent(s, a):
    pair = re.match(r"(\w+)/(\w+) (?:2x )?Rent$", a["card"])
    return bool(pair) and not colors(creditor(s, a)) & set(pair.groups())


def dead_breaker(s, a):
    lender = creditor(s, a)
    return a["card"] == "Deal Breaker" and all(p is lender or p["full_sets"] == 0 for p in s.seats)


def stray_property(s, a):
    color = (a["card"] or "").removesuffix(" Property")
    return a["card"] != color and color not in colors(creditor(s, a)) | colors(s.me)


def refuse(s, a):
    return a["class"] == "say no"


def allow(s, a):
    return a["class"] == "let it through"


def plays(names, classes_not=("bank an action card",)):
    return lambda s, a: a["card"] in names and a["class"] not in classes_not


def banks(names):
    return lambda s, a: a["card"] in names and a["class"] == "bank an action card"


def quiet(s, a):
    """Anything that keeps the attack cards and Go Again in hand, except moving a wild."""
    return a["card"] not in ATTACKS | {"Tough Luck", "Go Again"} and not a["targets"] and a["class"] != "move a wild"


def hits(names, leader):
    def test(s, a):
        if a["card"] not in names or len(a["targets"]) != 1:
            return False
        return (s.seats[a["targets"][0]]["full_sets"] >= 2) == leader

    return test


def one_leader(s):
    return len(s.rivals) > 1 and s.full < 2 and sum(r["full_sets"] >= 2 for r in s.rivals.values()) == 1


def exact_total(values, owed):
    """The least the given bills can pay while covering `owed`."""
    totals = {0}
    for v in values:
        totals |= {t + v for t in totals}
    return min((t for t in totals if t >= owed), default=None)


def small_bills_cheaper(s):
    covering = [v for v in s.bills() if v >= s.owed]
    exact = exact_total([v for v in s.bills() if v < s.owed], s.owed)
    return bool(covering) and exact is not None and exact < min(covering)


def covers(s, a):
    return a["class"] == "pay cash" and paid(a) >= s.owed


# `a` and `b` are the two sides. Neither is assumed to be right: discovery picks the direction, then it is locked.
Fork = namedtuple("Fork", "id edition topic claim a b when", defaults=[lambda s: True])
NM, CL, BOTH = ("no_mercy",), ("classic",), ("no_mercy", "classic")
FORKS = [
    Fork("D1", NM, "settle", "settle with a rent card the creditor cannot use, not a $1M to $3M bill", gives(dead_rent), small_bill),
    Fork("D2", NM, "settle", "settle with a Deal Breaker nobody can be hit with, not a $1M to $3M bill", gives(dead_breaker), small_bill),
    Fork("D3", NM, "settle", "settle with a property neither of you collects, not a $1M to $3M bill", gives(stray_property), small_bill),
    Fork("D4", NM, "settle", "settle with Go Again (the creditor can only bank it), not a $1M to $3M bill",
         gives(lambda s, a: a["card"] == "Go Again"), small_bill),
    Fork("D5", NM, "settle", "with no small bill, settle with Just Say No (the creditor can only bank it), not an attack card",
         gives(lambda s, a: a["card"] == "Just Say No"), gives(lambda s, a: a["card"] in ATTACKS),
         lambda s: not any(re.match(r"\$[123]M Cash", c) for c in s.hand)),
    Fork("J1", NM, "jsn", "say no to a Tough Luck that names Action", refuse, allow,
         lambda s: s.defending() and s.name == "Tough Luck (Action)"),
    Fork("J2", NM, "jsn", "say no to a charge you cannot pay in full", refuse, allow,
         lambda s: s.defending() and s.amount > s.payable),
    Fork("J3", NM, "jsn", "say no to a charge of $5M or less that your bank covers", refuse, allow,
         lambda s: s.defending() and 0 < s.amount <= min(5, s.me["bank"])),
    Fork("J4", NM, "jsn", "say no to a charge of $6M or more that your bank covers", refuse, allow,
         lambda s: s.defending() and 6 <= s.amount <= s.me["bank"]),
    Fork("J5", NM, "jsn", "with no full set, say no to a sweep", refuse, allow,
         lambda s: s.defending() and s.full == 0 and s.name.startswith(tuple(SWEEPS))),
    Fork("J6", NM, "jsn", "with $10M or more banked, say no to Unfair Trade or Tax Collector", refuse, allow,
         lambda s: s.defending() and s.me["bank"] >= 10 and s.name.startswith(("Unfair Trade", "Tax Collector"))),
    Fork("J7", NM, "jsn", "with two full sets, say no to anything but a charge your bank covers", refuse, allow,
         lambda s: s.defending() and s.full == 2 and not 0 < s.amount <= s.me["bank"]),
    Fork("J8", NM, "counter", "answer a Just Say No to force your own sweep or Deal Breaker through", refuse, allow,
         lambda s: s.effect["attacker"] == s.seat and s.effect["stack"] % 2 == 1 and s.name.startswith(tuple(BOMBS))),
    Fork("A1", NM, "main", "play Tough Luck before your other attack", plays({"Tough Luck"}), plays(ATTACKS), lambda s: s.plays >= 2),
    Fork("A2", NM, "main", "on your last play, fire a sweep instead of keeping it", plays(SWEEPS), quiet, lambda s: s.plays == 1),
    Fork("A3", NM, "main", "holding Just Say No with two plays left, fire a sweep or Deal Breaker before anything else",
         plays(BOMBS), quiet, lambda s: s.plays == 2 and "Just Say No" in s.hand),
    Fork("A4", NM, "main", "on your last play, use Go Again instead of keeping it",
         plays({"Go Again"}), quiet, lambda s: s.plays == 1),
    Fork("A5", NM, "main", "swap banks with a rival who has $5M or more on you, instead of banking Unfair Trade",
         lambda s, a: a["class"] == "swap banks" and s.seats[a["targets"][0]]["bank"] >= s.me["bank"] + 5, banks({"Unfair Trade"})),
    Fork("A6", NM, "main", "play Tax Collector instead of banking it", plays({"Tax Collector"}), banks({"Tax Collector"})),
    Fork("P1", NM, "pay", "cover the bill with one big bill although small ones would cost less", covers,
         lambda s, a: a["class"] == "pay cash" and paid(a) < s.owed, small_bills_cheaper),
    Fork("P2", NM, "pay", "give up a Shack that covers the bill, not cash that does",
         lambda s, a: a["class"] == "give up a building" and paid(a) >= s.owed, covers),
    Fork("P3", NM, "pay", "give up a lone property that covers the bill, not cash that does",
         lambda s, a: a["class"] == "give up a lone property" and paid(a) >= s.owed, covers),
    Fork("T1", BOTH, "main", "take property from the only rival with two sets, not from another rival",
         hits(TAKES_PROPERTY, True), hits(TAKES_PROPERTY, False), one_leader),
    Fork("T2", BOTH, "main", "take cash from the only rival with two sets, not from another rival",
         hits(TAKES_CASH, True), hits(TAKES_CASH, False), one_leader),
    Fork("T3", BOTH, "main", "attack the only rival with two sets instead of laying property",
         hits(TAKES_PROPERTY | TAKES_CASH, True), lambda s, a: a["class"] in LAYS, one_leader),
    Fork("C1", CL, "jsn", "with at most one set, say no to a Sly Deal or Forced Deal", refuse, allow,
         lambda s: s.defending() and s.full <= 1 and s.name.startswith(("Sly Deal", "Forced Deal"))),
    Fork("C2", CL, "main", "double the rent now instead of charging it plain",
         lambda s, a: a["class"] == "charge doubled rent", lambda s, a: a["class"] == "charge rent"),
    Fork("C3", CL, "main", "open the turn with Pass Go, not a property",
         plays({"Pass Go"}), lambda s, a: a["class"] in LAYS, lambda s: s.plays == 3),
    Fork("C4", CL, "main", "build a House instead of banking it", plays({"House"}), banks({"House"})),
]
BY_ID = {f.id: f for f in FORKS}


def sides(fork, row):
    """Indices of the engine's top rated move on each side, or None where the fork does not arise."""
    if row["topic"] != fork.topic or row["ruleset"] not in fork.edition:
        return None
    spot = Spot(row)
    if not fork.when(spot):
        return None
    found = [next((i for i, act in enumerate(row["acts"]) if side(spot, act)), None) for side in (fork.a, fork.b)]
    return None if None in found or found[0] == found[1] else found


def rows(paths):
    for path in paths:
        with open(path) as f:
            for line in f:
                yield json.loads(line)


def table(row):
    return row["ruleset"], row["players"], row["seed"]


def one_per_game(paths, forks):
    """One position per fork and game, picked at random without looking at any result."""
    kept = {}
    for row in rows(paths):
        for fork in forks:
            if found := sides(fork, row):
                draw = random.Random(f"{fork.id} {table(row)} {row['ply']}").random()
                key = (fork.id, *table(row))
                if key not in kept or draw < kept[key][0]:
                    kept[key] = (draw, row, found)
    return kept


def lift(row, a, b, start=0):
    wins = [[int(w) for w in row["acts"][i]["wins"][start:]] for i in (a, b)]
    return (sum(wins[0]) - sum(wins[1])) / len(wins[0])


def interval(values, z):
    n = len(values)
    mean = sum(values) / n
    half = z * math.sqrt(sum((v - mean) ** 2 for v in values) / (n * (n - 1))) if n > 1 else math.inf
    return mean, mean - half, mean + half


def measure(paths, forks):
    """Per fork and game: the lift of side a over side b, its format, the player's full sets and whether the engine chose a."""
    out = {f.id: [] for f in forks}
    for key, (_, row, (a, b)) in one_per_game(paths, forks).items():
        sets = Spot(row).full
        chosen = row["acts"][a]["debug"] == row["played"]
        out[key[0]].append((lift(row, a, b), f"{row['ruleset']} {row['players']}P", f"{sets} full set{'s' * (sets != 1)}", chosen))
    return out


def show(mean, low, high):
    return f"{100 * mean:+.2f} [{100 * low:+.2f}, {100 * high:+.2f}]"


def check_seeds(paths, allowed):
    for row in rows(paths):
        if row["seed"] not in allowed:
            sys.exit(f"seed {row['seed']} is outside {allowed.start} to {allowed.stop - 1}")


def discover(paths, allowed=DISCOVERY):
    check_seeds(paths, allowed)
    found = {}
    print("| Fork | Side a against side b | Games | Lift, pp [99% CI] | Engine chose a |\n|---|---|---:|---:|---:|")
    for fork, values in ((BY_ID[k], v) for k, v in measure(paths, FORKS).items()):
        if len(values) < 2:
            print(f"| {fork.id} | {fork.claim} | {len(values)} | too few | |")
            continue
        stats = interval([v[0] for v in values], Z99)
        found[fork.id] = {"games": len(values), "stats": stats}
        print(f"| {fork.id} | {fork.claim} | {len(values)} | {show(*stats)} | {sum(v[3] for v in values) / len(values):.0%} |")
    return found


def lock(paths, out, most=10, least_games=200):
    """Keeps the forks whose 99% interval clears zero, strongest first, with their direction."""
    found = discover(paths)
    enough = {k: f["stats"] for k, f in found.items() if f["games"] >= least_games}
    margin = {k: abs(mean) / (high - mean) for k, (mean, _, high) in enough.items() if high > mean}
    chosen = [k for k in sorted(margin, key=margin.get, reverse=True) if margin[k] > 1][:most]
    with open(out, "x") as f:
        json.dump({k: {"follow": "a" if found[k]["stats"][0] > 0 else "b", **found[k]} for k in chosen}, f, indent=1)


def confirm(paths, lock_file):
    """A fork passes if its 99% interval stays above zero in the locked direction."""
    check_seeds(paths, FRESH)
    with open(lock_file) as f:
        locked = json.load(f)
    got = measure(paths, [BY_ID[k] for k in locked])
    print("| Fork | Follow | Games | Lift, pp [99% CI] | Splits, pp [95% CI] | Verdict |\n|---|---|---:|---:|---|---|")
    for key, choice in locked.items():
        sign = 1 if choice["follow"] == "a" else -1
        values = [(sign * v, where, sets) for v, where, sets, _ in got[key]]
        if len(values) < 2:
            print(f"| {key} | {choice['follow']} | {len(values)} | too few | | not confirmed |")
            continue
        stats = interval([v[0] for v in values], Z99)
        split = []
        for where in sorted({w for v in values for w in v[1:]}):
            part = [v[0] for v in values if where in v[1:]]
            if len(part) > 1:
                split.append(f"{where} {show(*interval(part, 1.96))}, n={len(part)}")
        verdict = "confirmed" if stats[1] > 0 else "not confirmed"
        print(f"| {key} | {choice['follow']} | {len(values)} | {show(*stats)} | {'; '.join(split)} | {verdict} |")


def pick(paths, only_lock=None):
    """Prints `seed ply option option` for every fork in the scouted positions."""
    forks = FORKS
    if only_lock:
        with open(only_lock) as f:
            forks = [BY_ID[k] for k in json.load(f)]
    wanted = {}
    for _, row, found in one_per_game(paths, forks).values():
        wanted.setdefault((row["seed"], row["ply"]), set()).update(found)
    for (seed, ply), options in sorted(wanted.items()):
        print(seed, ply, *sorted(options))


def replays(paths, lock_file, split=64):
    """The widest gap per fork in the first worlds, reported on the worlds after `split`."""
    with open(lock_file) as f:
        locked = json.load(f)
    best = {}
    for (key, *_), (_, row, (a, b)) in one_per_game(paths, [BY_ID[k] for k in locked]).items():
        if locked[key]["follow"] == "b":
            a, b = b, a
        if len(row["acts"][a]["wins"]) <= split:
            sys.exit(f"replays need more than {split} worlds")
        chosen_on = sum((x == "1") - (y == "1") for x, y in zip(row["acts"][a]["wins"][:split], row["acts"][b]["wins"]))
        if key not in best or chosen_on > best[key][0]:
            best[key] = (chosen_on, row, a, b)
    for key, (_, row, a, b) in best.items():
        rate = [sum(map(int, row["acts"][i]["wins"][split:])) / len(row["acts"][i]["wins"][split:]) for i in (a, b)]
        print(json.dumps({"fork": key, "ruleset": row["ruleset"], "players": row["players"], "seed": row["seed"], "ply": row["ply"],
                          "better": row["acts"][a]["label"], "worse": row["acts"][b]["label"], "better_wins": rate[0],
                          "worse_wins": rate[1], "worlds": len(row["acts"][a]["wins"]) - split, "position": row["position"]}))


if __name__ == "__main__":
    command, *args = sys.argv[1:] or ["help"]
    if command == "pick" and args[:1] == ["--lock"]:
        pick(args[2:], args[1])
    elif command in ("pick", "discover"):
        {"pick": pick, "discover": discover}[command](args)
    elif command in ("lock", "confirm", "replays"):
        if command == "lock":
            lock(args[1:], args[0])
        else:
            {"confirm": confirm, "replays": replays}[command](args[1:], args[0])
    else:
        sys.exit(__doc__)
