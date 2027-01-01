"""Private movie protocol adapter. Commons APIs use ordinary JSON."""
import base64
import hashlib
import hmac
import os
import secrets
from functools import cache
from urllib.parse import unquote
from uuid import UUID, uuid4
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

from cryptography.hazmat.decrepit.ciphers.algorithms import Blowfish
from cryptography.hazmat.primitives.ciphers import Cipher, modes
from cryptography.hazmat.primitives.padding import PKCS7

from .store import DEFAULTS, DEFAULT_XML

DAS = [280, 200, 150, 133, 120]
ARR = [50, 35, 17, 7, 0]
PRIVATE_FIELDS = {"SessionId", "SessionToken", "GameToken", "Ip", "Timestamp", "LoginId"}
# The record request each game sends when a run ends, by game id.
RECORDS = {"sprint": "CreateSprintGameRecordRQ", "marathon": "CreateMarathonGameRecordRQ",
           "battle": "CreateBattleBucketGameRecordRQ"}
INITS = {"sprint": "GameInitSprintRQ", "marathon": "GameInitMarathonRQ", "battle": "GameInitBattleRQ"}
CALLS = {"LoginOpenWebRQ", "GameStartRQ", "UpdateUserOpenWebSettingsRQ", "GameCompletedRQ",
         *RECORDS.values(), *INITS.values()}
# Neutral run-summary names for the movie's record fields.
METRICS = {"Score": "score", "TimeInMS": "elapsed_ms", "LinesCleared": "lines",
           "Tetriminos": "pieces", "Notris": "four_line_clears", "Combos": "combos",
           "MaxCombos": "max_combo", "Singles": "singles", "Doubles": "doubles", "Triples": "triples",
           "Level": "level", "KOs": "kos", "GarbageLinesSent": "garbage_sent",
           "CurrentRank": "rank", "CurrentHalfStar": "half_stars"}
MAX_INTEGER = 2**31 - 1
# A number outside what the movie can send is dropped, so it never reaches a standing. Ranks.as has 30 ranks of 5 stars.
METRIC_LIMITS = {"elapsed_ms": (1, MAX_INTEGER), "level": (0, MAX_INTEGER), "rank": (1, 30), "half_stars": (0, 10)}
SPRINT_LINES = 40
# Forty lines take 100 pieces; the fastest players need about 13 seconds.
FASTEST_SPRINT_MS = 10_000
OUTCOMES = {"WonGame": "won", "WonByKO": "won_by_ko", "TiedGame": "tied"}
# A Battle record's MatchType (absent in records from before the movie sent it).
MATCH_TYPES = {"timed", "last-one-standing"}
OPPONENT_NAME_LIMIT = 64
# Battle's standing for a player with no saved Battle: rank 1, two stars.
FIRST_BATTLE = {"rank": 1, "half_stars": 4}
SHELL = "blocks-shell"
NATIVE_SETTINGS = {"DasMs": range(0, 301, 20), "ArrMs": range(0, 101, 20),
                   "Sdf": range(41), "FrameRate": (0, 60, 100, 144, 240)}
# The movie compares this millisecond timestamp with its browser copy.
SAVED_AT = "SavedAt"
# Avatar tiles are images/avatars/<n>.gif in the private package. 0.gif is the
# guest tile; a signed-in player who has not chosen one gets DEFAULT_AVATAR.
GUEST_AVATAR = "0.gif"
DEFAULT_AVATAR = "1.gif"


@cache
def _owner_key() -> bytes:
    """Read on first use, after .env.local is loaded, so every API worker agrees.

    Without a service key the owner changes when the process restarts. The movie
    then prefers the account's settings over its browser copy, which is safe.
    """
    configured = os.getenv("SUPABASE_SERVICE_KEY")
    if not configured:
        return secrets.token_bytes(32)
    return hmac.new(b"arcade-settings-owner/v1", configured.encode(), hashlib.sha256).digest()


def settings_owner(user_id: str) -> str:
    """An opaque, stable tag for one account's settings in a shared browser.

    The movie keeps its browser copy of the settings under this tag and plays it
    only for the same tag, because UserOpenWebId is 1 for every player.
    """
    return hmac.new(_owner_key(), user_id.encode(), hashlib.sha256).hexdigest()[:32]


def encrypt(text: str, key: bytes) -> str:
    padder = PKCS7(64).padder()
    data = padder.update(text.encode()) + padder.finalize()
    cipher = Cipher(Blowfish(key), modes.ECB()).encryptor()
    return base64.b64encode(cipher.update(data) + cipher.finalize()).decode()

def decrypt(text: str, key: bytes) -> str:
    data = base64.b64decode(text, validate=True)
    cipher = Cipher(Blowfish(key), modes.ECB()).decryptor()
    data = cipher.update(data) + cipher.finalize()
    unpadder = PKCS7(64).unpadder()
    return (unpadder.update(data) + unpadder.finalize()).decode()

def parse_xml(text: str) -> ET.Element:
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper():
        raise ValueError("Unsupported XML declaration")
    return ET.fromstring(text)

