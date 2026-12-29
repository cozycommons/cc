"""Pair seat-rotated H2H observations by seed. All deltas and intervals are in percentage points."""

from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
from pathlib import Path

from .paired_scale import ARMS, lock, read_lock
from .v2_export import read_weights
from .v2_fleet_export import file_sha256
from .v2_train import composite


def artifacts(plan: dict) -> dict:
    live = Path(plan["live"]["path"])
    if file_sha256(live) != plan["live"]["sha256"]:
        raise ValueError("live weights differ from protocol")
    weights = {"live": {"sha256": plan["live"]["sha256"], "bytes": live.stat().st_size}}
    for arm in ARMS:
        path = Path(plan["commands"][arm]["weights"])
        shape = plan["arms"][arm]
        config, meta, _ = read_weights(path.read_bytes())
        if ((config.hidden, config.num_blocks, config.act_hidden, config.num_players)
                != (shape["hidden"], shape["blocks"], shape["act_hidden"], plan["players"])
                or meta != {"version": 3, "ruleset": plan["ruleset"], "quant": "int8"}
                or path.stat().st_size != shape["int8_bytes"]):
            raise ValueError(f"{arm} requires the locked int8 MDSW3 shape and table")
        weights[arm] = {"sha256": file_sha256(path), "bytes": path.stat().st_size}
    return weights


def seeds(plan: dict) -> range:
    start = plan["h2h"]["seed_start"]
    return range(start, start + plan["h2h"]["deals"])


def collect(args: argparse.Namespace) -> None:
    """Translate the arena's two CSVs and measured browser timing to a single H2H JSON."""
    plan = read_lock(args.protocol)
    result = json.loads(args.timing.read_text(encoding="utf-8"))
    if result["protocol_sha256"] != plan["sha256"]:
        raise ValueError("wrong timing protocol")
    rows = {seed: {"seed": seed} for seed in seeds(plan)}
    for match in ("vs_live", "direct"):
        cmd = plan["commands"][match]
        engines = [cmd[i+1] for i, arg in enumerate(cmd) if arg == "--champ"]
        fields = ("direct",) if match == "direct" else (*ARMS, "search_only")[:len(engines)]
        mapping = dict(zip(engines, fields, strict=True))
        with Path(cmd[-1]).open(encoding="utf-8", newline="") as handle:
            for line in csv.DictReader(handle):
                seed = int(line["seed"])
                key = mapping.get(line["engine"])
                if seed not in rows or key is None or key in rows[seed]:
                    raise ValueError(f"unplanned or duplicate {match} observation")
                rows[seed][key] = float(line["edge"])
    result["deals"] = list(rows.values())
    paired_rows(plan, result)
    lock(args.out, result)


def paired_rows(plan: dict, result: dict) -> dict:
    rows = result["deals"]
    expected = seeds(plan)
    if (len(rows) != len(expected) or any(type(row["seed"]) is not int for row in rows)
            or sorted(row["seed"] for row in rows) != list(expected)):
        raise ValueError("H2H needs each locked deal seed exactly once")
    keys = [*ARMS, "direct"]
    if plan["search"] != plan["live_search"]:
        keys.append("search_only")
    columns = {}
    n = plan["players"]
    for key in keys:
        values = [row.get(key) for row in rows]
        if any(type(v) not in (float, int) or not -1/n <= v <= 1 or abs(v*n - round(v*n)) > 1e-6 for v in values):
            raise ValueError(f"invalid or missing seat-rotated {key} edge")
        columns[key] = values
    return columns


def interval(values: list[float], z: float) -> dict:
    mean = 100 * statistics.fmean(values)
    se = 100 * statistics.stdev(values) / math.sqrt(len(values))
    return {"mean_pp": mean, "se_pp": se, "lower_pp": mean - z*se, "upper_pp": mean + z*se, "z": z}


