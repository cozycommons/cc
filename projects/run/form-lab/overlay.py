"""Draw the measured skeleton on the video with live numbers. Joints the two trackers disagree on turn amber."""
import argparse, subprocess
import cv2
import numpy as np
from scipy.signal import savgol_filter
from track import JOINTS, frames

J = {n: i for i, n in enumerate(JOINTS)}
GREEN, AMBER, WHITE = (150, 230, 90), (60, 180, 255), (245, 245, 245)


def smooth(kp, fps):
    w = max(5, int(fps * 0.16) | 1)
    return np.dstack([savgol_filter(kp[:, :, c], w, 3 if fps < 50 else 2, axis=0) for c in range(2)])


def angle(a, b, c):
    u, v = a - b, c - b
    return np.degrees(np.arccos(np.clip((u * v).sum(-1) / np.linalg.norm(u, axis=-1) / np.linalg.norm(v, axis=-1), -1, 1)))


def measures(xy, s, face):
    """Side-view angles in degrees for side s. face is -1 when the runner faces left."""
    p = lambda n: xy[:, J[f"{s}_{n}"]]
    sh = (xy[:, J["l_shoulder"]] + xy[:, J["r_shoulder"]]) / 2; hp = (xy[:, J["l_hip"]] + xy[:, J["r_hip"]]) / 2
    up = hp - sh
    thigh = p("knee") - p("hip")
    shank, foot = p("knee") - p("ankle"), p("toe") - p("heel")
    leg = np.median(np.linalg.norm(thigh, axis=1) + np.linalg.norm(shank, axis=1))
    return {
        "knee bend": 180 - angle(p("hip"), p("knee"), p("ankle")),
        "knee drive": np.degrees(np.arctan2(thigh[:, 0] * face, thigh[:, 1])),
        "ankle flex": 90 - np.degrees(np.arccos(np.clip((shank * foot).sum(-1) / np.linalg.norm(shank, axis=-1) / np.linalg.norm(foot, axis=-1), -1, 1))),
        "lean": np.degrees(np.arctan2(-up[:, 0] * face, up[:, 1])),
        "foot ahead of hip": (p("ankle")[:, 0] - hp[:, 0]) * face / leg * 100,
    }


def cadence(xy, fps):
    """Steps a minute from the left-right ankle swing."""
    d = xy[:, J["l_ankle"], 0] - xy[:, J["r_ankle"], 0]; d = d - d.mean()
    n = len(d) * 16; f = np.fft.rfftfreq(n, 1 / fps); a = np.abs(np.fft.rfft(d * np.hanning(len(d)), n))
    ok = (f > 0.9) & (f < 2.2)
    return 120 * f[ok][a[ok].argmax()]


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("video"); a.add_argument("main"); a.add_argument("second"); a.add_argument("out"); a.add_argument("--slow", type=float, default=2)
    a.add_argument("--side", default="l", choices=["l", "r"])
    a = a.parse_args()
    z, y = np.load(a.main), np.load(a.second); fps = float(z["fps"])
    xy, other = smooth(z["kp"], fps), smooth(y["kp"], fps)
    face = np.sign(np.median((xy[:, J["l_toe"], 0] - xy[:, J["l_heel"], 0])))
    m, n = measures(xy, a.side, face), measures(other, a.side, face)
    leg = np.median(np.linalg.norm(xy[:, J["l_hip"]] - xy[:, J["l_ankle"]], axis=1))
    gap = np.linalg.norm(xy - other, axis=-1) / leg
    print(f"cadence {cadence(xy, fps):.0f} / {cadence(other, fps):.0f} steps a minute; faces", "left" if face < 0 else "right")
    for k in m:
        print(f"{k:18s} range {m[k].min():6.1f} to {m[k].max():6.1f} | trackers differ by {np.abs(m[k] - n[k]).mean():4.1f} on average, {np.percentile(np.abs(m[k] - n[k]), 95):4.1f} at worst")
    for j, name in enumerate(JOINTS):
        print(f"  {name:11s} {gap[:, j].mean() * 100:4.1f}% of leg length apart", end="\n" if j % 2 else "")
    imgs = list(frames(a.video, float(z["start"]), float(z["start"]) + len(xy) / cv2.VideoCapture(a.video).get(cv2.CAP_PROP_FPS))); h, w = imgs[0].shape[:2]
    ff = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", str(fps / a.slow), "-i", "-", "-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", a.out], stdin=subprocess.PIPE)
    far = "r" if a.side == "l" else "l"
    bones = [(f"{s}_{p}", f"{s}_{q}") for s in (far, a.side) for p, q in (("shoulder", "hip"), ("hip", "knee"), ("knee", "ankle"), ("ankle", "heel"), ("heel", "toe"), ("ankle", "toe"))]
    for t, img in enumerate(imgs[:len(xy)]):
        pt = lambda n: tuple(int(v) for v in xy[t, J[n]])
        for p, q in bones:
            near = p[0] == a.side; bad = max(gap[t, J[p]], gap[t, J[q]]) > 0.12
            cv2.line(img, pt(p), pt(q), AMBER if bad else GREEN if near else (150, 150, 150), 5 if near else 2, cv2.LINE_AA)
            if near:
                cv2.circle(img, pt(q), 6, WHITE, -1, cv2.LINE_AA)
        hx = int((xy[t, J["l_hip"], 0] + xy[t, J["r_hip"], 0]) / 2); cv2.line(img, (hx, pt(a.side + "_hip")[1]), (hx, h - 10), (200, 200, 200), 1, cv2.LINE_AA)
        cv2.rectangle(img, (16, 16), (330, 46 + 30 * len(m)), (30, 24, 20), -1)
        for i, k in enumerate(m):
            bad = abs(m[k][t] - n[k][t]) > (10 if k != "foot ahead of hip" else 6)
            cv2.putText(img, k, (30, 50 + 30 * i), 0, .6, AMBER if bad else WHITE, 1, cv2.LINE_AA)
            cv2.putText(img, f"{m[k][t]:.0f}{'%' if k.startswith('foot') else ''}", (265, 50 + 30 * i), 0, .65, AMBER if bad else GREEN, 2, cv2.LINE_AA)
        ff.stdin.write(img.tobytes())
    ff.stdin.close(); ff.wait()
