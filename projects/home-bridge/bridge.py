"""Outbound Smart Home simulator and Home Assistant bridge. Python 3.10+."""

import argparse
import getpass
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import sys
import time
import warnings
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID

CONFIG = Path.home() / ".config" / "cozy"
ENTITY = re.compile(r"(light|switch|sensor|binary_sensor)\.[a-z][a-z0-9_]*")
SERVICES = {
    ("light", "on"): "/api/services/light/turn_on",
    ("light", "off"): "/api/services/light/turn_off",
    ("switch", "on"): "/api/services/switch/turn_on",
    ("switch", "off"): "/api/services/switch/turn_off",
}
LAN = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
MAX_BYTES = 4 * 1024 * 1024
MAX_DEVICES = 120
AUTHORIZATION = "Authorization"
BRIDGE_HEADER = "X-Cozy-Bridge-Token"
APP_HOST = "smart-home.cozycommons.dev"
LEGACY_HOST = "api.cozycommons.dev"
MIN_INTERVAL, MAX_INTERVAL = 3, 60
# Cloud requests outlast the Cozy Apps edge's 2 second retry window. Both limits stay under
# the 10 seconds a claimed command remains valid.
CLOUD_TIMEOUT, HA_TIMEOUT = 6, 3


class Revoked(Exception):
    pass


class Unavailable(Exception):
    pass


class RejectedPayload(Unavailable):
    pass


class ConfigError(ValueError):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid arguments. Supply credentials outside the command line.\n")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def origin(url, *, ha=False):
    parsed = urlsplit(url)
    host = parsed.hostname
    if (not host or parsed.scheme not in ("http", "https") or parsed.path not in ("", "/")
            or parsed.port == 0 or not url.isascii() or re.search(r"[\x00-\x20\x7f\\@?#%]", url)):
        raise ValueError("Invalid origin")
    if host not in ("localhost", "127.0.0.1", "::1"):
        if ha:
            addr = ipaddress.ip_address(host)
            if not any(addr in network for network in LAN):
                raise ValueError("Use a private address")
        elif parsed.scheme != "https":
            raise ValueError("HTTPS required")
    authority = f"[{host}]" if ":" in host else host
    if parsed.port:
        authority += f":{parsed.port}"
    return f"{parsed.scheme}://{authority}"


def token_header(url, choice=None):
    """The header that carries the home token. The Cozy Apps edge removes Authorization."""
    host = urlsplit(url).hostname
    if not choice:
        return BRIDGE_HEADER if host == APP_HOST else AUTHORIZATION
    header = next((h for h in (AUTHORIZATION, BRIDGE_HEADER) if choice.strip().lower() == h.lower()), None)
    if not header:
        raise ConfigError(f"Choose {AUTHORIZATION} or {BRIDGE_HEADER} as the token header.")
    required = {APP_HOST: BRIDGE_HEADER, LEGACY_HOST: AUTHORIZATION}.get(host, header)
    if header != required:
        raise ConfigError(f"{host} only accepts the token in {required}. Remove --header and COZY_BRIDGE_HEADER.")
    return header


def poll_interval(url, choice=None):
    """Seconds between polls. Every poll of the Cozy App counts against a daily request limit."""
    if not choice:
        return 5 if urlsplit(url).hostname == APP_HOST else 3
    try:
        seconds = float(choice)
    except ValueError:
        seconds = math.nan
    if not math.isfinite(seconds):
        raise ConfigError(f"Set the interval to a number of seconds from {MIN_INTERVAL} to {MAX_INTERVAL}.")
    return min(max(seconds, MIN_INTERVAL), MAX_INTERVAL)


