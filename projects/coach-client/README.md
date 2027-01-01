# Tape on your computer

[The film room](https://cozycommons.dev/tape) uses Commons accounts and hosting. Choose a local tool by what you want to do.

| Tool | Purpose | Access |
| --- | --- | --- |
| `client.py` | Convert a VALORANT recording, inspect the result or upload one file | Local reads and an optional, single-use upload URL |
| `tape_local.py` | Play CS:GO and CS2 rounds in Tape or an embedded player | Read-only HTTP on loopback port 8765 by default |
| [Tape Client](app/README.md) | Review matches, compare throws, build a playbook, name places or refresh analysis | Local read/write application on loopback port 8777 by default |

Run these commands from the repository root. Keep real recordings, player identities, keys, maps and exported assets in a private data directory outside the checkout.

## Import a VALORANT replay

Use a match response for the same game. A replay contains movement and actions. The match supplies the map and player identities. The importer pairs the tracks with the player locations at kills. It accepts a raw match object, a `data` wrapper or a gzipped match file.

On Windows, the optional parser installer builds [CliReader](https://github.com/michel-giehl/ValorantReplayParser) and installs the SDK it needs under `%LOCALAPPDATA%\cozy-coach`. If an existing installation works, point `--parser` to its directory or DLL instead. `COACH_VRF_CLI` and `COACH_DOTNET` also select local paths.

```powershell
powershell -File projects/coach-client/setup_vrf.ps1
python projects/coach-client/client.py list
python projects/coach-client/client.py parse --demo "<match-id>.vrf" --match-json "match.json" --out "replay.json.gz"
python projects/coach-client/client.py inspect --file "replay.json.gz"
```

Use the match ID as the replay filename stem or supply `--match-id`. Parsing an already compact `.json` or `.json.gz` file skips the external parser and match lookup. For raw replays, incomplete round clocks or unmatched identities stop the import. Swiftplay can use the round phase transitions if the ordinary buy-phase markers are missing.

Parsing is local. To upload, request `coach_begin_replay_upload(match_id, expected_sha256, expected_bytes)` through Cozy Commons MCP, using the hash and byte count of the compact file. Treat the URL as a secret. Run the upload once and call `coach_finalize_replay(upload_id)` with the returned ID.

```sh
python projects/coach-client/client.py upload --file replay.json.gz --put-url "<upload-url>" --expected-sha256 "<sha256>"
```

## Connect a Source node

```sh
# Serve locally
python projects/coach-client/tape_local.py

# Serve across your Tailnet
python projects/coach-client/tape_local.py --host 100.64.0.12 --allow-host node.example.ts.net

# Custom data directory
python projects/coach-client/tape_local.py --data-dir "D:\tape-data"
```

The node accepts loopback hosts by default. For Tailnet access, substitute the node’s Tailnet IP and DNS name above. Repeat `--allow-host` for each hostname or IP used in the node URL. Binding an address alone does not allow that Host header.

Browser requests are allowed from `https://cozycommons.dev` and loopback origins. If Tape itself runs on your Tailnet, add its exact origin with `--allow-origin https://viewer.example.ts.net`. Include the port for a nonstandard port. Repeat the flag for additional trusted viewers.

Open **Tape** (`https://cozycommons.dev/tape?game=csgo` or `?game=cs2`), enter your node URL (`http://127.0.0.1:8765` or `http://<tailnet-host>:8765`), and click **Connect Node**.

Set `TAPE_CLIENT_DATA` or pass `--data-dir` to point to your existing data. The expected layout is `viewer-rounds/<id>.json` and `geometry/<game>/<map>.glb`. The node also serves the locally built player at `/watch3d?game=csgo&replay=<id>&embed=1`. Build it using the [Tape Client instructions](app/README.md). The [round contract](app/replay-round.md) covers coordinates and playback controls.

## Check the client

```sh
python -m unittest discover -s projects/coach-client -p "test_*.py"
```
