"""Short-lived movie capabilities for guest play, never database sessions."""
import secrets
import time
from uuid import uuid4

import jwt

# A dot cannot occur in the URL-safe tokens used by signed-in launches.
PREFIX = "g."
# A process restart ends guest launches. Never use the package's wire key here.
_KEY = secrets.token_bytes(32)
_LIFETIME_SECONDS = 6 * 3600


def launch(game: str, digest: str) -> dict:
    launch_id = str(uuid4())
    token = jwt.encode(
        {"id": launch_id, "game": game, "package_digest": digest,
         "exp": int(time.time()) + _LIFETIME_SECONDS},
        _KEY, algorithm="HS256",
    )
    return {"id": launch_id, "token": PREFIX + token}


def session(token: str) -> dict | None:
    if not token.startswith(PREFIX) or len(token) > 512:
        return None
    try:
        return jwt.decode(token.removeprefix(PREFIX), _KEY, algorithms=["HS256"],
                          options={"require": ["exp", "id", "game", "package_digest"]})
    except jwt.InvalidTokenError:
        return None
