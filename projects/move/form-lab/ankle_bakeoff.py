"""Many ways to estimate peak ankle load from side-view joints, one shared check.

Runners are split once: 26 for choosing (5-fold, by runner), 12 locked. Only the chosen approach and the
plain baselines are scored on the locked runners."""
import sys
import numpy as np
import pandas as pd
from joblib import Parallel, delayed
from sklearn.ensemble import ExtraTreesRegressor, GradientBoostingRegressor
from sklearn.gaussian_process import GaussianProcessRegressor
from sklearn.gaussian_process.kernels import RBF, ConstantKernel, WhiteKernel
from sklearn.linear_model import RidgeCV
from sklearn.cross_decomposition import PLSRegression
from sklearn.decomposition import PCA
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from force_model import HZ, camera, stances

AL = np.logspace(-2, 4, 25)


def deg(v):
    return np.degrees(np.arctan2(v[..., 1], v[..., 0]))


def contact(kp, leg):
    """Stance of each foot from joints only: the foot is low and riding back with the belt."""
    out = []
    for s in (0, 1):
        foot = kp[:, s, 3:]
        y = foot[..., 1].min(1); y = (y - np.percentile(y, 5)) / leg
        v = np.gradient(foot[..., 0].mean(1)) * HZ
        v = np.convolve(v, np.ones(7) / 7, "same")
        belt = np.median(v[y < 0.03])
        out.append(stances((y < 0.07) & (v < 0.6 * belt), 15, 75))
    return out


