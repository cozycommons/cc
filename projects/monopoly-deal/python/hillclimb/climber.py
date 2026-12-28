"""Hill climb in three stages: single ideas, three lineages, then comeback weights.

A change is kept only after it wins twice on different deals. Every few kept changes the bot also
has to hold its ground against a frozen pool, so it cannot drift by beating only its last self.
"""

from __future__ import annotations

import math
import random
from typing import Dict, List, Optional, Sequence

from .profiles import (
    ARCHETYPES, LEVELS, LINEAGES, PLAY_DOWN, STRUCTURAL_NEUTRAL, UNCONSTRAINED, WAIT_AMBUSH, Format, Profile,
    candidates, changes, climb_moves, for_table, ideas, max_candidates, normalize, salvage_moves, untuned,
    with_idea,
)
from .study import (
    CommandFailed, Lab, Result, Workdir, append_jsonl, derive_seed, games, read_json, read_jsonl, signature,
    write_json,
)

IDEA_BATCH = 5
# Room for the confirming runs and pool checks on top of the screens in a lineage's budget.
CONFIRM_ALLOWANCE = 1.25
# A pool check rejects when the bot's results against the pool fall by more than this many errors.
POOL_DROP = 1.0
MEMBER_DROP = 2.0


def show(r: Result) -> str:
    text = f"{r.gain:+.2f}±{1.96 * r.se:.2f}"
    return text if r.comeback is None else f"{text} (comeback {r.comeback:+.2f}±{1.96 * (r.comeback_se or 0):.2f})"


# Stage 1 ---------------------------------------------------------------------------------------


def run_ideas(lab: Lab, fmt: Format) -> None:
    """Screens each idea alone against the shipped weights, then stacks the ones that win."""
    done_path = lab.champion("stage1", fmt)
    if done_path.exists():
        return
    base = normalize(for_table(fmt))
    log = lab.log_file("ideas")
    pool = ideas(fmt, base)
    deals = lab.scale.ideas[fmt.players]
    results = {r["idea"]: r for r in read_jsonl(log) if r["format"] == fmt.key}
    names = list(pool)
    for start in range(0, len(names), IDEA_BATCH):
        batch = names[start:start + IDEA_BATCH]
        if all(n in results for n in batch):
            continue
        seed = derive_seed(lab.seed, fmt.key, "ideas", start)
        tests = lab.challenge(fmt, base, [with_idea(base, pool[n]) for n in batch], deals, seed)
        rows = [{"format": fmt.key, "idea": n, **t.record()} for n, t in zip(batch, tests)]
        append_jsonl(log, rows)
        results.update({r["idea"]: r for r in rows})
        lab.log(f"ideas {fmt.key} " + ", ".join(f"{n} {show(t)}" for n, t in zip(batch, tests)))

    z = lab.scale.z
    winners = sorted((n for n in names if results[n]["gain"] > z * results[n]["se"]),
                     key=lambda n: -results[n]["gain"])
    path = lab.state("pick", fmt)
    state = read_json(path, {"cur": base, "tried": [], "kept": []})
    for name in winners:
        if name in state["tried"]:
            continue
        new = with_idea(state["cur"], pool[name])
        if new != state["cur"]:
            seed = derive_seed(lab.seed, fmt.key, "pick", name)
            test = lab.challenge(fmt, state["cur"], [new], 2 * deals, seed)[0]
            kept = test.wins(z)
            append_jsonl(lab.log_file("picks"), [{"format": fmt.key, "idea": name, "kept": kept, **test.record()}])
            lab.log(f"pick {fmt.key} {name} {show(test)}{' KEPT' if kept else ''}")
            if kept:
                state["cur"] = new
                state["kept"].append(name)
        state["tried"].append(name)
        write_json(path, state)
    finish(lab, fmt, "stage1", base, state["cur"], {"kept": state["kept"]})


