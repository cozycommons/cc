import json

import pytest


def test_shared_sky_does_not_reclassify_an_unchanged_render(tmp_path, monkeypatch):
    Image = pytest.importorskip("PIL.Image")
    pytest.importorskip("numpy")
    from geometry import highrise_ref

    monkeypatch.setattr(highrise_ref, "FRAME", (8, 8))
    monkeypatch.setattr(highrise_ref, "SCORE_SIZE", (8, 8))
    baseline, candidate = (tmp_path / run for run in ("baseline", "candidate"))
    pose = {"shot": "wall", "setpos": [0, 0, 0], "setang": [0, 0, 0]}
    for root, sky in ((baseline, (128, 128, 128)), (candidate, (20, 20, 20))):
        for folder, name, color in (
            ("game", "wall.jpg", (20, 20, 20)),
            ("viewer", "wall.png", (75, 75, 75)),
            ("sky", "wall.png", sky),
        ):
            (root / folder).mkdir(parents=True)
            Image.new("RGB", (8, 8), color).save(root / folder / name)

    def scored(root, *sky_dirs):
        highrise_ref.score(root, [pose], sky_dirs)
        return json.loads((root / "scores.json").read_text())["shots"][0]

    assert scored(baseline)["hole_fraction"] == 0
    assert scored(candidate)["hole_fraction"] == 1
    frozen = (baseline / "sky", candidate / "sky")
    assert scored(baseline, *frozen) == scored(candidate, *frozen)
    assert scored(candidate, *frozen)["hole_fraction"] == 1

    # Matching two different backgrounds does not hide their colour mismatch.
    Image.new("RGB", (8, 8), (128, 128, 128)).save(candidate / "viewer" / "wall.png")
    assert scored(candidate, *frozen)["hole_fraction"] == 1
