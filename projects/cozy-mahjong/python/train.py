"""Trains the network on exported decisions. Stops after --minutes and resumes from the run folder.

python train.py run --train gen0_*.mjds --val val.mjds --steps 30000 --minutes 18
"""

import argparse
import glob
import json
import os
import time

import torch
import torch.nn.functional as F

from data import ACTIONS, load
from model import Net

UNIT = (8.0, 16.0)  # chips of a standard win, Classic and Casual, as `unit` in src/net.rs


def unpack(out, batch):
    """Scores in standard wins: what the planner expects plus the network's correction."""
    unit = torch.tensor(UNIT, device=out.device)[batch["casual"].long()]
    legal = batch["legal"].long()
    real = legal < ACTIONS
    labeled = ~batch["gain"][:, 0].isnan()
    correction = out[:, :ACTIONS].float().gather(1, legal.clamp(max=ACTIONS - 1))
    planned = batch["planned"].nan_to_num(0) / unit[:, None]
    return (planned + correction).masked_fill(~real, -1e9), planned, real, labeled, unit, out[:, ACTIONS:].float()


def losses(out, batch, floor):
    scores, planned, real, labeled, unit, rest = unpack(out, batch)
    # Every action is measured against the planner's favorite in the same worlds, so compare the scores the same way.
    lead = planned.masked_fill(~real, -1e9).argmax(1, keepdim=True)
    gain = batch["gain"].nan_to_num(0) / unit[:, None]
    error = batch["error"].nan_to_num(1e3) / unit[:, None]
    others = (real & labeled[:, None]).scatter(1, lead, False)
    # Noisy labels count less. The floor keeps a few quiet ones from taking over.
    weight = others / (error**2 + floor**2)
    miss = scores - scores.gather(1, lead) - gain
    policy = (weight * miss.masked_fill(~others, 0) ** 2).sum() / weight.sum().clamp(min=1e-9)
    odds = F.binary_cross_entropy_with_logits
    win, deal_in = odds(rest[:, 0], batch["win"].float()), odds(rest[:, 1], batch["deal_in"].float())
    value = F.huber_loss(rest[:, 2], batch["chips"] / unit)
    ready = odds(rest[:, 3:], batch["ready"].float())
    return policy + 0.1 * (0.3 * win + 0.3 * deal_in + 0.1 * value + 0.2 * ready), policy