def decode(body: bytes, key: bytes) -> ET.Element:
    text = body.decode()
    if text.startswith("encryptedXml="):
        text = decrypt(unquote(text.removeprefix("encryptedXml=").strip()), key)
    elif text.startswith("xml="):
        text = text.removeprefix("xml=")
    else:
        raise ValueError("Unsupported game request")
    root = parse_xml(text)
    if root.tag not in CALLS:
        raise ValueError("Unsupported game operation")
    return root

def set_handling(xml: str, settings: dict) -> str:
    root = parse_xml(xml)
    for name, value in (("CurDas", 9000 + DAS.index(settings["das_ms"])),
                        ("CurArr", 9006 + ARR.index(settings["arr_ms"]))):
        element = root.find(name)
        if element is None:
            element = ET.SubElement(root, name)
        element.text = str(value)
    return ET.tostring(root, encoding="unicode")

def response(command: str, body: str = "") -> str:
    return f'<?xml version="1.0"?><{command[:-2]}RS><Success>true</Success>{body}</{command[:-2]}RS>'

def metrics_and_record(root: ET.Element) -> tuple[dict, str]:
    for parent in root.iter():
        for child in list(parent):
            if child.tag in PRIVATE_FIELDS:
                parent.remove(child)
    metrics = {METRICS[child.tag]: int(child.text) for child in root.iter()
               if child.tag in METRICS and child.text and child.text.isdigit() and len(child.text) <= 16}
    for name, (low, high) in METRIC_LIMITS.items():
        if name in metrics and not low <= metrics[name] <= high:
            del metrics[name]
    if (root.tag == RECORDS["sprint"] and metrics.get("lines", 0) >= SPRINT_LINES
            and metrics.get("elapsed_ms", FASTEST_SPRINT_MS) < FASTEST_SPRINT_MS):
        del metrics["elapsed_ms"]
    for child in root:
        if child.tag in OUTCOMES and child.text in {"true", "false"}:
            metrics[OUTCOMES[child.tag]] = child.text == "true"
    if (match_type := root.findtext("MatchType")) in MATCH_TYPES:
        metrics["match_type"] = match_type
    opponent = (root.findtext("Opponent") or "").strip()
    if opponent and len(opponent) <= OPPONENT_NAME_LIMIT and opponent.isprintable():
        metrics["opponent"] = opponent
    return metrics, ET.tostring(root, encoding="unicode")


def grid_ms(value: int) -> int:
    """Half up to the 20 ms grid, as the movie's Math.round puts handling on it."""
    return (value + 10) // 20 * 20


def handling(settings: dict, legacy_settings: str | None) -> dict:
    """The DAS and ARR the movie plays and its Settings show: the player's own DasMs and
    ArrMs, or without them the ladder step (CurDas/CurArr) on the 20 ms grid, so a new
    account's 9001/9007 is 200/40."""
    saved = parse_xml(legacy_settings) if legacy_settings else None
    result = {}
    for native, name in (("DasMs", "das_ms"), ("ArrMs", "arr_ms")):
        value = saved.findtext(".//" + native) if saved is not None else None
        result[name] = grid_ms(int(value) if value and value.isdecimal() else settings[name])
    return result


def standing(game: str, row: dict | None) -> str:
    """The movie's account state for one game, from the player's standing row.

    The row is kept by the database as records arrive (migration 0098). Battle
    promotes and demotes itself and reports the result in each record, so its
    latest record is the standing. Sprint and Marathon show bests.
    """
    row = row or {}
    if game == "battle":
        rank, half_stars = row.get("rank"), row.get("half_stars")
        if rank is None or half_stars is None:
            rank, half_stars = FIRST_BATTLE["rank"], FIRST_BATTLE["half_stars"]
        return f"<HalfStars>{half_stars}</HalfStars><Rank>{rank}</Rank>"
    if game == "marathon":
        return f"<BestScore>{row.get('best_score') or 0}</BestScore><BestLevel>{row.get('best_level') or 0}</BestLevel>"
    return f"<HalfStars>4</HalfStars><Rank>1</Rank><BestTime>{row.get('best_time_ms') or 0}</BestTime>"

def native_settings(saved: ET.Element, previous: str, shell: bool) -> None:
    """A legacy movie's settings save must not erase settings it cannot edit."""
    existing = None if shell else parse_xml(previous)
    for name, allowed in (NATIVE_SETTINGS | {SAVED_AT: None}).items():
        elements = saved.findall(name)
        if shell:
            if not elements:
                continue
            value = elements[0].text or ""
            limit = 13 if name == SAVED_AT else 3
            if (len(elements) != 1 or len(elements[0]) or not value.isascii() or not value.isdecimal()
                    or len(value) > limit or (allowed is not None and int(value) not in allowed)):
                raise ValueError("Unsupported native game setting")
        else:
            for element in elements:
                saved.remove(element)
            if (value := existing.findtext(name)) is not None:
                ET.SubElement(saved, name).text = value


