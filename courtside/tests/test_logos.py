import base64
import io
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from PIL import Image, PngImagePlugin

from courtside import logos
from courtside.storage import SQLiteStore
from espn.espn_client import EspnClient


SOURCE = 'https://mystique-api.fantasy.espn.com/private-source.png'
NOW = datetime(2026, 10, 24, 12, tzinfo=timezone.utc)


def png():
    output = io.BytesIO()
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text('source', SOURCE)
    Image.new('RGB', (300, 150), 'orange').save(output, 'PNG', pnginfo=metadata)
    return output.getvalue()


@pytest.fixture
def logo_store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    def forbidden(*args, **kwargs): pytest.fail('Logo tests must use a fake image fetch')
    monkeypatch.setattr('urllib.request.urlopen', forbidden)
    monkeypatch.setattr('urllib.request.OpenerDirector.open', forbidden)
    store = SQLiteStore()
    yield store
    store.close()


def test_custom_logo_authenticated_capture_resizes_strips_metadata_and_caches_daily(logo_store):
    calls = []
    def fetch(source):
        calls.append(source)
        return png()
    client = SimpleNamespace(get_image=fetch)
    logo = logos.capture_logo(logo_store, client, SOURCE, NOW)
    assert logo.startswith('data:image/png;base64,') and len(logo) <= 24*1024
    raw = base64.b64decode(logo.split(',', 1)[1])
    with Image.open(io.BytesIO(raw)) as image:
        assert image.size == (96, 48) and not image.info
    assert SOURCE.encode() not in raw
    assert logos.capture_logo(logo_store, client, SOURCE, NOW+timedelta(hours=1)) == logo
    assert calls == [SOURCE]
    assert logos.capture_logo(logo_store, client, SOURCE, NOW+timedelta(days=1)) == logo
    assert calls == [SOURCE, SOURCE]
    assert logos.public_logo(logo) == logo


@pytest.mark.parametrize('source,expected', [
    ('https://g.espncdn.com/logo.svg','https://g.espncdn.com/logo.svg'),
    ('http://g.espncdn.com/logo.svg',None), ('http://custom.invalid/logo',None),
    ('https://user:cookie@g.espncdn.com/logo',None), ('file:///private/logo',None),
    ('data:image/png;base64,broken',None), (None,None)])
def test_logo_cdn_passthrough_and_non_https_rejection_without_fetch(logo_store, source, expected):
    def forbidden(*args): pytest.fail('Must not fetch this source')
    assert logos.capture_logo(logo_store, SimpleNamespace(get_image=forbidden), source, NOW) == expected
    assert logos.public_logo(source) == expected


@pytest.mark.parametrize('failure', ['network','invalid','pillow','oversized'])
def test_logo_failure_caches_null_until_next_day(logo_store, monkeypatch, failure):
    calls = []
    def fetch(source):
        calls.append(source)
        if failure == 'network': raise OSError('private cookie source')
        if failure == 'invalid': return b'not an image'
        return png()
    if failure == 'pillow':
        import sys
        monkeypatch.setitem(sys.modules, 'PIL', None)
    if failure == 'oversized': monkeypatch.setattr(logos, 'MAX_LOGO_BYTES', 30)
    client = SimpleNamespace(get_image=fetch)
    assert logos.capture_logo(logo_store, client, SOURCE, NOW) is None
    assert logos.capture_logo(logo_store, client, SOURCE, NOW) is None
    assert len(calls) == (0 if failure == 'pillow' else 1)


@pytest.mark.parametrize('host,authenticated', [('mystique-api.fantasy.espn.com',True),('custom.invalid',False)])
def test_image_fetch_reuses_account_auth_without_forwarding_cookies_to_other_hosts(monkeypatch, host, authenticated):
    calls = []
    def open_request(request, timeout):
        calls.append((request, timeout))
        return io.BytesIO(png())
    def opener(handler):
        assert handler.redirect_request(None, None, 302, '', {}, 'https://elsewhere.invalid') is None
        return SimpleNamespace(open=open_request)
    monkeypatch.setattr('urllib.request.build_opener', opener)
    client = EspnClient('cookie-secret', 'swid-secret', 1, 2027)
    assert client.get_image(f'https://{host}/logo') == png()
    request, timeout = calls[0]
    assert timeout == 20
    assert request.get_header('Cookie') == ('espn_s2=cookie-secret; SWID=swid-secret' if authenticated else None)


def test_image_fetch_bounds_source_bytes_and_rejects_http(monkeypatch):
    monkeypatch.setattr('urllib.request.build_opener', lambda *args: SimpleNamespace(
        open=lambda *args, **kwargs: io.BytesIO(b'x'*(2*1024*1024+1))))
    client = EspnClient('secret', 'secret', 1, 2027)
    with pytest.raises(ValueError, match='too large'): client.get_image(SOURCE)
    with pytest.raises(ValueError, match='Invalid'): client.get_image('http://custom.invalid/logo')
