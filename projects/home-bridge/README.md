# Smart Home bridge

Run one bridge per home on a trusted computer with Python 3.10 or newer. It makes outbound requests only. There is no listener, port forwarding or package installation.

## Try it without hardware

1. Open [Smart Home in live mode](https://cozycommons.dev/smart-home/simulator?mode=live) and select **Create connection key**. Keep the key out of chat, command arguments and version control.
2. From the repository root, run `python3 projects/home-bridge/bridge.py mock`. Enter the key at the hidden prompt. Only POSIX systems save it in `~/.config/cozy/home-bridge-token` with mode `0600`. Windows prompts again on restart. To skip the prompt, set `COZY_HOME_TOKEN` or the UI's `COZY_HOME_INGEST_TOKEN` in your local environment. The bridge checks them in that order before reading a saved key.
3. On the shared Commons MCP connection, explicitly call `enable_project("smart-home")` and then `get_home()`. Confirm that the home is online and simulated. Opening the site does not enable the tools.
4. After confirming the action, try `set_home_devices(entity_ids=["light.office_lamp"], state="on", brightness_pct=40, idempotency_key="desk-1")`. Try switching `switch.kitchen_cooking` off. Turning it on is refused.

Mock state resets on restart. Stop with Ctrl+C. The simulator and live bridge share one latest snapshot. If your home is offline, restart the existing bridge. Starting mock mode replaces live readings with simulated data. Stop one bridge before switching modes. Wait 30 seconds for queued commands to expire before restarting a previous mode.

## Connect Home Assistant

Set `HA_URL` and `HA_TOKEN` in your local environment. Use a loopback origin such as `http://127.0.0.1:8123` or a literal RFC1918 address. Prefer HTTPS. Plain HTTP exposes the HA token to anyone able to intercept that connection. Never send the HA token to Commons.

Run `python3 projects/home-bridge/bridge.py ha --list` to print a starter configuration. Save the JSON outside the repository at `~/.config/cozy/home-bridge.json`. UTF-8 with or without a BOM and UTF-16 both work. Keep only the devices you want to share, up to 120 devices per home. Replace each `unassigned` room with a real room ID from your layout before enabling control. Edit names and explicitly grant control only to safe loads.

```json
{
  "light.desk": {"name": "Desk lamp", "room": "living_room", "control": "on_off"},
  "switch.counter": {"name": "Counter plug", "room": "kitchen", "control": "off"},
  "sensor.temperature": {"name": "Temperature", "room": "bedroom", "control": "none"}
}
```

- `none` shares state only. All discovered devices start here. Sensors must remain read-only.
- `off` allows turning off only.
- `on_off` allows both directions. Brightness is available when turning on lights.

Run `python3 projects/home-bridge/bridge.py ha` or supply `--config PATH`. Restart after editing the file. Missing HA credentials or configuration stop startup. The bridge sends only configured IDs, local labels, supported states, brightness and control settings. Check what each switch actually powers before granting access.

## Delivery and revocation

The bridge polls every three seconds, or every five when it uses the standalone app, and refreshes telemetry every 30 seconds and after actions. To change that, set `COZY_BRIDGE_INTERVAL` or add `--interval SECONDS` after `mock` or `ha`. Values outside 3 to 60 use the nearest limit. Commands expire after 30 seconds, so a longer interval misses some. Each cloud request may take six seconds and each Home Assistant request three. Each command is claimed once in its mode. A service timeout triggers a state read without retrying the action. Brightness changes require a successful service call and a reading within one percentage point of the target.

Use a fresh `idempotency_key` for every new intent, including repeated identical actions and new attempts after expiry. To check a pending request, repeat the same arguments and key within ten minutes. A completed replay is a historical receipt. Call `get_home()` for current state. For unconfirmed requests, check the device directly before issuing any new action. The server retains keys for 30 days and prunes older records when processing new requests.

`set_home_devices` omits `dry_run` because only the local bridge can enforce the current device allowlist. Clients should ask for explicit confirmation before calling this tool, which is marked with `destructiveHint`.

To disconnect, stop the bridge, revoke the home token in Smart Home and remove any saved token file. A 401 stops the runner. Use `disable_project("smart-home")` to remove MCP access. The home token can send telemetry, claim commands and report results. It cannot enqueue commands.

Commons defaults to `https://api.cozycommons.dev`. To use the [standalone app](../smart-home/README.md) after your home has moved there, set `COZY_API_URL=https://smart-home.cozycommons.dev`. For development, set it to your trusted API origin. HTTP is accepted only on loopback.

The bridge picks the token header from that address:

| Address | Header | Paths |
| --- | --- | --- |
| `https://smart-home.cozycommons.dev` | `X-Cozy-Bridge-Token: <token>` | `/api/smart-home/…` |
| Anything else | `Authorization: Bearer <token>` | `/smart-home/…` |

To choose it yourself, such as for a local copy of the app, set `COZY_BRIDGE_HEADER=X-Cozy-Bridge-Token` or add `--header X-Cozy-Bridge-Token` after `mock` or `ha`. The option takes the header's name, never the token. The bridge refuses to start with a header that `smart-home.cozycommons.dev` or `api.cozycommons.dev` cannot accept. Home Assistant always receives its own token in `Authorization`. The bridge ignores proxy environment variables and refuses redirects.

Run the offline tests with `python3 -m unittest discover -s projects/home-bridge -v`.
