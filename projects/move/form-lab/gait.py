"""Find when each foot lands and leaves, from side-view joints at 150 Hz. Two independent ways, both scored on force plates.

turns():   landing and push-off from where the foot turns round relative to the hips (Zeni 2008), with fixed timing corrections.
network(): a small network that predicts ground force; contact is where it says the force is on.
Run this file to score them on runners kept out of training and to save the network."""
import sys
import joblib
import numpy as np
from joblib import Parallel, delayed
from scipy.signal import find_peaks
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler
from force_model import HZ, camera, features, stances


def phone(kp, rng, fps=None, mm=None):
    """Tracker-like joints: dropped frames, drifting error, joints placed consistently off, camera not quite level."""
    x = kp + rng.normal(size=(1, 1, 5, 2)) * .02 + rng.normal(size=(1, 2, 5, 2)) * .01
    a = np.radians(rng.uniform(-3, 3)); x = x @ np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
    return camera(x, fps or rng.choice([25, 30, 50, 75, 150]), rng.uniform(0, 30) if mm is None else mm, rng)


def turns(kp, lag=(0, 0)):
    out = []
    for s in (0, 1):
        x = lambda j: np.convolve(np.pad(kp[:, s, j, 0] - kp[:, :, 0, 0].mean(1), 4, "edge"), np.ones(9) / 9, "valid")
        heel, toe = x(3), x(4); need = .35 * np.ptp(np.percentile(heel, [5, 95]))
        land = find_peaks(heel, distance=65, prominence=need)[0] + lag[0]; off = find_peaks(-toe, distance=65, prominence=need)[0] + lag[1]
        out.append([(int(i), int(off[off > i][0])) for i in land if (off > i).any() and off[off > i][0] - i < 110])
    return out


def network(kp, net):
    p = net[1].predict(net[0].transform(features(kp)))[:, 0]
    return p, stances(p > 0.15)


def train(trials, seed=0):
    rng = np.random.default_rng(seed); X, Y = [], []
    for kp, fy in trials:
        for flip in (0, 1):
            x = features(phone(kp[:, ::-1] if flip else kp, rng)); i = rng.choice(np.arange(20, len(x) - 20), 450, replace=False)
            X.append(x[i]); Y.append(fy[i])
    sc = StandardScaler().fit(np.concatenate(X)); Y = np.concatenate(Y)
    return sc, MLPRegressor(hidden_layer_sizes=(128, 64), alpha=1e-2, batch_size=512, learning_rate_init=2e-3, max_iter=45, random_state=seed).fit(sc.transform(np.concatenate(X)), np.c_[Y, Y])


def fold(tr, te, seed):
    net = train([t[1:3] for t in tr], seed); rng = np.random.default_rng(seed + 50); rows = []
    for k, kp, fy, who in te:
        true = [stances(who == s, 12, 70) for s in (0, 1)]
        for fps, mm in ((25, 20), (60, 20), (120, 20)):
            x = phone(kp, rng, fps, mm)
            for name, got in (("turns", turns(x)), ("network", None)):
                if got is None:
                    w = network(x, net)[1]; t = sorted(true[0] + true[1]); got, want = [w], [t]
                else:
                    want = true
                on, of, n, hit = [], [], 0, 0
                for g, t in zip(got, want):
                    for i, j in t:
                        n += 1; m = [q for q in g if abs(q[0] - i) < 25]
                        if m:
                            hit += 1; on.append(m[0][0] - i); of.append(m[0][1] - j)
                rows.append((k[0], k[1], fps, name, hit / n, np.median(on), np.median(of), np.median([j - i for g in want for i, j in g]), np.percentile(np.abs(np.array(on) - np.median(on)), 80)))
    return rows


if __name__ == "__main__":
    import pandas as pd
    z = np.load(sys.argv[1]); T = []
    for k in sorted({tuple(map(int, n.split("_")[:2])) for n in z.files}):
        kp, fy, who = (z[f"{k[0]}_{k[1]}_{n}"] for n in ("kp", "fy", "who"))
        if np.isfinite(kp).all():
            T.append((k, kp.astype(float), fy, who))
    ids = np.random.default_rng(1).permutation(sorted({t[0][0] for t in T}))
    job = [delayed(fold)([t for t in T if t[0][0] not in set(g)], [t for t in T if t[0][0] in set(g)], i) for i, g in enumerate(np.array_split(ids, 5))] + [delayed(train)([t[1:3] for t in T], 9)]
    *R, net = Parallel(n_jobs=6)(job)
    d = pd.DataFrame(sum(R, []), columns="runner speed fps how found on off ct spread".split()); ms = 1000 / HZ
    for (how, fps), g in d.groupby(["how", "fps"], sort=False):
        fix = (g.on.mean(), g.off.mean()); err = (g.off - fix[1]) - (g.on - fix[0])
        print(f"{how:8s} {fps:3d} fps: steps found {g.found.mean() * 100:3.0f}% | landing {g.on.mean() * ms:+5.0f} ms (runner spread {g.on.std() * ms:3.0f}), push-off {g.off.mean() * ms:+5.0f} ms ({g['off'].std() * ms:3.0f}) | contact time after correction off by {(err.abs() / g.ct).mean() * 100:4.1f}%, r={np.corrcoef(g.ct, g.ct + err)[0, 1]:.2f}")
    t = d[(d.how == "turns") & (d.fps == 60)]
    joblib.dump(dict(net=net, lag=(-int(round(t.on.mean())), -int(round(t.off.mean())))), sys.argv[2]); print("saved, lag", -t.on.mean(), -t.off.mean())
