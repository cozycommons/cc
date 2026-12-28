import os
from pathlib import Path
import subprocess
import sys

import pytest

BACKEND = Path(__file__).resolve().parents[2]
MEDIA = ('numpy', 'scipy', 'imageio_ffmpeg', 'yt_dlp')


def loaded_after(code, data):
    result = subprocess.run([sys.executable, '-c', code + '\nimport sys; print(*sys.modules)'], cwd=BACKEND,
                            env={**os.environ, 'CROWDSET_DATA_DIR': str(data)}, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return set(result.stdout.split())


SERVE = '''
from starlette.testclient import TestClient
from crowdset.app import create_app
from pathlib import Path
with TestClient(create_app(Path({root!r})), base_url='http://localhost', client=('127.0.0.1', 1)) as api:
    assert api.get('/crowdset/health').status_code == 200
    created = api.post('/crowdset/sets', json={{'name': 'Night'}}).json()
    assert [item['id'] for item in api.get('/crowdset/sets').json()] == [created['id']]
'''


@pytest.mark.parametrize('code', [
    'import crowdset.app, crowdset.remote, crowdset.r2',  # What startup loads with CROWDSET_REMOTE_WORKER=1.
    SERVE,
    'import crowdset.youtube',  # The import subprocess loads the downloader itself, but no analysis.
])
def test_api_does_not_load_media_libraries(code, tmp_path):
    loaded = loaded_after(code.format(root=str(tmp_path)) if code is SERVE else code, tmp_path)
    assert not loaded & set(MEDIA)


def test_r2_signing_does_not_load_the_botocore_client(tmp_path):
    assert not loaded_after('import crowdset.r2', tmp_path) & {'botocore.credentials', 'botocore.endpoint'}


def test_worker_still_finds_everything_it_uses():
    from crowdset import audio, storage, video, worker
    assert worker.write_json is storage.write_json
    assert audio.probe is worker.probe is video.probe_duration
