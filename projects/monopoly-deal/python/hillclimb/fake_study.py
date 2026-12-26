#!/usr/bin/env python3
"""Stands in for `md-arena study` with made-up numbers, to test the harness without the binary.

It checks its arguments the way `src/study.rs` does and writes rows with the same fields.
"""

import json
import random
import sys

SCOPES = ("overall", "opening", "behind", "ahead")


def group(rng):
    n = rng.randint(50, 900)
    wins = rng.randint(0, n)
    return {"n": n, "wins": wins, "wr": round(100 * wins / n, 3)}


def scoped(rng, slots):
    return {s: [rng.randint(1, 400) for _ in range(slots)] for s in SCOPES}


def summary(rng, players, deals):
    cuts = [rng.uniform(80, 120) for _ in range(players)]
    return {
        "games": deals, "turns": rng.uniform(15, 30), "turns_se": 0.1, "draws": 0,
        "seat_wins": [round(100 * c / sum(cuts), 2) for c in cuts], "cards_per_turn": rng.uniform(2, 3),
        "cards_kept": rng.uniform(1, 6), "ended_empty": rng.uniform(0, 40), "winner_bank": rng.uniform(5, 20),
        "two_set_reached": 60.0, "two_set_leader_wins": rng.uniform(40, 70),
    }


def load(path):
    with open(path) as f:
        return json.load(f)


def main(argv):
    command, experiment, ruleset, players, deals, _threads, out, *flags = argv
    players, deals = int(players), int(deals)
    assert command == "study" and ruleset in ("classic", "no_mercy") and 2 <= players <= 5 and deals > 0
    assert len(flags) % 2 == 0
    options = dict(zip(flags[::2], flags[1::2]))
    assert set(options) <= {"--profile", "--budget", "--seed", "--without", "--only"}, options
    only = options["--only"].split(",") if "--only" in options else []
    rng = random.Random(f"{options.get('--seed')} {experiment} {ruleset}{players} {options.get('--without')}")
    rows = []

    def emit(name, body, kind=experiment):
        rows.append({"experiment": kind, "ruleset": ruleset, "players": players,
                     "without": options.get("--without", ""), "name": name, **body})

    def gain():
        return {"gain": round(rng.gauss(0.2, 1.2), 3), "se": round(rng.uniform(0.3, 0.8), 3), "deals": deals}

    if experiment == "matrix":
        assert "--profile" not in options and len(only) >= 2
        names = [entry.split("=", 1)[0] for entry in only]
        assert len(set(names)) == len(names)
        for entry in only:
            load(entry.split("=", 1)[1])
        for resident in names:
            for invader in names:
                if invader != resident:
                    body = {"invader": invader, "resident": resident, "wr": 100 / players, **gain()}
                    emit(f"{invader}_vs_{resident}", body, "matrix_invasion")
        for name in names:
            emit(name, {"wr": 100 / players + rng.gauss(0, 3), "se": 1.0, "games": deals * players}, "matrix_mixed")
    else:
        profile = load(options["--profile"])
        if experiment == "format":
            emit("self_play", summary(rng, players, deals))
        elif experiment in ("challenge", "salvage-challenge"):
            assert only
            for path in only:
                body = gain()
                if load(path) == profile:
                    body.update(gain=0.0, se=0.0)
                if experiment == "salvage-challenge":
                    body.update(fork_gain=round(rng.gauss(0.3, 2), 3), fork_se=1.0, base_behind_gain=1.0,
                                base_behind_se=1.0, base_behind_deals=deals, base_comeback_wr=None,
                                cand_comeback_wr=22.5)
                emit(path, body)
        elif experiment == "situations":
            cells = [{"my_sets": i // 3, "max_opp_sets": i % 3, **group(rng)} for i in range(9)]
            cells[8].update(n=0, wins=0, wr=None)
            emit("state_matrix", {"cells": cells})
            emit("salvage_buckets", {"buckets": {b: group(rng) for b in ("all", "has_jsn", "no_jsn", "hand_0_2")}})
            emit("card_usage", {"cards": {c: scoped(rng, 3) for c in ("DealBreaker", "Money(5)", "RainbowWild")}})
            emit("jsn_usage", {"effects": {e: scoped(rng, 2) for e in ("DealBreaker", "DualRent", "Birthday")}})
            emit("first_set_color", {"colors": {c: group(rng) for c in ("Brown", "Utility", "Green")}})
            if ruleset == "no_mercy":
                emit("tough_luck_calls", {"calls": scoped(rng, 3)})
                emit("debt_gifts", {"gifts": {"Money(1)": 40}})
        elif experiment in ("rules", "power"):
            for name in only or ("dump_hand", "salvage_dump_hand"):
                emit(name, gain())
        elif experiment in ("remove-one", "remove-all"):
            for name in only:
                shift = gain()
                emit(name, {"copies": 2, "first_seat_shift": shift["gain"], "first_seat_shift_se": shift["se"],
                            **summary(rng, players, deals)})
        else:
            raise SystemExit(f"unknown experiment {experiment}")
    with open(out, "a") as f:
        f.writelines(json.dumps(row) + "\n" for row in rows)


if __name__ == "__main__":
    main(sys.argv[1:])
