import json

import pytest
from PIL import Image

from geometry import source_radar


@pytest.mark.parametrize("webp", [False, True])
def test_export_radar(tmp_path, monkeypatch, webp):
    if webp and not source_radar.features.check("webp"):
        pytest.skip("WebP unavailable")
    monkeypatch.setattr(source_radar.features, "check", lambda feature: webp)
    root = tmp_path / "resource/overviews"
    root.mkdir(parents=True)
    (root / "de_test.txt").write_text("""
    "de_test" {
      "pos_x" "-2503" // Source coordinates
      "pos_y" "3101" "scale" "6.00"
      "verticalsections" {
        "lower" { "AltitudeMax" "40" "AltitudeMin" "-10000" }
        "default" { "AltitudeMin" "40" "AltitudeMax" "200" }
      }
    }""")
    for suffix, colour in [("_lower", "red"), ("", "blue")]:
        Image.new("RGBA", (16, 16), colour).save(root / f"de_test{suffix}_radar.dds")
    out = tmp_path / "out"
    source_radar.export_radar("de_test", tmp_path, out)
    assert json.loads((out / "de_test.radar.json").read_bytes()) == {
        "map": "de_test", "posX": -2503, "posY": 3101, "scale": 6, "size": 16,
        "levels": [{"name": "lower", "minZ": -10000, "maxZ": 40, "image": "/api/csgo-radar/de_test/lower"},
                   {"name": "default", "minZ": 40, "maxZ": 200, "image": "/api/csgo-radar/de_test/default"}],
    }
    ext = "webp" if webp else "png"
    with Image.open(out / f"de_test_default.{ext}") as img:
        assert img.getpixel((0, 0))[:3] == (0, 0, 255)
    with Image.open(out / f"de_test_lower.{ext}") as img:
        assert img.getpixel((0, 0))[:3] == (255, 0, 0)


def test_single_level_and_map_allowlist(tmp_path):
    root = tmp_path / "resource/overviews"
    root.mkdir(parents=True)
    (root / "simple.txt").write_text("simple { pos_x 0 pos_y 10 scale 2 }")
    Image.new("RGBA", (16, 16)).save(root / "simple_radar.dds")
    radar = source_radar.export_radar("simple", tmp_path, tmp_path / "out")
    assert radar["levels"][0]["name"] == "default"
    with pytest.raises(ValueError):
        source_radar.export_radar("../simple", tmp_path, tmp_path / "out")
