import gzip
import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest


@pytest.fixture
def base_url(tmp_path, monkeypatch):
    from courtside.server import Handler
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown(); server.server_close(); thread.join()


def get(url, **headers):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers)) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def test_json_is_plain_without_accept_encoding_and_gzipped_when_asked(base_url):
    status, headers, plain = get(base_url+"/api/lab")
    assert status == 200 and headers["Content-Encoding"] is None and json.loads(plain)["rows"] == []
    assert headers["Vary"] == "Accept-Encoding" and headers["Cache-Control"] == "no-cache"
    assert int(headers["Content-Length"]) == len(plain)
    status, zipped_headers, zipped = get(base_url+"/api/lab", **{"Accept-Encoding": "br, gzip;q=0.8"})
    assert status == 200 and zipped_headers["Content-Encoding"] == "gzip" and gzip.decompress(zipped) == plain
    assert int(zipped_headers["Content-Length"]) == len(zipped) and zipped_headers["ETag"] != headers["ETag"]
    assert get(base_url+"/api/lab", **{"Accept-Encoding": "gzip;q=0"})[1]["Content-Encoding"] is None


def test_matching_etag_revalidates_with_304_and_a_stale_tag_gets_the_body(base_url):
    tag = get(base_url+"/api/lab")[1]["ETag"]
    status, headers, body = get(base_url+"/api/lab", **{"If-None-Match": f'"other", W/{tag}'})
    assert status == 304 and body == b"" and headers["ETag"] == tag
    zipped_tag = get(base_url+"/api/lab", **{"Accept-Encoding": "gzip"})[1]["ETag"]
    assert get(base_url+"/api/lab", **{"Accept-Encoding": "gzip", "If-None-Match": zipped_tag})[0] == 304
    assert get(base_url+"/api/lab", **{"If-None-Match": zipped_tag})[0] == 200
    assert get(base_url+"/api/lab", **{"If-None-Match": '"stale"'})[0] == 200


def test_build_files_are_gzipped_the_page_revalidates_and_hashed_assets_stay_cached(base_url):
    status, headers, page = get(base_url+"/index.html", **{"Accept-Encoding": "gzip"})
    if status == 404:
        pytest.skip("frontend not built")
    assert headers["Cache-Control"] == "no-cache" and headers["Content-Encoding"] == "gzip"
    html = gzip.decompress(page).decode()
    assert get(base_url+"/index.html", **{"Accept-Encoding": "gzip", "If-None-Match": headers["ETag"]})[0] == 304
    asset = html.split('src="', 1)[1].split('"', 1)[0]
    status, headers, script = get(base_url+asset, **{"Accept-Encoding": "gzip"})
    assert status == 200 and headers["Content-Encoding"] == "gzip"
    assert headers["Cache-Control"] == "private, max-age=31536000, immutable"
    assert get(base_url+asset)[2] == gzip.decompress(script)