class Client:
    def __init__(self, url, token, *, ha=False, header=AUTHORIZATION):
        self.url = origin(url, ha=ha)
        self.token = token
        self.header = header
        self.timeout = HA_TIMEOUT if ha else CLOUD_TIMEOUT
        # The Cozy App serves the bridge under /api. The shared Commons API does not.
        self.prefix = "/api" if header == BRIDGE_HEADER else ""
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, path, payload=None):
        data = None if payload is None else json.dumps(payload, allow_nan=False).encode()
        request = Request(self.url + self.prefix + path, data,
                          {"Content-Type": "application/json", "User-Agent": "cozy-home-bridge"})
        request.add_unredirected_header(
            self.header, self.token if self.header == BRIDGE_HEADER else "Bearer " + self.token)
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read(MAX_BYTES + 1)
                if len(raw) > MAX_BYTES:
                    raise Unavailable()
                return json.loads(raw)
        except HTTPError as error:
            error.close()
            if error.code == 401:
                raise Revoked() from None
            if error.code in (413, 422):
                raise RejectedPayload() from None
            raise Unavailable() from None
        except (OSError, URLError, http.client.HTTPException, ValueError, RecursionError):
            raise Unavailable() from None


def home_token():
    path = CONFIG / "home-bridge-token"
    token = os.getenv("COZY_HOME_TOKEN") or os.getenv("COZY_HOME_INGEST_TOKEN")
    save = False
    if not token:
        if path.exists():
            if os.name == "posix" and (path.is_symlink() or path.stat().st_mode & 0o077):
                raise ValueError("Unsafe token file permissions")
            token = path.read_text(encoding="utf-8").strip()
        else:
            if not sys.stdin.isatty():
                raise ValueError("Set COZY_HOME_TOKEN")
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                token = getpass.getpass("Cozy Home token: ").strip()
            save = os.name == "posix"
    if not re.fullmatch(r"cch_[A-Za-z0-9_-]{16,124}", token):
        raise ValueError("Invalid token")
    if save:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
            file.write(token)
    return token


def starter(rows):
    result = {}
    for row in rows:
        entity = row.get("entity_id")
        if isinstance(entity, str) and len(entity) <= 120 and ENTITY.fullmatch(entity):
            result[entity] = {"name": entity.split(".")[1].replace("_", " ").title()[:80],
                              "room": "unassigned", "control": "none"}
    return result


def load_config(path):
    try:
        config = json.loads(path.read_bytes())
    except FileNotFoundError:
        raise ConfigError("Config file not found. Save the output of ha --list and use --config PATH.") from None
    except OSError:
        raise ConfigError("Cannot read config file. Check --config PATH and file permissions.") from None
    except (ValueError, RecursionError):
        raise ConfigError("Invalid JSON. Save the config as UTF-8 or UTF-16 JSON from ha --list.") from None
    if not isinstance(config, dict) or not 1 <= len(config) <= MAX_DEVICES:
        raise ConfigError(f"Keep 1 to {MAX_DEVICES} devices in a single JSON object. Remove unwanted entries.")
    for index, (entity, item) in enumerate(config.items(), 1):
        if (len(entity) > 120 or not ENTITY.fullmatch(entity) or not isinstance(item, dict)
                or set(item) != {"name", "room", "control"}
                or item["control"] not in ("none", "off", "on_off")
                or (not entity.startswith(("light.", "switch.")) and item["control"] != "none")
                or any(not isinstance(item[k], str) or not item[k].strip() or len(item[k]) > size
                       for k, size in (("name", 80), ("room", 40)))):
            raise ConfigError(
                f"Invalid device entry {index}. Check the ID against ha --list, name (1-80 characters), "
                "room (1-40) and control (none, off or on_off). Sensors require none."
            )
    return config


