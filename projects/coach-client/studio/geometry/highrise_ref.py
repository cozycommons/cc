# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26,<3", "pillow>=10,<13", "playwright>=1.49,<2"]
# ///
"""Render and rank fixed de_highrise reference frames. All images stay outside git."""

from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import NotRequired, TypedDict
from urllib.parse import urlencode

import numpy as np
from PIL import Image, ImageFilter

POSES = Path(__file__).with_name("highrise_ref_poses.json")
FRAME = (1600, 900)
SCORE_SIZE = (400, 225)


class Pose(TypedDict):
    shot: str
    outside_map: NotRequired[bool]
    setpos: list[float]
    setang: list[float]


class Score(TypedDict):
    shot: str
    edge_similarity: float
    hole_fraction: float
    loss: float


def default_root() -> Path:
    return Path(os.environ.get("TAPE_STUDIO_DATA", Path(__file__).resolve().parents[1] / "data")) / "highrise-ref"


def camera_arg(pose: Pose) -> str:
    return ",".join(map(str, [*pose["setpos"], *pose["setang"][:2], 90]))


def save_frame(path: Path, frame: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_bytes(base64.b64decode(frame.removeprefix("data:image/png;base64,")))
    temporary.replace(path)


def render(base_url: str, root: Path, poses: list[Pose], break_walls: bool = False) -> None:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(args=["--enable-unsafe-swiftshader"])
        page = browser.new_page(viewport={"width": FRAME[0], "height": FRAME[1]}, device_scale_factor=1)
        page.on("console", lambda msg: print(msg.text, flush=True) if msg.type == "error" else None)
        params = urlencode({"game": "csgo", "map": "de_highrise", "cam": camera_arg(poses[0])})
        page.goto(f"{base_url.rstrip('/')}/watch3d?{params}", wait_until="domcontentloaded")
        page.wait_for_function("window.kayo3d?.reference || document.querySelector('#msg')?.textContent.startsWith('Could not')",
                               timeout=60_000)
        page.evaluate("async () => { await window.kayo3d.reference; }")
        for pose in poses:
            frame, sky = page.evaluate("""async ([cam, breakWalls]) => {
                const ref = await window.kayo3d.reference;
                ref.pose(cam, false);
                const { renderer, scene } = window.kayo3d;
                if (renderer.domElement.width !== 1600 || renderer.domElement.height !== 900)
                    throw new Error("Expected a 1600×900 canvas.");
                if (breakWalls) scene.traverse(o => {
                    if (o.isMesh && o.material.lightMap && o.material.side === 2) {
                        o.material.side = 0;
                        o.material.needsUpdate = true;
                    }
                });
                return [ref.png(), breakWalls ? null : ref.png(true)];
            }""", [camera_arg(pose), break_walls])
            shot = pose["shot"]
            if sky:
                save_frame(root / "sky" / f"{shot}.png", sky)
            save_frame(root / "viewer" / f"{shot}.png", frame)
            print(f"Rendered {shot}", flush=True)


def scaled(path: Path) -> Image.Image:
    with Image.open(path) as image:
        if image.size != FRAME:
            raise ValueError(f"{path} has size {image.size}, expected {FRAME}")
        return image.convert("RGB").resize(SCORE_SIZE, Image.Resampling.LANCZOS)


def edges(image: Image.Image) -> np.ndarray:
    gray = np.asarray(image.convert("L").filter(ImageFilter.GaussianBlur(0.7)), dtype=np.float32)
    dx = gray[1:-1, 2:] - gray[1:-1, :-2]
    dy = gray[2:, 1:-1] - gray[:-2, 1:-1]
    return np.maximum(np.hypot(dx, dy) - 4, 0)


def sky_mismatch(game: Image.Image, viewer: Image.Image, skies: list[Image.Image]) -> np.ndarray:
    game_rgb, viewer_rgb = (np.asarray(im, dtype=np.int16) for im in (game, viewer))
    near_sky = np.zeros(game_rgb.shape[:2], dtype=bool)
    for sky in skies:
        sky_rgb = np.asarray(sky, dtype=np.int16)
        near_sky |= (np.abs(game_rgb - sky_rgb).max(axis=2) <= 16) | (np.abs(viewer_rgb - sky_rgb).max(axis=2) <= 16)
    # Templates locate likely background. The disagreement must be in the
    # images themselves, even when both match differently coloured sky.
    return near_sky & (np.abs(game_rgb - viewer_rgb).max(axis=2) >= 32)


def compare(shot: str, game_path: Path, viewer_path: Path, *sky_paths: Path) -> Score:
    game, viewer = map(scaled, (game_path, viewer_path))
    a, b = edges(game), edges(viewer)
    total = (a + b).sum()
    similarity = float(2 * np.minimum(a, b).sum() / total) if total else 1.0
    fraction = float(sky_mismatch(game, viewer, [scaled(path) for path in sky_paths]).mean())
    return {"shot": shot, "edge_similarity": similarity, "hole_fraction": fraction, "loss": 1 - similarity + fraction}


def rank(scores: list[Score]) -> list[Score]:
    return sorted(scores, key=lambda row: (-row["loss"], row["shot"]))


def score(root: Path, poses: list[Pose], sky_dirs: tuple[Path, ...] = ()) -> None:
    # A gate must use the same sky classifier for every render. Otherwise a
    # change to the template can reclassify pixels the two renders agree on.
    sky_dirs = sky_dirs or (root / "sky",)
    rows = []
    for pose in poses:
        shot = pose["shot"]
        paths = (root / "game" / f"{shot}.jpg", root / "viewer" / f"{shot}.png",
                 *(folder / f"{shot}.png" for folder in sky_dirs))
        if all(path.is_file() for path in paths):
            rows.append(compare(shot, *paths))
    root.mkdir(parents=True, exist_ok=True)
    temp = root / "scores.tmp"
    outside = {p["shot"] for p in poses if p.get("outside_map")}
    report = {"shots": rank([r for r in rows if r["shot"] not in outside]),
              "outside_map": [r for r in rows if r["shot"] in outside]}
    temp.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    temp.replace(root / "scores.json")
    print(f"Scored {len(rows)}/{len(poses)} pairs")


def self_test(base_url: str, poses: list[Pose]) -> None:
    exterior = next(p for p in poses if p["shot"] == "southwest-street")
    control = next(p for p in poses if p["shot"] == "helipad-above")
    with TemporaryDirectory(prefix="highrise-ref-") as temp:
        root = Path(temp)
        baseline, repeat, broken = (root / part for part in ("baseline", "repeat", "broken"))
        render(base_url, baseline, [exterior, control])
        render(base_url, repeat, [exterior, control])
        render(base_url, broken, [exterior], break_walls=True)
        rows = []
        for pose in (exterior, control):
            shot = pose["shot"]
            with Image.open(baseline / "viewer" / f"{shot}.png") as img:
                game = root / f"{shot}.jpg"
                img.convert("RGB").save(game, quality=90)
            sky = baseline / "sky" / f"{shot}.png"
            rows.append(compare(f"{shot}-repeat", game, repeat / "viewer" / f"{shot}.png", sky))
            if pose is exterior:
                rows.append(compare(f"{shot}-broken", game, broken / "viewer" / f"{shot}.png", sky))
        rows = rank(rows)
        print(json.dumps(rows, indent=2))
        if not rows[0]["shot"].endswith("-broken") or rows[0]["hole_fraction"] <= max(r["hole_fraction"] for r in rows[1:]):
            raise SystemExit("Turning off exterior backfaces did not rank worst on both loss and holes.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["render", "score", "self-test"])
    parser.add_argument("--root", type=Path, default=default_root())
    parser.add_argument("--sky-dir", type=Path, action="append",
                        help="Shared directory of per-shot sky PNGs (repeat for additional templates)")
    parser.add_argument("--url", default="http://127.0.0.1:8777")
    parser.add_argument("--shot", action="append", help="Pilot named shots without rendering the full set.")
    args = parser.parse_args()
    poses = json.loads(POSES.read_text(encoding="utf-8"))["poses"]
    if args.shot and args.command != "render":
        parser.error("--shot is only for render")
    if args.sky_dir is not None and args.command != "score":
        parser.error("--sky-dir is only for score")
    if args.shot:
        selected = set(args.shot)
        poses = [p for p in poses if p["shot"] in selected]
        if len(poses) != len(selected):
            parser.error("unknown shot: " + ", ".join(sorted(selected - {p["shot"] for p in poses})))
    if args.command == "render":
        render(args.url, args.root, poses)
    elif args.command == "score":
        score(args.root, poses, tuple(args.sky_dir or ()))
    else:
        self_test(args.url, poses)


if __name__ == "__main__":
    main()