def finish(lab: Lab, fmt: Format, name: str, start: Profile, cur: Profile, extra: Dict,
           experiment: str = "challenge") -> Profile:
    """Measures the result on fresh deals against its start and the untuned bot, then saves it.

    A result that does not beat its start here is dropped in favor of the start.
    """
    deals = 3 * lab.scale.screen[fmt.players]
    vs_start: Optional[Result] = None
    champion = cur
    if cur != start:
        vs_start = lab.challenge(fmt, start, [cur], deals, derive_seed(lab.seed, fmt.key, name, "final"),
                                 experiment=experiment)[0]
        if vs_start.gain <= 0:
            champion = start
    reference = normalize(untuned(fmt))
    vs_untuned: Optional[Result] = None
    if champion != reference:
        vs_untuned = lab.challenge(fmt, reference, [champion], deals,
                                   derive_seed(lab.seed, fmt.key, name, "untuned"))[0]
    append_jsonl(lab.log_file("finals"), [{
        "format": fmt.key, "name": name, "reverted": champion != cur,
        "vs_start": vs_start and vs_start.record(), "vs_untuned": vs_untuned and vs_untuned.record(),
        "changes": changes(start, champion), "start": {k: start[k] for k in changes(start, champion)},
        "signature": signature(champion), **extra,
    }])
    lab.log(f"FINAL {name} {fmt.key} vs start {show(vs_start) if vs_start else 'unchanged'}, "
            f"vs untuned {show(vs_untuned) if vs_untuned else 'unchanged'}"
            f"{' REVERTED' if champion != cur else ''} {changes(start, champion)}")
    write_json(lab.champion(name, fmt), champion)
    return champion


# Climb shared by stages 2 and 3 ----------------------------------------------------------------


def pass_level(number: int) -> int:
    """Coarse, medium, fine, then medium and fine in turn."""
    return number if number < 3 else 1 + (number - 3) % 2


