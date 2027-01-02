"""Track one runner in a video with two independent body trackers. Writes <out>.npz per tracker."""
import argparse
import cv2
import numpy as np

JOINTS = ["l_shoulder", "r_shoulder", "l_hip", "r_hip", "l_knee", "r_knee", "l_ankle", "r_ankle", "l_heel", "r_heel", "l_toe", "r_toe"]
BLAZE = [11, 12, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]
HALPE = [5, 6, 11, 12, 13, 14, 15, 16, 24, 25, 20, 21]


def frames(path, start, end):
    cap = cv2.VideoCapture(path)
    fps = cap.get(cv2.CAP_PROP_FPS)
    cap.set(cv2.CAP_PROP_POS_MSEC, start * 1000)
    for _ in range(int(round((end - start) * fps))):
        ok, img = cap.read()
        if not ok:
            break
        yield img
    cap.release()


def blaze(images, fps, model):
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision
    opts = vision.PoseLandmarkerOptions(base_options=BaseOptions(model_asset_path=model), running_mode=vision.RunningMode.VIDEO)
    out = []
    with vision.PoseLandmarker.create_from_options(opts) as lm:
        for i, img in enumerate(images):
            h, w = img.shape[:2]
            r = lm.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(img, cv2.COLOR_BGR2RGB)), int(i * 1000 / fps))
            if r.pose_landmarks:
                p = r.pose_landmarks[0]
                out.append([[p[j].x * w, p[j].y * h, p[j].visibility] for j in BLAZE])
            else:
                out.append(np.full((12, 3), np.nan))
    return np.array(out, float)


def rtm(images):
    from rtmlib import BodyWithFeet
    body = BodyWithFeet(mode="performance", backend="onnxruntime", device="cpu")
    out = []
    for img in images:
        kp, sc = body(img)
        if len(kp):
            k = int(np.argmax(np.ptp(kp[:, :, 1], axis=1)))
            out.append(np.c_[kp[k][HALPE], sc[k][HALPE]])
        else:
            out.append(np.full((12, 3), np.nan))
    return np.array(out, float)


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("video"); a.add_argument("out"); a.add_argument("--tracker", choices=["blaze", "rtm"], required=True)
    a.add_argument("--start", type=float, default=0); a.add_argument("--end", type=float, required=True)
    a.add_argument("--model", default="pose_heavy.task")
    a = a.parse_args()
    fps = cv2.VideoCapture(a.video).get(cv2.CAP_PROP_FPS)
    imgs = frames(a.video, a.start, a.end)
    kp = blaze(imgs, fps, a.model) if a.tracker == "blaze" else rtm(imgs)
    np.savez(a.out, kp=kp, fps=fps, start=a.start)
    print(a.tracker, kp.shape, "missed", int(np.isnan(kp[:, 0, 0]).sum()))
