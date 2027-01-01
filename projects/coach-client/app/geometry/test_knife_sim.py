import pytest

np = pytest.importorskip("numpy")

from knife_search import search
from knife_sim import Collision, Physics


def wall(x: float, width: float) -> list[list[tuple[float, float, float]]]:
    return [
        [(x, -width, -10), (x, width, -10), (x, width, 10)],
        [(x, -width, -10), (x, width, 10), (x, -width, 10)],
    ]


def test_impact_finds_nearer_surface_even_if_it_is_listed_last():
    mesh = Collision.from_triangles(np.array(wall(4, 3) + wall(2, 3), dtype=np.float32))
    impact = mesh.impact(np.array([0., 0., 0.]), np.array([10., 0., 0.]), np.array([0., 0., -5.]))
    np.testing.assert_allclose(impact, [2., 0., -0.1], atol=0.001)


def test_search_requires_clear_and_forgiving_first_contact():
    physics = Physics(36.57, 6.25, 2.16, 0.28, 0.70)
    eyes = np.array([[0., y, 1.] for y in (-2, -1, 0, 1, 2)])
    target = np.array([20., 0., 1.])
    mesh = Collision.from_triangles(np.array(wall(20, 5), dtype=np.float32))
    results = search(physics, mesh, eyes, target)
    assert len(results) == 3
    assert all(r["nominal_error_m"] < 0.001 and r["worst_aim_error_m"] < 1 for r in results)

    blocked = Collision.from_triangles(np.array(wall(20, 5) + wall(10, 5), dtype=np.float32))
    assert search(physics, blocked, eyes, target) == []
    narrow = Collision.from_triangles(np.array(wall(20, 0.02), dtype=np.float32))
    assert search(physics, narrow, eyes, target) == []
