"""Export installed Source overview textures and their map coordinates for /watch3d."""
import argparse
import json
import os
import re
from pathlib import Path

from PIL import Image, features

GAME_DIR = Path(r"C:\Program Files (x86)\Steam\steamapps\common\csgo legacy\csgo")


def overview(text: str) -> dict:
    # Valve KeyValues permits quoted and unquoted tokens, nested sections and // comments.
    tokens = iter(re.findall(r'"[^"]*"|[{}]|[^\s{}"]+', re.sub(r"//.*", "", text)))

    def section() -> dict:
        result = {}
        for key in tokens:
            if key == "}":
                return result
            value = next(tokens)
            result[key.strip('"').lower()] = section() if value == "{" else value.strip('"')
        raise ValueError("Incomplete overview")

    next(tokens)
    if next(tokens) != "{":
        raise ValueError("Missing overview section")
    return section()


def export_radar(name: str, game_dir: Path, out: Path) -> dict:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", name):
        raise ValueError("Invalid map name")
    root = game_dir / "resource" / "overviews"
    info = overview((root / f"{name}.txt").read_text(encoding="utf-8-sig"))
    sections = info.get("verticalsections", {"default": {"altitudemin": -10000, "altitudemax": 10000}})
    levels = []
    ext = "webp" if features.check("webp") else "png"
    out.mkdir(parents=True, exist_ok=True)
    size = None
    for level, bounds in sections.items():
        if not re.fullmatch(r"[A-Za-z0-9_-]+", level):
            raise ValueError("Invalid radar level")
        suffix = "" if level == "default" else "_" + level
        with Image.open(root / f"{name}{suffix}_radar.dds") as img:
            size = size or img.width
            if img.size != (size, size):
                raise ValueError("Radar layers must be square and the same size")
            target = out / f"{name}_{level}.{ext}"
            img.convert("RGBA").save(target, lossless=True)
            if ext == "png":
                target.with_suffix(".webp").unlink(missing_ok=True)
        levels.append({"name": level, "minZ": float(bounds["altitudemin"]), "maxZ": float(bounds["altitudemax"]),
                       "image": f"/api/csgo-radar/{name}/{level}"})
    radar = {"map": name, "posX": float(info["pos_x"]), "posY": float(info["pos_y"]),
             "scale": float(info["scale"]), "size": size, "levels": levels}
    (out / f"{name}.radar.json").write_text(json.dumps(radar, indent=2) + "\n", encoding="utf-8", newline="\n")
    return radar


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("map")
    parser.add_argument("--game-dir", type=Path, default=GAME_DIR)
    args = parser.parse_args()
    data = Path(os.environ.get("TAPE_CLIENT_DATA") or Path(__file__).resolve().parents[1] / "data")
    print(export_radar(args.map, args.game_dir, data / "geometry/csgo/radar"))