class Climb:
    """One resumable climb. State is saved after each move, and an interrupted move is replayed
    on the same deals because seeds depend only on the saved counter."""

    def __init__(self, lab: Lab, fmt: Format, name: str, lineage: str, start: Profile,
                 anchors: Dict[str, Profile], moves, salvage: bool = False):
        self.lab, self.fmt, self.name, self.lineage = lab, fmt, name, lineage
        self.start, self.moves, self.salvage = start, moves, salvage
        self.anchors = anchors
        self.deals = lab.scale.screen[fmt.players]
        self.path = lab.state(name, fmt)
        self.s = read_json(self.path, {
            "cur": start, "safe": start, "pass": 0, "seen": [], "tests": 0, "games": 0,
            "since_check": 0, "accepted": 0, "rolled_back": 0,
        })

    def budget(self) -> int:
        """Games this climb may play. Depends on the format only, so every lineage gets the same."""
        screens = sum(
            games(self.fmt, self.deals, max_candidates(move))
            for number in range(self.lab.scale.passes) for move in self.pass_moves(number)
        )
        return int(screens * CONFIRM_ALLOWANCE)

    def pass_moves(self, number: int) -> List[str]:
        names = self.moves(self.fmt, pass_level(number))
        blocks = [n for n in names if n.startswith("block:")]
        singles = [n for n in names if not n.startswith("block:")]
        random.Random(derive_seed(self.lab.seed, self.fmt.key, "order", number)).shuffle(singles)
        return (blocks + singles)[::self.lab.scale.thin]

    def test(self, base: Profile, trial: Sequence[Profile], deals: int, experiment: str) -> List[Result]:
        self.s["tests"] += 1
        self.s["games"] += games(self.fmt, deals, len(trial))
        seed = derive_seed(self.lab.seed, self.fmt.key, self.name, self.s["tests"])
        return self.lab.challenge(self.fmt, base, trial, deals, seed, experiment=experiment)

    def score(self, r: Result) -> Optional[float]:
        """How good a passing change is, or None when it fails."""
        z = self.lab.scale.z
        ratio = r.gain / r.se if r.se > 0 else math.copysign(math.inf, r.gain) if r.gain else 0.0
        if r.wins(z):
            return ratio
        if self.salvage and r.gain >= 0 and r.comeback_wins(z):
            return ratio
        return None

    def try_move(self, move: str, level: int) -> None:
        s = self.s
        options = candidates(move, s["cur"], self.lineage, level)
        if not options:
            return
        experiment = "salvage-challenge" if self.salvage else "challenge"
        screens = self.test(s["cur"], options, self.deals, experiment)
        passing = [(score, i) for i, r in enumerate(screens) if (score := self.score(r)) is not None]
        confirm: Optional[Result] = None
        kept = False
        best = max(passing)[1] if passing else None
        if best is not None:
            confirm = self.test(s["cur"], [options[best]], 2 * self.deals, experiment)[0]
            kept = self.score(confirm) is not None
        diffs = [changes(s["cur"], o) for o in options]
        append_jsonl(self.lab.log_file("climb"), [{
            "format": self.fmt.key, "name": self.name, "pass": s["pass"], "level": LEVELS[level], "move": move,
            "candidates": diffs, "screens": [r.record() for r in screens], "best": best,
            "confirm": confirm and confirm.record(), "kept": kept, "games": s["games"],
        }])
        note = f" -> {diffs[best]} confirm {show(confirm)}{' KEPT' if kept else ''}" if confirm else ""
        self.lab.log(f"{self.name} {self.fmt.key} {LEVELS[level]} {move} "
                     f"[{', '.join(show(r) for r in screens)}]{note}")
        if kept:
            s["cur"] = options[best]
            s["accepted"] += 1
            s["since_check"] += 1

    def check_pool(self) -> None:
        """Rolls back to the last safe profile if the bot lost ground against the frozen pool."""
        s = self.s
        if s["since_check"] == 0:
            return
        drops = {}
        for name, anchor in self.anchors.items():
            now, safe = self.test(anchor, [s["cur"], s["safe"]], self.deals, "challenge")
            # Both arms share deals, so adding their variances overstates the error.
            drops[name] = (now.gain - safe.gain, math.hypot(now.se, safe.se))
        mean = sum(d for d, _ in drops.values()) / len(drops)
        se = math.sqrt(sum(e * e for _, e in drops.values())) / len(drops)
        ok = mean >= -POOL_DROP * se and all(d >= -MEMBER_DROP * e for d, e in drops.values())
        append_jsonl(self.lab.log_file("anchors"), [{
            "format": self.fmt.key, "name": self.name, "pass": s["pass"], "mean": mean, "se": se, "ok": ok,
            "members": {k: {"change": d, "se": e} for k, (d, e) in drops.items()},
            "undone": {} if ok else changes(s["safe"], s["cur"]),
        }])
        self.lab.log(f"{self.name} {self.fmt.key} pool check {mean:+.2f}±{1.96 * se:.2f}"
                     f"{'' if ok else ' ROLLED BACK ' + str(changes(s['safe'], s['cur']))}")
        if ok:
            s["safe"] = s["cur"]
        else:
            s["cur"] = s["safe"]
            s["rolled_back"] += s["since_check"]
        s["since_check"] = 0

    def run(self) -> None:
        if self.lab.champion(self.name, self.fmt).exists():
            return
        s, budget = self.s, self.budget()
        while s["games"] < budget:
            level = pass_level(s["pass"])
            for move in self.pass_moves(s["pass"]):
                if move in s["seen"]:
                    continue
                if s["games"] >= budget:
                    break
                self.try_move(move, level)
                s["seen"].append(move)
                if s["since_check"] >= self.lab.scale.anchor_every:
                    self.check_pool()
                write_json(self.path, s)
            else:
                self.check_pool()
                s["pass"] += 1
                s["seen"] = []
                write_json(self.path, s)
        self.check_pool()
        write_json(self.path, s)
        finish(self.lab, self.fmt, self.name, self.start, s["cur"], {
            "games": s["games"], "budget": budget, "accepted": s["accepted"], "rolled_back": s["rolled_back"],
        }, "salvage-challenge" if self.salvage else "challenge")


