"""A no-eval bridge for the verified unranked Practice movies."""
import gzip
import hashlib
from functools import cached_property

PLAYER = "ruffle-practice-v1.js"
# The last published standalone package verified for both hosted Practice modes.
# The native shell can move forward independently of these two labs.
STANDALONE_VERSION = "183ebd5d1eb03afa7c95a0ca11e1babb8190516447cc5120655e0619c3aa4abd"
SPRINT_DIGEST = "edc658eaa339837685c86701e33332bd8feb59e6ea4444cf8ff960c65c4b18bf"
BATTLE_DIGEST = "197f18ac3e245e91ebd65ebaac810682568e8f3344d6a9ee5ea1ea6c8b781adb"
MODES = {"practice": ("sprint", "Practice"), "battle-practice": ("battle", "Battle Practice")}
RUFFLE_DIGEST = "7c7a667ef6734f90ad28bb6b0de91206de484c4f3c0979548b177be6823a6718"
STOCK = b'function Dj(a,A){return new Function(`return (${a})(...arguments);`)(...A)}'
LOOKUP = b'function Dj(a,A){return globalThis.arcadePracticeCall?.(a,A)}'


class PracticePlayer:
    def __init__(self, source: bytes):
        self.script = source.replace(STOCK, LOOKUP, 1)

    @cached_property
    def compressed(self) -> bytes:
        return gzip.compress(self.script, compresslevel=6, mtime=0)


def movie(bundle, game_id: str) -> dict | None:
    expected = {"sprint": SPRINT_DIGEST, "battle": BATTLE_DIGEST}[game_id]
    game = bundle.game(game_id) if bundle.trusted else None
    asset = bundle.manifest.get("assets", {}).get(game["entry"], {}) if game else {}
    return game if asset.get("file") == expected else None


def player(bundle) -> PracticePlayer | None:
    # A replacement package can opt in by carrying the same verified files.
    if not bundle.trusted or not (getattr(bundle, "shell", None) or any(movie(bundle, game) for game in ("sprint", "battle"))):
        return None
    try:
        source = (bundle.root / "player" / "ruffle.js").read_bytes()
    except OSError:
        return None
    if hashlib.sha256(source).hexdigest() != RUFFLE_DIGEST or source.count(STOCK) != 1:
        return None
    return PracticePlayer(source)