def adjudicate(plan: dict, scores: dict, h2h: dict, weights: dict) -> dict:
    for source in (scores, h2h):
        if source["protocol_sha256"] != plan["sha256"]:
            raise ValueError("evidence from another protocol")
    if (scores["ruleset"], scores["players"], scores["obs_dim"]) != (plan["ruleset"], plan["players"], 304):
        raise ValueError("wrong scorecard table")
    expected = plan["commands"]["small"]["hyperparameters"]
    if scores["targets"] != {k: expected[k] for k in ("tau", "eb_s2", "prior_mix", "unsearched_floor")}:
        raise ValueError("scorecard targets differ from protocol")
    overall = scores["phases"]["overall"]
    if overall["games"] != plan["dataset"]["split"]["val_games"]:
        raise ValueError("scorecard validation game count differs")
    for key, info in weights.items():
        if info["sha256"] != h2h["weights_sha256"][key] or info["sha256"] != scores["weights"][key]["sha256"]:
            raise ValueError(f"wrong {key} weights")
    timings = h2h["browser_p95_ms"]
    if any(type(timings[k]) not in (float, int) or not 0 < timings[k] < math.inf for k in weights):
        raise ValueError("need positive finite browser p95 milliseconds for each model")
    rule = plan["rule"]
    cols = paired_rows(plan, h2h)
    effects = {key: interval(values, rule["z"] if key in ARMS else 1.96) for key, values in cols.items()}
    effects["parameter_scale"] = interval([a-b for a, b in zip(cols["large"], cols["small"])], 1.96)
    search = cols.get("search_only", [0] * len(cols["small"]))
    effects["small_at_fixed_search"] = interval([a-b for a, b in zip(cols["small"], search)], 1.96)
    candidates = {}
    for arm in ARMS:
        name = scores["weights"][arm]["model"]
        if name != Path(plan["commands"][arm]["weights"]).name:
            raise ValueError(f"wrong scorecard model for {arm}")
        row = overall["models"][name]
        score = composite(row["brier_clean"], row["val_policy_kl"], row["val_regret_pp"], row["ece_clean"])
        if score is None or row["composite"] is None or not math.isclose(score, row["composite"], abs_tol=1e-9):
            raise ValueError(f"missing or inconsistent {arm} composite")
        ratio = timings[arm] / timings["live"]
        failures = []
        if plan["dataset"]["games"] < rule["minimum_games"] or len(cols[arm]) < rule["minimum_deals"]:
            failures.append("rehearsal below the registered game or deal minimum")
        if effects[arm]["lower_pp"] <= rule["lower_pp_strictly_above"]:
            failures.append("adjusted lower bound did not clear zero")
        if weights[arm]["bytes"] > rule["max_int8_bytes"]:
            failures.append("int8 bundle over budget")
        if ratio > rule["max_browser_p95_ratio"]:
            failures.append("browser p95 over budget")
        candidates[arm] = {"composite": score, "p95_ratio": ratio, "failures": failures}
    eligible = [k for k in ARMS if not candidates[k]["failures"]]
    winner = eligible[0] if eligible else None
    if len(eligible) == 2:
        if effects["parameter_scale"]["lower_pp"] > 0:
            winner = "large"
            candidates["small"]["failures"].append("Large cleared the paired tie-break")
        else:
            candidates["large"]["failures"].append("no clear paired advantage over Small")
    for arm, item in candidates.items():
        item["verdict"] = "SHIP" if arm == winner else "SHELVE"
        item["reason"] = ", ".join(item["failures"]) or "cleared the adjusted live interval and browser gates"
        if "budget" in item["reason"]:
            item["retry"] = "Distil to a smaller student and verify both browser gates before a fresh match."
        elif arm != winner:
            item["retry"] = ("Require improved held-out composite and checked logit sharpness on new shards, "
                             "then preregister fresh deal seeds.")
        else:
            item["retry"] = "Retain this baseline and require a new paired win before replacing it."
    return {"verdict": "SHIP" if winner else "SHELVE", "winner": winner, "arms": candidates,
            "effects": effects, "weights": weights, "protocol": plan, "scorecard": scores, "h2h": h2h}


def render(record: dict) -> str:
    plan = record["protocol"]
    lines = [f"# {record['verdict']} {record['winner'] or 'both models'}", "",
             f"{plan['ruleset']} {plan['players']}p, {plan['search']} vs live v1 {plan['live_search']}, "
             f"{plan['dataset']['games']:,} games and {plan['h2h']['deals']:,} paired deals.",
             "", "| Comparison | Edge (pp) | Interval (pp) | CI |", "| --- | ---: | ---: | ---: |"]
    labels = {"small": "Small vs live (data + inputs + any search change)", "large": "Large vs live",
              "parameter_scale": "Large minus Small vs common live opponent", "direct": "Large vs Small head to head",
              "search_only": "v1 search change alone", "small_at_fixed_search": "Small minus v1 at fixed search"}
    for key, edge in record["effects"].items():
        ci = "97.5%" if key in ARMS else "95%"
        lines.append(f"| {labels[key]} | {edge['mean_pp']:+.4f} | "
                     f"[{edge['lower_pp']:+.4f}, {edge['upper_pp']:+.4f}] | {ci} |")
    for name, arm in record["arms"].items():
        model = record["scorecard"]["weights"][name]["model"]
        metrics = record["scorecard"]["phases"]["overall"]["models"][model]
        lines += ["", f"## {name.title()} {arm['verdict']}", "", arm["reason"] + ".", arm["retry"], "",
                  f"Composite {arm['composite']:.6f}, fitted temperature {metrics['policy_temperature']}, "
                  f"mean margin {metrics['logit_margin']}, p95 ratio {arm['p95_ratio']:.3f}, "
                  f"{record['weights'][name]['bytes']:,} bytes.", f"SHA-256 `{record['weights'][name]['sha256']}`"]
    lines += ["", "## Frozen inputs and hyperparameters", "", "```json",
              json.dumps({"dataset": plan["dataset"], "rule": plan["rule"], "live": plan["live"],
                          "training": {k: plan["commands"][k]["hyperparameters"] for k in ARMS}},
                         indent=2), "```", ""]
    return "\n".join(lines)


def evaluate(args: argparse.Namespace) -> dict:
    plan = read_lock(args.protocol)
    scores = json.loads(args.scorecard.read_text(encoding="utf-8"))
    h2h = json.loads(args.h2h.read_text(encoding="utf-8"))
    if "sha256" in h2h:
        h2h = read_lock(args.h2h)
    record = adjudicate(plan, scores, h2h, artifacts(plan))
    report = render(record)
    lock(args.out / "shelf_record.json", record)
    (args.out / "report.md").write_text(report, encoding="utf-8")
    print(report.splitlines()[0])
    return record