def mock_devices():
    rows = [
        ("light.living_lamp", "Living lamp", "living_room", "light", "on", "on_off", {"brightness_pct": 65}),
        ("light.office_lamp", "Desk lamp", "living_room", "light", "off", "on_off", {"brightness_pct": 80}),
        ("light.bedroom_lamp", "Bedside lamp", "bedroom", "light", "off", "on_off", {"brightness_pct": 40}),
        ("light.kitchen", "Counter lights", "kitchen", "light", "on", "on_off", {"brightness_pct": 90}),
        ("media_player.living", "Speaker", "living_room", "speaker", "idle", "none", {}),
        ("sensor.temperature", "Temperature", "bedroom", "climate", "72", "none", {"temp_f": 72}),
        ("binary_sensor.leak", "Leak sensor", "bathroom", "leak", "dry", "none", {"battery_pct": 97}),
        ("switch.kitchen_cooking", "Cooking plug", "kitchen", "plug", "on", "off", {}),
    ]
    return {entity: {"entity_id": entity, "name": name, "room": room, "category": category,
                     "state": state, "hardware_status": "simulated", "attributes": {"control": policy, **attrs}}
            for entity, name, room, category, state, policy, attrs in rows}


def brightness_percent(row):
    attrs = row.get("attributes")
    if not isinstance(attrs, dict):
        return None
    raw = attrs.get("brightness")
    if type(raw) is int and 0 <= raw <= 255:
        return 100 * raw / 255
    percent = attrs.get("brightness_pct")
    return percent if type(percent) in (int, float) and 0 <= percent <= 100 else None


def live_device(entity, config, row):
    domain = entity.split(".")[0]
    attrs = {"control": config["control"]}
    state = row.get("state")
    if state not in ("on", "off", "unknown", "unavailable"):
        try:
            number = float(state)
            state = str(number) if domain == "sensor" and math.isfinite(number) else "unknown"
        except (ValueError, TypeError, OverflowError):
            state = "unknown"
    brightness = brightness_percent(row)
    if domain == "light" and brightness is not None:
        attrs["brightness_pct"] = round(brightness)
    return {"entity_id": entity, "name": config["name"], "room": config["room"],
            "category": {"switch": "plug", "light": "light"}.get(domain, "sensor"),
            "hardware_status": "live", "state": state, "attributes": attrs}


class Apartment:
    def __init__(self, ha=None, config=None):
        self.ha = ha
        if ha is None:
            self.mode = "simulated"
            self.devices = mock_devices()
            self.config = {e: d["attributes"] for e, d in self.devices.items()}
        else:
            if not config:
                raise ValueError("Local allowlist required")
            self.mode = "live"
            self.config = config

    def snapshot(self):
        if self.ha is None:
            devices = list(self.devices.values())
        else:
            states = {d["entity_id"]: d for d in self.ha.request("/api/states")}
            devices = [live_device(e, c, states.get(e, {})) for e, c in self.config.items()]
        return {"source_mode": self.mode, "devices": devices, "summary": {}}

    def apply(self, entity, state, brightness):
        service = SERVICES.get((entity.split(".")[0], state))
        control = self.config.get(entity, {}).get("control")
        if not service or not (control == "on_off" or (control == "off" and state == "off")):
            return "refused"
        payload = {"entity_id": entity}
        if brightness is not None:
            payload["brightness_pct"] = brightness
        if self.ha is None:
            self.devices[entity]["state"] = state
            if brightness is not None:
                self.devices[entity]["attributes"]["brightness_pct"] = brightness
            return state
        post_failed = False
        try:
            self.ha.request(service, payload)
        except Unavailable:
            post_failed = True
        try:
            row = self.ha.request("/api/states/" + entity)
        except Unavailable:
            return "error" if brightness is not None and post_failed else "unreachable"
        observed = row.get("state")
        if brightness is not None:
            actual = brightness_percent(row)
            if post_failed or actual is None or abs(actual - brightness) > 1:
                return "error"
        return observed if observed in ("on", "off") else "error"

    def execute(self, command, received):
        entities = command["entity_ids"]
        state = command["state"]
        brightness = command.get("brightness_pct")
        if (not isinstance(entities, list) or not 1 <= len(entities) <= 10
                or any(not isinstance(e, str) or len(e) > 120 for e in entities)):
            return {}
        outcomes = dict.fromkeys(entities, "refused")
        if (len(outcomes) != len(entities) or state not in ("on", "off")
                or set(command) - {"id", "entity_ids", "state", "brightness_pct"}
                or (brightness is not None and (type(brightness) is not int or not 1 <= brightness <= 100
                    or state != "on" or not all(e.startswith("light.") for e in entities)))):
            return outcomes
        previous = received[0]
        for entity in entities:
            elapsed = time.monotonic() - received[1]
            current = time.time()
            wall = current - received[0]
            if current < previous or wall > 10 or not 0 <= elapsed <= 10 or wall + 0.1 < elapsed:
                break
            previous = current
            outcomes[entity] = self.apply(entity, state, brightness)
        return outcomes


