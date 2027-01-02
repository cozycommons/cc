"""Turn the Fukuchi treadmill data (CC BY, figshare 4543435) into side-view joints plus measured force."""
import glob, os, re, sys
import numpy as np
import pandas as pd
from scipy.signal import butter, filtfilt

G = 9.81
JOINTS = ["hip", "knee", "ankle", "heel", "toe"]


def xyz(df, name):
    return df[[name + a for a in "XYZ"]].to_numpy(float)


def follow(static, run, cluster, points):
    """Carry points measured standing still along with a rigid marker cluster (Kabsch)."""
    a = np.stack([xyz(static, c).mean(0) for c in cluster]); ca = a.mean(0)
    b = np.stack([xyz(run, c) for c in cluster], 1); cb = b.mean(1, keepdims=True)
    u, _, vt = np.linalg.svd(np.einsum("ni,tnj->tij", a - ca, b - cb))
    d = np.sign(np.linalg.det(np.einsum("tij,tjk->tik", u, vt)))
    vt[:, 2] *= d[:, None]
    r = np.einsum("tij,tjk->tik", u, vt)
    return [np.einsum("i,tij->tj", p - ca, r) + cb[:, 0] for p in points]


def load(root, subject, speed, mass):
    f = f"{root}/RBDS{subject:03d}"
    st = pd.read_csv(f + "static.txt", sep="\t").interpolate(limit_direction="both")
    m = pd.read_csv(f"{f}runT{speed}markers.txt", sep="\t").interpolate(limit_direction="both")
    fo = pd.read_csv(f"{f}runT{speed}forces.txt", sep="\t")
    side = {}
    for s in "RL":
        thigh = [f"{s}.Thigh.{a}.{b}" for a in ("Top", "Bottom") for b in ("Lateral", "Medial")]
        shank = [t.replace("Thigh", "Shank") for t in thigh]
        mid = lambda n: (xyz(st, f"{s}.{n}").mean(0) + xyz(st, f"{s}.{n}.Medial").mean(0)) / 2
        hip = follow(st, m, thigh, [xyz(st, s + ".GTR").mean(0)])[0]
        knee, ankle = follow(st, m, shank, [mid("Knee"), mid("Ankle")])
        toe = (xyz(m, s + ".MT1") + xyz(m, s + ".MT5")) / 2
        side[s] = np.stack([hip, knee, ankle, xyz(m, s + ".Heel.Bottom"), toe], 1)[:, :, :2] / 1000
    n = min(len(m), len(fo) // 2)
    b, a = butter(4, 50 / 150)
    F = filtfilt(b, a, fo[["Fx", "Fy"]].to_numpy(float), axis=0)[::2][:n]
    cop = fo["COPx"].to_numpy(float)[::2][:n] / 1000
    kp = np.stack([side["R"][:n], side["L"][:n]], 1)            # time, side, joint, xy (metres)
    on = F[:, 1] > 50
    foot = kp[:, :, 3:, 0].mean(2)                              # the foot under the centre of pressure
    low = kp[:, :, 3:, 1].min(2)
    who = np.where(low[:, 0] < low[:, 1], 0, 1)
    edge = np.flatnonzero(np.diff(np.r_[0, on.astype(int), 0]))
    for i, j in zip(edge[::2], edge[1::2]):
        who[i:j] = np.bincount(who[i:j]).argmax()
    ank = kp[np.arange(n), who, 2]
    mom = np.where(F[:, 1] > 100, (cop - ank[:, 0]) * F[:, 1] + ank[:, 1] * F[:, 0], 0) / mass
    return dict(kp=kp, fy=F[:, 1] / mass / G, moment=mom, who=np.where(on, who, -1))


if __name__ == "__main__":
    root, out = sys.argv[1:3]
    info = pd.read_csv(f"{root}/RBDSinfo.txt", sep="\t").drop_duplicates("Subject").set_index("Subject")
    data, check = {}, []
    for p in sorted(glob.glob(f"{root}/RBDS*runT*markers.txt")):
        s, v = map(int, re.search(r"RBDS(\d+)runT(\d+)", p).groups())
        try:
            d = load(root, s, v, float(info.loc[s, "Mass"]))
        except Exception as e:
            print("skip", s, v, repr(e)[:120]); continue
        proc = pd.read_csv(f"{root}/RBDS{s:03d}processed.txt", sep="\t")
        col = f"RankleMomZ{v}"
        pk = [d["moment"][i:j].max() for i, j in zip(*[iter(np.flatnonzero(np.diff(np.r_[0, d["who"] == 0, 0])))] * 2) if j - i > 15]
        check.append((s, v, np.median(pk), proc[col].max() if col in proc else np.nan))
        data.update({f"{s}_{v}_{k}": x.astype(np.float32) for k, x in d.items()})
        data[f"{s}_{v}_forefoot"] = str(info.loc[s, f"RFSI{v}"]) != "Rearfoot"
    np.savez_compressed(out, **data)
    c = pd.DataFrame(check, columns=["s", "v", "ours", "published"])
    print(len(c), "runs,", c.s.nunique(), "runners; peak ankle moment ours vs published: r=%.2f mean %.2f vs %.2f, MAE %.2f Nm/kg" % (c.ours.corr(c.published), c.ours.mean(), c.published.mean(), (c.ours - c.published).abs().mean()))
    print(c[(c.ours - c.published).abs() > .5].to_string())