def handle_shell(root: ET.Element, session: dict, store, key: bytes, products: dict) -> str:
    """Use the private package's product mapping for starts, not the launch card."""
    command = root.tag
    if command in {"LoginOpenWebRQ", "UpdateUserOpenWebSettingsRQ"}:
        return handle(root, {**session, "game": "sprint"}, store, key, shell_settings=True)
    if command == "GameCompletedRQ":
        # This legacy notice does not identify a run. Only the scored record can
        # complete a shell run, especially if Retry has already started another.
        return response(command)
    if command == "GameStartRQ":
        game = products.get(root.findtext("ProductId"))
        if not isinstance(game, str) or game not in INITS:
            raise ValueError("Unknown shell mode")
        run_id = store.start_shell_run(session, game) if store is not None else str(uuid4())
        return response(command, f"<GameToken>{run_id}</GameToken><Points>0</Points><Rubies>0</Rubies>")
    if game := next((mode for mode, init in INITS.items() if init == command), None):
        if game not in products.values():
            raise ValueError("Unknown shell mode")
        return handle(root, {**session, "game": game}, store, key)
    if game := next((mode for mode, record in RECORDS.items() if record == command), None):
        if game not in products.values():
            raise ValueError("Unknown shell mode")
        value = root.findtext("GameToken", "")
        if len(value) != 36 or str(UUID(value)) != value:
            raise ValueError("Missing shell run identity")
        if store is not None:
            metrics, record = metrics_and_record(root)
            store.save_shell_record(session, value, game, metrics, record)
        return response(command)
    raise ValueError("Unsupported shell game operation")


def handle(root: ET.Element, session: dict, store, key: bytes, *, shell_settings: bool = False) -> str:
    command = root.tag
    # A guest movie sees the same protocol, but never opens or writes a Commons profile.
    user_id = session["user_id"] if store is not None else None
    # Sessions launched before the catalog existed are Sprint sessions.
    game = session.get("game") or "sprint"
    if game not in INITS:
        raise ValueError("This game has no protocol adapter")
    # Each database read is a network round trip; only login and settings need the profile.
    if command == "LoginOpenWebRQ":
        profile = store.profile(user_id) if store is not None else {"settings": DEFAULTS, "legacy_settings": DEFAULT_XML}
        settings = set_handling(profile["legacy_settings"], profile["settings"])
        if store is None:
            # A guest has no account copy, so the movie always plays its browser copy.
            name, avatar, owner = "GUEST", GUEST_AVATAR, ""
        else:
            name = store.display_name(user_id) or "PLAYER"
            avatar = profile.get("avatar") or DEFAULT_AVATAR
            owner = f"<SettingsOwner>{settings_owner(user_id)}</SettingsOwner>"
        # The movie's identity is local to this launch, never a Commons account id.
        body = (f'<SessionKey>{escape(root.findtext("SessionId", ""))}</SessionKey>'
                f'<UserOpenWebId>1</UserOpenWebId><UserName>{escape(name)}</UserName>'
                f'<AvatarURL>{escape(avatar)}</AvatarURL>{owner}<Settings>{settings}</Settings>')
    elif command in INITS.values():
        if command != INITS[game]:
            raise ValueError("Game mode does not match its launch")
        items = "".join(f"<UserAccessory><Accessory><Id>{i}</Id><IsNew>false</IsNew>"
                        "<Name>Handling</Name><PriceInPoints>0</PriceInPoints><Type>9</Type>"
                        "</Accessory></UserAccessory>" for i in range(9000, 9012))
        body = (standing(game, store.standing(user_id, game) if store is not None else None) + "<HasPlayedToday>false</HasPlayedToday>"
                f"<BestScoreToday>false</BestScoreToday><UserAccessories>{items}</UserAccessories>")
    elif command == "GameStartRQ":
        run_id = store.start_run(session) if store is not None else session["id"]
        body = f"<GameToken>{run_id}</GameToken><Points>0</Points><Rubies>0</Rubies>"
    elif command == "UpdateUserOpenWebSettingsRQ":
        saved = parse_xml(root.findtext("Settings", ""))
        if saved.tag != "UserSettings":
            raise ValueError("Invalid settings")
        das_id = int(saved.findtext("CurDas", "9001"))
        arr_id = int(saved.findtext("CurArr", "9007"))
        if not 9000 <= das_id <= 9004 or not 9006 <= arr_id <= 9010:
            raise ValueError("Unsupported handling level")
        if store is not None:
            with store.user_lock(user_id):
                profile = store.profile(user_id)
                values = dict(profile["settings"])
                values["das_ms"] = DAS[das_id - 9000]
                values["arr_ms"] = ARR[arr_id - 9006]
                native_settings(saved, profile["legacy_settings"], shell_settings)
                store.save_profile(user_id, values, ET.tostring(saved, encoding="unicode"))
        body = ""
    elif command in RECORDS.values():
        if command != RECORDS[game]:
            raise ValueError("Game mode does not match its launch")
        if store is not None:
            metrics, record = metrics_and_record(root)
            store.save_run(session, metrics, record)
        body = ""
    elif command == "GameCompletedRQ":
        if store is not None:
            store.save_run(session, {child.tag: child.text for child in root if child.tag in {"GameLength", "GameLevel"}})
        body = ""
    else:
        raise ValueError("Unsupported game operation")
    return response(command, body)
