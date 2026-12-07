"""Loopback-only browser fixture for real guest Arcade routes, without a database."""
import os
from pathlib import Path
import re
import socket
import sys

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
import uvicorn

from arcade import routes

dist = Path(sys.argv[1])
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
port = listener.getsockname()[1]
frontend = f"http://127.0.0.1:{port}"
os.environ["CORS_EXTRA_ORIGINS"] = frontend
os.environ.pop("ARCADE_PLAYER_ORIGIN", None)
app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=[frontend],
                   allow_methods=["GET", "POST"], allow_headers=["content-type"])
app.dependency_overrides[routes.store] = object
app.include_router(routes.router, prefix="/arcade")


@app.get("/arcade")
def lobby():
    # Use the real generated production policy, including worker and frame sources.
    config = (dist / "nginx.conf").read_text()
    policy = re.search(r'^\s*~\*\^/arcade/\?\$ "([^"]+)";', config, re.M)
    if not policy:
        raise RuntimeError("Arcade CSP missing from the frontend build")
    return FileResponse(dist / "index.html", headers={"Content-Security-Policy": policy[1]})


app.mount("/", StaticFiles(directory=dist, html=True, check_dir=False))
print(port, flush=True)
uvicorn.Server(uvicorn.Config(app, log_level="warning")).run(sockets=[listener])
