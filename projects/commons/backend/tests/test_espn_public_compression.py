from starlette.applications import Starlette
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from compression import accepted_encodings, has_zstd
from espn.public_compression import PublicPredictionsCompression


def test_public_snapshots_negotiate_compression_and_keep_cache_headers():
    payload = {"matchups": ["snapshot data" * 1000]}

    async def snapshot(request):
        return JSONResponse(payload, headers={"Cache-Control": "public, max-age=300"})

    app = Starlette(routes=[
        Route("/espn/public/predictions/latest", snapshot),
        Route("/arcade/package", snapshot),
        Route("/fridge/library", snapshot),
        Route("/fridge/c/ticket/video.mp4", lambda request: PlainTextResponse("x" * 5000)),
        Route("/other", snapshot),
    ])
    app.add_middleware(PublicPredictionsCompression)
    with TestClient(app) as client:
        for path in ("/espn/public/predictions/latest", "/arcade/package", "/fridge/library"):
            compressed = client.get(path, headers={"Accept-Encoding": "gzip"})
            assert compressed.json() == payload
            assert compressed.headers["content-encoding"] == "gzip"
            assert int(compressed.headers["content-length"]) < 1000
            assert compressed.headers["vary"] == "Accept-Encoding"
            assert compressed.headers["cache-control"] == "public, max-age=300"

            plain = client.get(path, headers={"Accept-Encoding": "identity"})
            assert plain.json() == payload
            assert "content-encoding" not in plain.headers

        # Binary Fridge streams and unrelated routes are never buffered/compressed dynamically.
        assert "content-encoding" not in client.get("/fridge/c/ticket/video.mp4", headers={"Accept-Encoding": "gzip"}).headers
        assert "content-encoding" not in client.get("/other", headers={"Accept-Encoding": "gzip"}).headers


def test_accepted_encodings_respects_zero_quality():
    assert accepted_encodings("zstd, br;q=0.8, gzip;q=0") == {"zstd", "br"}
    assert accepted_encodings("zstd;q=0, gzip") == {"gzip"}


def test_zstd_negotiated_when_available():
    if not has_zstd():
        return
    payload = {"games": ["bath-time" * 400]}

    async def pkg(request):
        return JSONResponse(payload)

    app = Starlette(routes=[Route("/arcade/package", pkg)])
    app.add_middleware(PublicPredictionsCompression)
    with TestClient(app) as client:
        response = client.get("/arcade/package", headers={"Accept-Encoding": "zstd, gzip"})
        assert response.headers["content-encoding"] == "zstd"
        assert "Accept-Encoding" in response.headers["vary"]
