"""Every test starts with isolated local state, including worker telemetry."""
import os
import tempfile
from types import SimpleNamespace

import pytest

# Session-wide fallback: a thread or subprocess that outlives its test's monkeypatch must
# never resolve the owner's real data directory (a `fixture` account reached production 2026-11-11).
os.environ['COURTSIDE_DATA_DIR'] = tempfile.mkdtemp(prefix='courtside-tests-')


@pytest.fixture(autouse=True)
def isolated_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path / 'runtime'))


@pytest.fixture(autouse=True)
def gateway_transport(monkeypatch):
    import urllib.request
    from espn import reads
    monkeypatch.setattr(reads, 'LIMITS', {name: (0, 1) for name in reads.LIMITS})
    monkeypatch.setattr(reads, 'authenticated_open', lambda request, **kw: urllib.request.urlopen(request, **kw))
    yield
    reads._gateways.clear()


@pytest.fixture(autouse=True)
def offline_injury_feed(monkeypatch):
    """Captures fall back to the default availability rule unless a test supplies a feed."""
    from espn import injuries
    from espn.espn_client import EspnError

    def offline(**kwargs):
        raise EspnError('Public NBA injury feed unavailable')
    monkeypatch.setattr(injuries, 'fetch', offline)


@pytest.fixture(autouse=True)
def offline_birthdates(monkeypatch):
    """Radar's weekly roster read stays offline; tests that need ages save them directly."""
    from courtside import birthdates
    from espn.espn_client import EspnError

    def offline(team):
        raise EspnError('Public NBA roster unavailable')
    monkeypatch.setattr(birthdates, 'fetch_roster', offline)


@pytest.fixture(autouse=True)
def legacy_autopilot_scenarios(request, monkeypatch):
    """Scenarios written before observed-v1 and stream-worth-v1 (owner 2026-11-21) have no box lines or schedule for
    their free agents, so they run with both off; tests marked `owner_rules` keep the production defaults (on)."""
    if request.node.get_closest_marker('owner_rules'):
        return
    from courtside import autopilot
    monkeypatch.setitem(autopilot.DEFAULTS, 'observed', 'off')
    monkeypatch.setitem(autopilot.DEFAULTS, 'stream_worth', 'off')


@pytest.fixture(autouse=True)
def offline_player_notes(monkeypatch):
    """whatif's RotoWire notes stay offline; tests that need one stub player_notes.fetch."""
    from courtside import player_notes
    monkeypatch.setattr(player_notes, 'fetch', lambda pid: None)


@pytest.fixture
def archive_disk_space(monkeypatch):
    from nbastats import archive

    monkeypatch.setattr(archive.shutil, 'disk_usage', lambda path: SimpleNamespace(free=100 * archive.GIB))