# Stage 2 ---------------------------------------------------------------------------------------


def load_champion(work: Workdir, name: str, fmt: Format) -> Profile:
    path = work.champion(name, fmt)
    if not path.exists():
        raise CommandFailed(f"no {name} champion for {fmt.key}: run the earlier stages first")
    return read_json(path)


def lineage_seeds(stage1: Profile, fmt: Format) -> Dict[str, Profile]:
    """Starting points. Bug fixes and structural weights carry over, since they are not a style."""
    shared = {k: stage1[k] for k in STRUCTURAL_NEUTRAL}
    return {
        UNCONSTRAINED: stage1,
        PLAY_DOWN: normalize({**ARCHETYPES[PLAY_DOWN](fmt), **shared}, PLAY_DOWN),
        WAIT_AMBUSH: normalize({**ARCHETYPES[WAIT_AMBUSH](fmt), **shared}, WAIT_AMBUSH),
    }


def run_lineages(lab: Lab, fmt: Format) -> None:
    """Climbs the free, play-down and wait lineages with the same budget and the same moves."""
    seeds = lineage_seeds(load_champion(lab, "stage1", fmt), fmt)
    for lineage in LINEAGES:
        rivals = {PLAY_DOWN: [WAIT_AMBUSH], WAIT_AMBUSH: [PLAY_DOWN]}.get(lineage, [PLAY_DOWN, WAIT_AMBUSH])
        anchors = {"untuned": normalize(untuned(fmt)), "stage1": seeds[UNCONSTRAINED],
                   **{f"{r}_seed": seeds[r] for r in rivals}}
        Climb(lab, fmt, lineage, lineage, seeds[lineage], anchors, climb_moves).run()
    crown(lab, fmt)


def crown(lab: Lab, fmt: Format) -> None:
    """Picks the best of the three. A styled bot takes the title only by winning twice."""
    path = lab.champion("best", fmt)
    if path.exists():
        return
    best, source = load_champion(lab, UNCONSTRAINED, fmt), UNCONSTRAINED
    deals = lab.scale.screen[fmt.players]
    for lineage in (PLAY_DOWN, WAIT_AMBUSH):
        rival = load_champion(lab, lineage, fmt)
        if rival == best:
            continue
        tests = []
        for factor in (2, 3):
            seed = derive_seed(lab.seed, fmt.key, "crown", lineage, factor)
            tests.append(lab.challenge(fmt, best, [rival], factor * deals, seed)[0])
            if not tests[-1].wins(lab.scale.z):
                break
        took = len(tests) == 2 and tests[-1].wins(lab.scale.z)
        append_jsonl(lab.log_file("crown"), [{
            "format": fmt.key, "holder": source, "rival": lineage, "took": took, **tests[-1].record(),
        }])
        lab.log(f"crown {fmt.key} {lineage} against {source} {show(tests[-1])}{' TAKES IT' if took else ''}")
        if took:
            best, source = rival, lineage
    write_json(path, best)


# Stage 3 ---------------------------------------------------------------------------------------


def run_salvage(lab: Lab, fmt: Format) -> None:
    """Tunes only the behind, ahead and opening weights of the best bot from stage 2."""
    start = load_champion(lab, "best", fmt)
    anchors = {"untuned": normalize(untuned(fmt)), "stage1": load_champion(lab, "stage1", fmt)}
    if start not in anchors.values():
        anchors["stage2"] = start
    Climb(lab, fmt, "champion", UNCONSTRAINED, start, anchors, salvage_moves, salvage=True).run()
