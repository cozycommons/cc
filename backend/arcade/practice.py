"""A no-eval bridge for the verified Sprint build's unranked Practice mode."""
import gzip
import hashlib
from functools import cached_property

PLAYER = "ruffle-practice-v1.js"
SPRINT_DIGEST = "edc658eaa339837685c86701e33332bd8feb59e6ea4444cf8ff960c65c4b18bf"
RUFFLE_DIGEST = "7c7a667ef6734f90ad28bb6b0de91206de484c4f3c0979548b177be6823a6718"
STOCK = b'function Dj(a,A){return new Function(`return (${a})(...arguments);`)(...A)}'
LOOKUP = b'function Dj(a,A){return globalThis.arcadePracticeCall?.(a,A)}'


class PracticePlayer:
    def __init__(self, source: bytes):
        self.script = source.replace(STOCK, LOOKUP, 1)

    @cached_property
    def compressed(self) -> bytes:
        return gzip.compress(self.script, compresslevel=6, mtime=0)


def player(bundle) -> PracticePlayer | None:
    # Only this exact Sprint movie and player were checked together under CSP.
    # Another package can opt in automatically by carrying the same verified files.
    sprint = bundle.game("sprint") if bundle.trusted else None
    entry = bundle.manifest.get("assets", {}).get(sprint["entry"], {}) if sprint else {}
    if entry.get("file") != SPRINT_DIGEST:
        return None
    try:
        source = (bundle.root / "player" / "ruffle.js").read_bytes()
    except OSError:
        return None
    if hashlib.sha256(source).hexdigest() != RUFFLE_DIGEST or source.count(STOCK) != 1:
        return None
    return PracticePlayer(source)