def describe(kp, speed, height):
    """One row per run: medians over every step of both feet, all scale-free, plus mean stance curves."""
    leg = np.median(np.linalg.norm(kp[:, :, 0] - kp[:, :, 1], axis=-1) + np.linalg.norm(kp[:, :, 1] - kp[:, :, 2], axis=-1))
    mid = kp[:, :, 0].mean(1)
    rows, curves = [], []
    for s, win in enumerate(contact(kp, leg)):
        k = kp[:, s]
        shank, thigh, foot = deg(k[:, 1] - k[:, 2]), deg(k[:, 0] - k[:, 1]), deg(k[:, 4] - k[:, 3])
        ank, knee = shank - foot, thigh - shank
        L = np.linalg.norm(k[:, 4] - k[:, 3], axis=1)
        for (i, j), nx in zip(win, win[1:] + [(0, 0)]):
            n = j - i; a = ank[i:j]; h = (k[i:j, 3, 1] - k[i:j, 4, 1]) / leg
            stride = nx[0] - i if 0 < nx[0] - i < 170 else np.nan
            rows.append([n / HZ, stride / HZ, n / stride, a[0], a.min(), a[-1], a[0] - a.min(), np.argmin(a) / n, knee[i], knee[i:j].min(), knee[i:j].max(), foot[i], h[0], h[:n // 3].min(), h[n // 2], shank[i], shank[j - 1],
                         (k[i, 2, 0] - mid[i, 0]) / leg, np.ptp(mid[i:j, 1]) / leg, np.median(L[i:j]) / leg, (k[i:j, 4, 0] - k[i:j, 2, 0])[n // 2] / leg])
            g = np.linspace(i, j - 1, 15)
            curves.append(np.concatenate([np.interp(g, np.arange(len(k)), c) for c in (ank, knee, foot, shank, (mid[:, 1] - np.median(mid[:, 1])) / leg * 100, (k[:, 3, 1] - k[:, 4, 1]) / leg * 100)]))
    f = np.nanmedian(rows, 0)
    sine = np.pi / 2 * f[1] / 2 / f[0]
    lever = f[-1] * leg
    return np.r_[f, sine, leg, height, speed, sine * lever * 9.81], np.median(curves, 0), len(rows)


def measured(fy, mo):
    w = stances(fy > 0.15)
    return np.median([mo[i:j].max() for i, j in w]), np.median([fy[i:j].max() for i, j in w]), np.median([j - i for i, j in w]) / HZ, np.median([np.r_[mo[i:j] / 1][np.linspace(0, j - i - 1, 15).astype(int)] for i, j in w], 0)


def ridge():
    return make_pipeline(StandardScaler(), RidgeCV(AL))


def gp():
    return make_pipeline(StandardScaler(), GaussianProcessRegressor(ConstantKernel(.1) * RBF(8, (1, 100)) + WhiteKernel(.05), normalize_y=True, n_restarts_optimizer=1, random_state=0))


SIMPLE = [0, 3, 4, 6, 11, 12, 20, 21, 24]
METHODS = {}


def method(f):
    METHODS[f.__name__] = f
    return f


@method
def speed_average(F, C, y, Y, t, q):
    return np.array([y[t][F[t, 24] == F[i, 24]].mean() for i in q])
@method
def speed_line(F, C, y, Y, t, q):
    return ridge().fit(F[t][:, [24]], y[t]).predict(F[q][:, [24]])
@method
def lever_times_force(F, C, y, Y, t, q):
    k = (y[t] * F[t, 25]).sum() / (F[t, 25] ** 2).sum(); return k * F[q, 25]
@method
def lever_formula_fitted(F, C, y, Y, t, q):
    c = [21, 20, 24, 25]; return ridge().fit(F[t][:, c], y[t]).predict(F[q][:, c])
@method
def few_features_ridge(F, C, y, Y, t, q):
    return ridge().fit(F[t][:, SIMPLE], y[t]).predict(F[q][:, SIMPLE])
@method
def all_features_ridge(F, C, y, Y, t, q):
    return ridge().fit(F[t], y[t]).predict(F[q])
@method
def few_features_gp(F, C, y, Y, t, q):
    return gp().fit(F[t][:, SIMPLE], y[t]).predict(F[q][:, SIMPLE])
@method
def all_features_gp(F, C, y, Y, t, q):
    return gp().fit(F[t], y[t]).predict(F[q])
@method
def extra_trees(F, C, y, Y, t, q):
    return ExtraTreesRegressor(400, min_samples_leaf=3, random_state=0).fit(F[t], y[t]).predict(F[q])
@method
def boosting(F, C, y, Y, t, q):
    return GradientBoostingRegressor(n_estimators=120, max_depth=2, learning_rate=.05, subsample=.6, random_state=0).fit(F[t], y[t]).predict(F[q])
@method
def curve_pls(F, C, y, Y, t, q):
    X = np.c_[C, F[:, [24, 21]]]; return PLSRegression(4).fit(X[t], y[t]).predict(X[q]).ravel()
@method
def curve_pca_ridge(F, C, y, Y, t, q):
    X = np.c_[C, F[:, [24, 21]]]; return make_pipeline(StandardScaler(), PCA(8), RidgeCV(AL)).fit(X[t], y[t]).predict(X[q])
@method
def curve_to_moment_curve(F, C, y, Y, t, q):
    X = np.c_[C, F]; return make_pipeline(StandardScaler(), PCA(12), RidgeCV(AL)).fit(X[t], Y[t]).predict(X[q]).max(1)
@method
def blend(F, C, y, Y, t, q):
    return np.mean([METHODS[m](F, C, y, Y, t, q) for m in ("few_features_gp", "curve_pls", "extra_trees", "all_features_ridge")], 0)


def score(y, p, v, r):
    d = pd.DataFrame(dict(y=y, p=p, v=v, r=r)); c = lambda k: d[k] - d.groupby("v")[k].transform("mean")
    a, b = c("y"), c("p")
    return (d.p - d.y).abs().div(d.y).mean() * 100, np.corrcoef(a, b)[0, 1] if b.std() > 1e-6 else 0


def row(z, k, height, reps):
    kp, fy, mo = (z[f"{k[0]}_{k[1]}_{n}"] for n in ("kp", "fy", "moment"))
    if not np.isfinite(kp).all():
        return None
    out = []
    for rep in range(reps):                                     # phone-like tracking: 60 fps, 20 mm drifting error
        x = camera(kp, 75, 20, np.random.default_rng([*k, rep])) if rep else kp
        out.append(describe(x, k[1] / 10, height))
    return k, [o[0] for o in out], [o[1] for o in out], measured(fy, mo), out[1][2], float(z[f"{k[0]}_{k[1]}_forefoot"])


if __name__ == "__main__":
    z = np.load(sys.argv[1]); info = pd.read_csv(sys.argv[2], sep="\t").drop_duplicates("Subject").set_index("Subject")
    z = {n: z[n] for n in z.files}
    keys = sorted({tuple(map(int, n.split("_")[:2])) for n in z})
    R = [r for r in Parallel(n_jobs=5)(delayed(row)({n: v for n, v in z.items() if n.startswith(f"{k[0]}_{k[1]}_")}, k, info.loc[k[0], "Height"] / 100, 2) for k in keys) if r]
    run = np.array([r[0][0] for r in R]); v = np.array([r[0][1] for r in R])
    y = np.array([r[3][0] for r in R]); Y = np.array([r[3][3] for r in R]); ff = np.array([r[5] for r in R])
    F, C = np.array([r[1][1] for r in R]), np.array([r[2][1] for r in R])       # tracker-like
    F0 = np.array([r[1][0] for r in R]); bad = ~np.isfinite(F).all(1); print("runs", len(R), "unusable", bad.sum())
    F = np.where(np.isfinite(F), F, np.nanmedian(F, 0))
    ct = np.array([r[3][2] for r in R])
    print(f"contact time from joints alone, no training: clean off {np.nanmean(np.abs(F0[:, 0] - ct) / ct) * 100:.1f}%, tracker-like off {np.mean(np.abs(F[:, 0] - ct) / ct) * 100:.1f}%, r={np.corrcoef(F[:, 0], ct)[0, 1]:.2f}")
    a = F[:, 11]; rank = (a[ff == 1][:, None] < a[ff == 0][None]).mean(); print(f"foot angle at landing separates forefoot/midfoot from heel strikers: {max(rank, 1 - rank):.2f} (1 = perfect, 0.5 = chance)")
    ids = np.random.default_rng(7).permutation(np.unique(run)); lock = np.isin(run, ids[:12]); dev = np.flatnonzero(~lock)
    folds = np.array_split(ids[12:], 5)
    res = {}
    for n, f in METHODS.items():
        p = np.full(len(y), np.nan)
        for g in folds:
            q = np.flatnonzero(np.isin(run, g)); t = np.setdiff1d(dev, q); p[q] = f(F, C, y, Y, t, q)
        res[n] = score(y[dev], p[dev], v[dev], run[dev])
    for n, (e, r) in sorted(res.items(), key=lambda kv: kv[1][0]):
        print(f"  {n:24s} off by {e:4.1f}%   telling runners apart r={r:.2f}")
    best = min(res, key=lambda n: res[n][0]); q = np.flatnonzero(lock)
    print("chosen:", best, "| locked runners:", len(set(run[q])))
    for n in dict.fromkeys(["speed_average", "lever_times_force", best]):
        p = METHODS[n](F, C, y, Y, dev, q); e, r = score(y[q], p, v[q], run[q]); print(f"  LOCKED {n:22s} off by {e:4.1f}%   r={r:.2f}")
