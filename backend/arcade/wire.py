"""Private movie protocol adapter. Commons APIs use ordinary JSON."""
import base64
from urllib.parse import unquote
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
OUTCOMES = {"WonGame": "won", "WonByKO": "won_by_ko", "TiedGame": "tied"}
# Battle's standing for a player with no saved Battle: rank 1, two stars.
FIRST_BATTLE = {"rank": 1, "half_stars": 4}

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
    for child in root:
        if child.tag in OUTCOMES and child.text in {"true", "false"}:
            metrics[OUTCOMES[child.tag]] = child.text == "true"
    return metrics, ET.tostring(root, encoding="unicode")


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

def handle(root: ET.Element, session: dict, store, key: bytes, display_name: str = "PLAYER") -> str:
    command = root.tag
    # A guest movie sees the same protocol, but never opens or writes a Commons profile.
    user_id = session["user_id"] if store is not None else None
    # Sessions launched before the catalog existed are Sprint sessions.
    game = session.get("game") or "sprint"
    if game not in INITS:
        raise ValueError("This game has no protocol adapter")
    # Each database read is a network round trip; only login and settings need the profile.
    if command in {"LoginOpenWebRQ", "UpdateUserOpenWebSettingsRQ"}:
        profile = store.profile(user_id) if store is not None else {"settings": DEFAULTS, "legacy_settings": DEFAULT_XML}
    if command == "LoginOpenWebRQ":
        settings = set_handling(profile["legacy_settings"], profile["settings"])
        # The movie's identity is local to this launch, never a Commons account id.
        body = (f'<SessionKey>{escape(root.findtext("SessionId", ""))}</SessionKey>'
                f'<UserOpenWebId>1</UserOpenWebId><UserName>{escape(display_name if store is not None else "GUEST")}</UserName>'
                f'<AvatarURL>0.gif</AvatarURL><Settings>{settings}</Settings>')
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
        values = dict(profile["settings"])
        das_id = int(saved.findtext("CurDas", "9001"))
        arr_id = int(saved.findtext("CurArr", "9007"))
        if not 9000 <= das_id <= 9004 or not 9006 <= arr_id <= 9010:
            raise ValueError("Unsupported handling level")
        values["das_ms"] = DAS[das_id - 9000]
        values["arr_ms"] = ARR[arr_id - 9006]
        if store is not None:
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