@torch.no_grad()
def evaluate(net, val, floor, base):
    """`gain` is what the network's choices add to the planner's per decision, in chips. Its choices never saw these
    playouts, so the average is fair. `gain_low` is two standard errors below."""
    outs = torch.cat([net(val["planes"][i:i + 4096], val["globals"][i:i + 4096]) for i in range(0, len(val["planes"]), 4096)])
    scores, _, _, labeled, _, rest = unpack(outs, val)
    gain = val["gain"].gather(1, scores.argmax(1, keepdim=True))[:, 0]
    report = {"fit": losses(outs, val, floor)[1].item()}
    for mode, name in enumerate(("classic", "casual")):
        g = gain[labeled & (val["casual"] == mode)]
        report[f"{name}_gain"] = g.mean().item()
        report[f"{name}_gain_low"] = (g.mean() - 2 * g.std() / len(g) ** 0.5).item()
        report[f"{name}_changed"] = (g != 0).float().mean().item()
    for i, name in enumerate(("win", "deal_in")):
        truth = val[name].float()
        report[f"{name}_brier"] = (rest[:, i].sigmoid() - truth).square().mean().item()
        report[f"{name}_base"] = (base[name][val["casual"].long(), val["wall"].long() // 8] - truth).square().mean().item()
    return report


def base_rates(train):
    """How often each result follows, by mode and stage of the hand. The network must beat this."""
    cell = train["casual"].long() * 32 + train["wall"].long() // 8
    count = torch.bincount(cell, minlength=64).clamp(min=1)
    return {k: (torch.bincount(cell, weights=train[k].float(), minlength=64) / count).view(2, 32) for k in ("win", "deal_in")}


def main():
    a = argparse.ArgumentParser()
    a.add_argument("run")
    a.add_argument("--train", nargs="+", required=True)
    a.add_argument("--val", required=True)
    a.add_argument("--width", type=int, default=96)
    a.add_argument("--depth", type=int, default=6)
    a.add_argument("--steps", type=int, default=30000)
    a.add_argument("--batch", type=int, default=2048)
    a.add_argument("--lr", type=float, default=1.5e-3)
    a.add_argument("--floor", type=float, default=0.15, help="smallest label error that still earns more weight")
    a.add_argument("--minutes", type=float, default=18)
    a.add_argument("--start", help="checkpoint of an earlier generation")
    a.add_argument("--player", default="", help="stop as soon as this file appears")
    a = a.parse_args()
    clock = time.time()
    torch.manual_seed(0)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    os.makedirs(a.run, exist_ok=True)
    train = load(sorted(p for g in a.train for p in glob.glob(g)), device)
    val = load([a.val], device)
    assert not set(train["seed"].unique().tolist()) & set(val["seed"].unique().tolist()), "a deal is in both sets"
    base = base_rates(train)
    net = Net(a.width, a.depth).to(device)
    ema = Net(a.width, a.depth).to(device)
    if a.start:
        net.load_state_dict(torch.load(a.start, map_location=device, weights_only=True)["ema"])
    ema.load_state_dict(net.state_dict())
    opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=0.01)
    step, best = 0, float("inf")
    last = os.path.join(a.run, "last.pt")
    if os.path.exists(last):
        saved = torch.load(last, map_location=device, weights_only=True)
        net.load_state_dict(saved["net"])
        ema.load_state_dict(saved["ema"])
        opt.load_state_dict(saved["opt"])
        step, best = saved["step"], saved["best"]
    print(f"{len(train['planes'])} train, {len(val['planes'])} val, {sum(p.numel() for p in net.parameters())} weights, from step {step}", flush=True)

    def save(path):
        torch.save({"net": net.state_dict(), "ema": ema.state_dict(), "opt": opt.state_dict(), "step": step, "best": best, "width": a.width, "depth": a.depth}, path)

    net.train()
    while step < a.steps:
        for group in opt.param_groups:
            warm = min(1.0, (step + 1) / 500)
            group["lr"] = a.lr * warm * (0.02 + 0.98 * 0.5 * (1 + torch.cos(torch.tensor(step / a.steps * 3.14159265)).item()))
        rows = torch.randint(len(train["planes"]), (a.batch,), device=device)
        batch = {k: v[rows] for k, v in train.items()}
        with torch.autocast(device, dtype=torch.bfloat16, enabled=device == "cuda"):
            out = net(batch["planes"], batch["globals"])
        loss, _ = losses(out, batch, a.floor)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        norm = torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        if not torch.isfinite(norm):
            raise SystemExit(f"gradient blew up at step {step}; last good checkpoint is {last}")
        opt.step()
        step += 1
        with torch.no_grad():
            for e, p in zip(ema.parameters(), net.parameters()):
                e.lerp_(p, 0.001 if step > 1000 else 0.02)
        stop = time.time() - clock > 60 * a.minutes or bool(a.player) and step % 50 == 0 and os.path.exists(a.player)
        if step % 1000 == 0 or step == a.steps or stop:
            r = evaluate(ema, val, a.floor, base)
            if r["fit"] < best:
                best = r["fit"]
                save(os.path.join(a.run, "best.pt"))
            save(last)
            line = {"step": step, "loss": round(loss.item(), 4), "norm": round(norm.item(), 3), **{k: round(v, 5) for k, v in r.items()}}
            print(json.dumps(line), flush=True)
            with open(os.path.join(a.run, "log.jsonl"), "a") as f:
                f.write(json.dumps(line) + "\n")
        if stop:
            print("stopped early, run again to continue", flush=True)
            return
    print("done", flush=True)


if __name__ == "__main__":
    main()
