"""The battery that turns the climbed bots into advice a player can use.

Every job is one call to the binary. A finished job is recorded with a signature of the profiles
it used, so a rerun skips it and a new champion makes it run again.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Dict, List, NamedTuple, Optional, Tuple

from .climber import load_champion
from .profiles import (
    ARCHETYPES, CLASSIC, NO_MERCY, PLAY_DOWN, STRUCTURAL_NEUTRAL, UNCONSTRAINED, WAIT_AMBUSH, Format, Profile,
    normalize, salvage_desperado,
)
from .study import Lab, append_jsonl, derive_seed, read_jsonl, signature

COLORS = "Brown LightBlue Pink Orange Red Yellow Green DarkBlue Railroad Utility".split()
RENT_PAIRS = ["Brown/LightBlue", "Pink/Orange", "Red/Yellow", "Green/DarkBlue", "Railroad/Utility"]
WILDS = [
    "LightBlue/Brown", "LightBlue/Railroad", "Pink/Orange", "Red/Yellow", "Green/DarkBlue",
    "Green/Railroad", "Railroad/Utility",
]
_SHARED = (
    [f"Property({c})" for c in COLORS] + [f"DualWild({w})" for w in WILDS] + ["RainbowWild"]
    + [f"Money({v})" for v in (1, 2, 3, 4, 5, 10)] + [f"DualRent({p})" for p in RENT_PAIRS]
    + ["WildRent", "DealBreaker", "JustSayNo"]
)
KINDS = {
    CLASSIC: _SHARED + (
        "SlyDeal ForcedDeal DebtCollector ItsMyBirthday PassGo House Hotel DoubleTheRent".split()
    ),
    NO_MERCY: _SHARED + ["Money(15)"] + [f"DualDoubleRent({p})" for p in RENT_PAIRS] + (
        "WildDoubleRent PassGoGoGo GoAgain Shack Yoink ForcedDebt Heist UnfairTrade TaxCollector "
        "MarketCrash SuperSlyDeal Repossession ToughLuck".split()
    ),
}
KEY_KINDS = {
    CLASSIC: "DealBreaker JustSayNo RainbowWild PassGo SlyDeal".split(),
    NO_MERCY: "DealBreaker JustSayNo RainbowWild SuperSlyDeal MarketCrash".split(),
}
STEALS = {
    CLASSIC: ["SlyDeal", "ForcedDeal", "DealBreaker"],
    NO_MERCY: ["SuperSlyDeal", "MarketCrash", "Repossession", "DealBreaker"],
}
DRAWS = {CLASSIC: ["PassGo"], NO_MERCY: ["PassGoGoGo", "GoAgain"]}

CHAMPION = "champion"
MATRIX_NAMES = (
    UNCONSTRAINED, PLAY_DOWN, WAIT_AMBUSH, "cyclone", "banker_fortress", "shark_disruptor", "salvage_desperado",
)
CHUNK = 8


def altered_decks(ruleset: str) -> Dict[str, List[str]]:
    decks = {
        "full deck": [], "no Deal Breaker": ["DealBreaker"], "no steals": STEALS[ruleset],
        "no rent": [k for k in KINDS[ruleset] if "Rent" in k], "no draw cards": DRAWS[ruleset],
    }
    if ruleset == NO_MERCY:
        decks["no Tough Luck"] = ["ToughLuck"]
    return decks


class Job(NamedTuple):
    experiment: str
    label: str
    deals: int
    profile: Optional[Profile]
    names: Tuple[str, ...] = ()
    rival: Optional[Profile] = None
    without: Tuple[str, ...] = ()
    entrants: Tuple[Tuple[str, Profile], ...] = ()

    def key(self, fmt: Format, rules: Tuple[str, ...]) -> str:
        what = [self.experiment, fmt.key, self.label, self.deals, self.names, self.without]
        extra = rules if self.experiment == "rules" else ()
        return signature([what, self.profile, self.rival, self.entrants, extra])


def rule_names(source: Optional[Path]) -> Tuple[str, ...]:
    """Rule names from `study.rs`, which lets a long run be split up. Empty runs them all at once."""
    if source is None or not source.is_file():
        return ()
    match = re.search(r"pub const RULES:.*?=\s*\[(.*?)\n\];", source.read_text(), re.DOTALL)
    return tuple(re.findall(r'\(\s*"(\w+)"', match.group(1))) if match else ()


def chunks(names) -> List[Tuple[str, ...]]:
    return [tuple(names[i:i + CHUNK]) for i in range(0, len(names), CHUNK)]


def jobs(lab: Lab, fmt: Format, rules: Tuple[str, ...]) -> List[Job]:
    scale, p = lab.scale, fmt.players
    champion = load_champion(lab, CHAMPION, fmt)
    play = load_champion(lab, PLAY_DOWN, fmt)
    wait = load_champion(lab, WAIT_AMBUSH, fmt)
    styles = ((CHAMPION, champion), (PLAY_DOWN, play), (WAIT_AMBUSH, wait))

    out = [Job("format", label, scale.self_play, bot) for label, bot in styles]
    out += [Job("situations", label, scale.self_play, bot) for label, bot in styles]
    out += [Job("rules", CHAMPION, scale.rules[p], champion, names) for names in chunks(rules) or [()]]
    for deck, without in altered_decks(fmt.ruleset).items():
        out.append(Job("fair", f"{deck}|wait_among_players", scale.fair[p], play, rival=wait, without=tuple(without)))
        out.append(Job("fair", f"{deck}|player_among_waiters", scale.fair[p], wait, rival=play, without=tuple(without)))

    # Bug fixes and structural weights go to every entrant, so the matrix compares styles only.
    shared = {k: champion[k] for k in STRUCTURAL_NEUTRAL}
    entrants = {UNCONSTRAINED: champion, PLAY_DOWN: play, WAIT_AMBUSH: wait}
    for name in MATRIX_NAMES:
        if name == "salvage_desperado":
            entrants[name] = salvage_desperado(fmt, champion)
        elif name not in entrants:
            entrants[name] = normalize({**ARCHETYPES[name](fmt), **shared})
    out.append(Job("matrix", "gauntlet", scale.matrix[p], None, entrants=tuple(entrants.items())))

    kinds = KINDS[fmt.ruleset]
    out += [Job("power", CHAMPION, scale.power[p], champion, names) for names in chunks(kinds)]
    out += [Job("remove-all", CHAMPION, scale.remove_all, champion, names) for names in chunks(kinds)]
    out.append(Job("remove-one", CHAMPION, scale.remove_one, champion, tuple(KEY_KINDS[fmt.ruleset])))
    return out


def run_job(lab: Lab, fmt: Format, job: Job) -> List[Dict]:
    if job.experiment == "fair":
        # Both directions of a deck get their own deals. At two players they mirror each other,
        # so shared deals would only repeat the same number.
        seed = derive_seed(lab.seed, fmt.key, "fair", job.label)
        test = lab.challenge(fmt, job.profile, [job.rival], job.deals, seed, job.without)[0]
        deck, direction = job.label.split("|")
        return [{"deck": deck, "direction": direction, **test.record()}]
    # One seed per experiment, so chunks and profiles are compared on the same deals.
    seed = derive_seed(lab.seed, fmt.key, job.experiment)
    if job.experiment == "matrix":
        only = ",".join(f"{name}={lab.write_profile('m_' + name, bot)}" for name, bot in job.entrants)
        return lab.run("matrix", fmt, job.deals, seed, only=only)
    return lab.run(job.experiment, fmt, job.deals, seed, lab.write_profile("suite", job.profile),
                   ",".join(job.names) or None)


def run_suite(lab: Lab, fmt: Format, rules_source: Optional[Path]) -> None:
    rules = rule_names(rules_source)
    log = lab.log_file("suite")
    done = {row["job"] for row in read_jsonl(log)}
    todo = jobs(lab, fmt, rules)
    for number, job in enumerate(todo, 1):
        key = job.key(fmt, rules)
        if key in done:
            continue
        lab.log(f"suite {fmt.key} {number}/{len(todo)} {job.experiment} {job.label} x{job.deals}")
        rows = run_job(lab, fmt, job)
        missing = set(job.names) - {row.get("name") for row in rows}
        if missing:
            lab.log(f"  no rows for {', '.join(sorted(missing))}")
        bots = signature([job.profile, job.rival, job.entrants])
        # One record per job, so a crash can never leave half of one behind.
        append_jsonl(log, [{
            "job": key, "experiment": job.experiment, "format": fmt.key, "label": job.label, "bots": bots,
            "deals": job.deals, "rows": rows,
        }])