class Bridge:
    def __init__(self, cloud, apartment):
        self.cloud = cloud
        self.apartment = apartment
        self.heartbeat = 0
        self.results = []

    def sync(self):
        received = (time.time(), time.monotonic())
        try:
            response = self.cloud.request("/smart-home/bridge/sync", {
                "mode": self.apartment.mode, "results": self.results,
            })
        except RejectedPayload:
            self.results = []
            raise
        self.results = []
        return response["commands"], received

    def tick(self):
        batch, received = self.sync()
        while True:
            for command in batch:
                identifier = str(UUID(command["id"]))
                outcomes = self.apartment.execute(command, received)
                self.results.append({"id": identifier, "outcomes": outcomes})
                print(self.apartment.mode, "command", ", ".join(outcomes.values()), flush=True)
            if batch or time.monotonic() >= self.heartbeat:
                self.cloud.request("/smart-home/ingest", self.apartment.snapshot())
                self.heartbeat = time.monotonic() + 30
            if not batch:
                return
            batch, received = self.sync()


def main(argv=None):
    parser = Parser(description=__doc__, allow_abbrev=False)
    modes = parser.add_subparsers(dest="mode", required=True)
    mock = modes.add_parser("mock", allow_abbrev=False)
    ha = modes.add_parser("ha", allow_abbrev=False)
    for mode in (mock, ha):
        mode.add_argument("--header", choices=(AUTHORIZATION, BRIDGE_HEADER),
                          help="header name for the home token; chosen from the address by default")
        mode.add_argument("--interval", metavar="SECONDS",
                          help=f"seconds between polls, {MIN_INTERVAL} to {MAX_INTERVAL}; "
                               "3 by default, or 5 for the standalone app")
    ha.add_argument("--list", action="store_true")
    ha.add_argument("--config", type=Path, default=CONFIG / "home-bridge.json")
    args = parser.parse_args(argv)
    try:
        if args.mode == "ha":
            if not os.getenv("HA_URL") or not os.getenv("HA_TOKEN"):
                print("Set HA_URL and HA_TOKEN.", file=sys.stderr)
                return 1
            local = Client(os.environ["HA_URL"], os.environ["HA_TOKEN"], ha=True)
            if args.list:
                print(json.dumps(starter(local.request("/api/states")), indent=2))
                return 0
            apartment = Apartment(local, load_config(args.config))
        else:
            apartment = Apartment()
        url = os.getenv("COZY_API_URL", "https://api.cozycommons.dev")
        header = token_header(url, args.header or os.getenv("COZY_BRIDGE_HEADER"))
        interval = poll_interval(url, args.interval or os.getenv("COZY_BRIDGE_INTERVAL"))
        cloud = Client(url, home_token(), header=header)
        bridge = Bridge(cloud, apartment)
        print("Bridge started", apartment.mode, flush=True)
        while True:
            try:
                bridge.tick()
            except Unavailable:
                print("Bridge connection unavailable.", file=sys.stderr)
            time.sleep(interval)
    except Revoked:
        print("Authorization refused. Check local credentials.", file=sys.stderr)
    except ConfigError as error:
        print(error, file=sys.stderr)
    except (ValueError, OSError, EOFError, KeyError, TypeError, AttributeError, getpass.GetPassWarning, Unavailable):
        print("Check bridge configuration, credentials and connectivity.", file=sys.stderr)
    except KeyboardInterrupt:
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
