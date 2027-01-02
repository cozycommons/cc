"""Checks the int8 network's win and deal-in odds on deals nobody has used, against base rates from training deals.

python check_odds.py run/best.pt --base data/train_0.mjds data/train_1.mjds --fresh fresh.mjds

A Brier score is the mean squared error of a chance. `gain` is how much lower the network's is. Decisions of one deal
hang together, so the interval is computed over deals: 99% for two odds in two modes, with a Bonferroni correction.
The rules are in ARCHITECTURE.md. The exit code is 1 when one of the four fails.
"""

import argparse
import sys

import torch

from data import load, planes
from export_weights import checkpoint, quantize
from train import base_rates, stage

Z = 3.023
DEALS = 1500
# The whole interval of the gain must lie above this. Wins must beat the base rate, deal-ins may not be clearly worse.
FLOOR = {"win": 0.0, "deal_in": -0.002}

a = argparse.ArgumentParser()
a.add_argument("checkpoint")
a.add_argument("--base", nargs="+", required=True)
a.add_argument("--fresh", required=True)
a = a.parse_args()
net = checkpoint(a.checkpoint)
quantize(net)
known = load(a.base, "cpu")
rows = load([a.fresh], "cpu")
assert not set(known["seed"].unique().tolist()) & set(rows["seed"].unique().tolist()), "a deal is in both sets"
assert len(rows["seed"].unique()) == DEALS, f"the check is fixed at {DEALS} deals"
base = base_rates(known)
failed = False
with torch.no_grad():
    parts = ({k: v[i:i + 4096] for k, v in rows.items()} for i in range(0, len(rows["seed"]), 4096))
    odds = torch.cat([net(planes(p), p["globals"])[:, -6:-4] for p in parts]).sigmoid()
for mode, name in enumerate(("Classic", "Casual")):
    here = rows["casual"] == mode
    deals, deal = rows["seed"][here].unique(return_inverse=True)
    for i, what in enumerate(("win", "deal_in")):
        truth = rows[what][here].float()
        ours, plain = (odds[here, i] - truth) ** 2, (base[what][stage(rows)[here]] - truth) ** 2
        gain = plain - ours
        off = torch.zeros(len(deals)).index_add(0, deal, gain - gain.mean())
        wide = Z * (off.square().sum() * len(deals) / (len(deals) - 1)).sqrt() / len(gain)
        good = (gain.mean() - wide).item() > FLOOR[what]
        failed |= not good
        print(f"{name} {what}: Brier {ours.mean():.4f}, base rate {plain.mean():.4f}, gain {gain.mean():+.4f} +-{wide:.4f} over {len(deals)} deals", "ok" if good else "FAILED")
sys.exit(failed)
