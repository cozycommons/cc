"""Alternate ntfy egress for the perf Worker after a transient delivery failure."""
import asyncio
import hmac
import json
import os
import re
import time

import httpx
from fastapi import APIRouter, HTTPException, Request, Response

router = APIRouter()
NTFY = "https://ntfy.sh/"
MAX_BYTES = 8192


@router.post("/internal/perf/page", include_in_schema=False)
async def relay(request: Request):
    secret = os.getenv("PERF_INGEST_SECRET", "")
    if len(secret) < 32:
        raise HTTPException(503)
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > MAX_BYTES:
            raise HTTPException(413)
        raw.extend(chunk)

    key = hmac.digest(secret.encode(), b"cozy-pager-v1", "sha256").hex()
    expected = hmac.digest(key.encode(), raw, "sha256").hex()
    if not hmac.compare_digest(expected.encode(), request.headers.get("x-cozy-page", "").encode()):
        raise HTTPException(403)
    try:
        body = json.loads(raw)
        sent = body["sent"]
        page = body["page"]
        if type(sent) is not int or abs(time.time() - sent) > 60:
            raise HTTPException(403)
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", page["topic"]):
            raise HTTPException(400)
        payload = {field: page[field] for field in ("topic", "message", "title", "tags", "priority")}
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400) from None

    try:
        async with asyncio.timeout(8), httpx.AsyncClient(
            timeout=6, follow_redirects=False, headers={"User-Agent": "cozy-perf-relay/1"},
        ) as client:
            result = await client.post(NTFY, json=payload)
            if result.status_code == 429 or 500 <= result.status_code < 600:
                raise HTTPException(result.status_code, detail="Notification service unavailable")
            result.raise_for_status()
            receipt = result.json()
            if not isinstance(receipt, dict) or receipt.get("event") != "message" or receipt.get("topic") != payload["topic"]:
                raise HTTPException(502)
    except (httpx.TimeoutException, TimeoutError):
        raise HTTPException(504) from None
    except (httpx.HTTPError, ValueError):
        raise HTTPException(502) from None
    return Response(status_code=204)
