"""Checks the int8 network's win and deal-in odds on deals nobody has used, against base rates from other deals.

python check_odds.py run/best.pt --base val.mjds --fresh fresh.mjds

A Brier score is the mean squared error of a chance. `gain` is how much lower the network's is. Decisions of one deal
hang together, so the interval is computed over deals: 99% for two odds in two modes, with a Bonferroni correction.
"""

import argparse

import torch

from data import load, planes
from export_weights import checkpoint, quantize
from train import base_rates, stage

Z = 3.023

a = argparse.ArgumentParser()
a.add_argument("checkpoint")
a.add_argument("--base", required=True)
a.add_argument("--fresh", required=True)
a = a.parse_args()
net = checkpoint(a.checkpoint)
quantize(net)
base = base_rates(load([a.base], "cpu"))
rows = load([a.fresh], "cpu")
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
        wide = Z * off.square().sum().sqrt() / len(gain)
        print(f"{name} {what}: Brier {ours.mean():.4f}, base rate {plain.mean():.4f}, gain {gain.mean():+.4f} +-{wide:.4f} over {len(deals)} deals")
