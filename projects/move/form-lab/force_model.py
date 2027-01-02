"""Predict ground force and ankle load from side-view joints alone. Scored on runners never seen in training.

Each camera condition drops frames and adds slowly drifting joint error, as a body tracker does."""
import sys
import numpy as np
import pandas as pd
from joblib import Parallel, delayed
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler

HZ = 150
LAGS = np.arange(-15, 16, 3)                                      # +-100 ms
CONDITIONS = [(150, 0), (150, 10), (75, 10), (50, 10), (30, 10), (150, 20), (30, 20), (150, 30), (30, 30)]   # fps, joint error mm


def camera(kp, fps, mm, rng):
    """What a tracker would report: fewer frames, and error that is mostly drift with some jitter."""
    step = HZ / fps
    idx = np.arange(rng.uniform(0, step), len(kp) - 1, step).astype(int)
    x = kp[idx].astype(float)
    if mm:
        rho = np.exp(-1 / (fps * 0.06))
        w = rng.normal(size=x.shape); d = np.empty_like(w); d[0] = w[0]
        for i in range(1, len(w)):
            d[i] = rho * d[i - 1] + np.sqrt(1 - rho**2) * w[i]
        x += mm / 1000 * (0.87 * d + 0.5 * rng.normal(size=x.shape))
    flat = x.reshape(len(x), -1)
    t = np.arange(len(kp))
    return np.stack([np.interp(t, idx, c) for c in flat.T], 1).reshape(kp.shape)


def features(kp):
    """Scale-free: everything is in leg lengths, measured from the middle of the hips."""
    leg = np.median(np.linalg.norm(kp[:, :, 0] - kp[:, :, 1], axis=-1) + np.linalg.norm(kp[:, :, 1] - kp[:, :, 2], axis=-1))
    mid = kp[:, :, 0].mean(1)
    rel = (kp - mid[:, None, None]) / leg
    base = np.c_[rel.reshape(len(kp), -1), (mid[:, 1] - np.median(mid[:, 1])) / leg]
    i = np.clip(np.arange(len(kp))[:, None] + LAGS, 0, len(kp) - 1)
    return np.c_[base[i].reshape(len(kp), -1), np.full(len(kp), np.sqrt(leg))]


def fit(trials, train, seed):
    rng = np.random.default_rng(seed)
    X, Y = [], []
    for k in train:
        kp, fy, mo = trials[k]
        for flip in (0, 1):
            fps, mm = rng.choice([30, 50, 75, 150]), rng.uniform(0, 32)
            x = features(camera(kp[:, ::-1] if flip else kp, fps, mm, rng))
            pick = rng.choice(np.arange(20, len(x) - 20), 450, replace=False)
            X.append(x[pick]); Y.append(np.c_[fy, mo][pick])
    sc = StandardScaler().fit(np.concatenate(X))
    m = MLPRegressor(hidden_layer_sizes=(128, 64), alpha=1e-2, batch_size=512, learning_rate_init=2e-3, max_iter=45, random_state=seed, early_stopping=False)
    return sc, m.fit(sc.transform(np.concatenate(X)), np.concatenate(Y))


def stances(on, lo=12, hi=70):
    e = np.flatnonzero(np.diff(np.r_[0, on.astype(int), 0]))
    return [(i, j) for i, j in zip(e[::2], e[1::2]) if lo <= j - i <= hi and i > 20 and j < len(on) - 20]


def summary(fy, mo, windows):
    """Peaks inside the true stances; contact time from this signal's own threshold crossings."""
    own = stances(fy > 0.15)
    return np.median([fy[i:j].max() for i, j in windows]), np.median([mo[i:j].max() for i, j in windows]), np.median([j - i for i, j in own]) / HZ * 1000 if own else np.nan


def fold(trials, test, seed):
    sc, m = fit(trials, [k for k in trials if k[0] not in test], seed)
    rng, rows = np.random.default_rng(seed + 100), []
    for k in trials:
        if k[0] not in test:
            continue
        kp, fy, mo = trials[k]
        win = stances(fy > 0.15); truth = summary(fy, mo, win)
        flight = np.median([b[0] - a[1] for a, b in zip(win, win[1:]) if 0 < b[0] - a[1] < 60] or [np.nan]) / HZ * 1000
        for fps, mm in CONDITIONS:
            p = m.predict(sc.transform(features(camera(kp, fps, mm, rng))))
            rows.append((*k, fps, mm, *truth, *summary(p[:, 0], p[:, 1], win), np.pi / 2 * (flight / truth[2] + 1)))
    return rows


if __name__ == "__main__":
    z = np.load(sys.argv[1])
    keys = sorted({tuple(map(int, n.split("_")[:2])) for n in z.files})
    trials = {}
    for k in keys:
        kp, fy, mo = (z[f"{k[0]}_{k[1]}_{n}"] for n in ("kp", "fy", "moment"))
        ok = np.isfinite(kp).all() and len(stances(fy > 0.15)) > 30
        if ok:
            trials[k] = (kp, fy, mo)
        else:
            print("left out", k, "stances", len(stances(fy > 0.15)))
    who = np.random.default_rng(0).permutation(sorted({k[0] for k in trials}))
    rows = sum(Parallel(n_jobs=5)(delayed(fold)(trials, set(f.tolist()), i) for i, f in enumerate(np.array_split(who, 5))), [])
    d = pd.DataFrame(rows, columns="runner speed fps mm fy mo ct pfy pmo pct sine".split())
    d.to_csv(sys.argv[2], index=False)
    print(len(trials), "runs,", len(who), "runners")
    for a, p, name in (("fy", "pfy", "peak force (BW)"), ("mo", "pmo", "peak ankle load (Nm/kg)"), ("ct", "pct", "contact (ms)")):
        one = d[(d.fps == 150) & (d.mm == 0)]
        guess = one.apply(lambda r: one[(one.speed == r.speed) & (one.runner != r.runner)][a].mean(), axis=1)
        print(f"\n{name}: real mean {one[a].mean():.2f}; always guessing the average for that speed is off by {(guess - one[a]).abs().div(one[a]).mean() * 100:.1f}%")
        if a == "fy":
            print(f"  timing formula, given perfect timing: off by {(one.sine - one.fy).abs().div(one.fy).mean() * 100:.1f}%")
        for (fps, mm), g in d.groupby(["fps", "mm"], sort=False):
            c = lambda col: g[col] - g.groupby("speed")[col].transform("mean")
            w = g.pivot(index="runner", columns="speed", values=[a, p]).dropna()
            ch = ((w[a][45] - w[a][25]), (w[p][45] - w[p][25]))
            print(f"  {fps:3d} fps, {mm:2d} mm error: off by {(g[p] - g[a]).abs().div(g[a]).mean() * 100:4.1f}%, telling runners apart r={np.corrcoef(c(a), c(p))[0, 1]:.2f}, own change slow to fast r={np.corrcoef(*ch)[0, 1]:.2f}")
