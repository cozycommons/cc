# Tape Local Client & Node (`projects/coach-client`)

Two **zero-dependency, stdlib-only** local tools for **Tape** (`https://cozycommons.dev/tape`):

1. **`client.py`** — Credential-free VALORANT demo sync CLI. Pulls `.vrf` replays from your PC, parses them with MIT-licensed `ValorantReplayParser`, and uploads compact `.json.gz` files (`~4–5 MB`) via single-use presigned Storage PUT URLs on Cozy Commons.
2. **`tape_local.py`** — Hybrid **Local / Tailnet Node** for CS:GO & CS2. Streams locally exported Source BSP maps (`.glb` with baked lightmaps & 3D skyboxes), rigged GLB player/weapon skeletons, multi-level radars, and `viewer-rounds/*.json` straight to Tape — with zero copyrighted game assets ever committed to git or hosted on the VPS.

**Zero credentials live on your gaming PC:**
- No Riot / HenrikDev API keys
- No Supabase keys or GitHub tokens
- No long-lived Commons bearer tokens
- Copyrighted game assets stay strictly on your own PC / private Tailnet

## 1. Local / Tailnet Node for CS:GO & CS2 (`tape_local.py`)

```sh
# Serve locally (defaults to %LOCALAPPDATA%\kayo-lab\data on Windows)
python projects/coach-client/tape_local.py

# Serve across your Tailnet
python projects/coach-client/tape_local.py --host 100.64.0.12 --allow-host node.example.ts.net

# Custom data directory
python projects/coach-client/tape_local.py --data-dir "D:\tape-data"
```

The node accepts loopback hosts by default. For Tailnet access, substitute the node’s Tailnet IP and DNS name above. Repeat `--allow-host` for each hostname or IP used in the node URL. Binding an address alone does not allow that Host header.

Browser requests are allowed from `https://cozycommons.dev` and loopback origins. If Tape itself runs on your Tailnet, add its exact origin with `--allow-origin https://viewer.example.ts.net`. Include the port for a nonstandard port. Repeat the flag for additional trusted viewers.

Open **Tape** (`https://cozycommons.dev/tape?game=csgo` or `?game=cs2`), enter your node URL (`http://127.0.0.1:8765` or `http://<tailnet-host>:8765`), and click **Connect Node**.

## 2. Agentic VALORANT Upload Flow (`client.py` + Cozy Commons MCP)

1. List local demos:
   ```sh
   python projects/coach-client/client.py list
   ```
2. Parse a new demo into a compact `.json.gz` and get its SHA-256 + byte size:
   ```sh
   python projects/coach-client/client.py parse --demo "C:\Users\...\Demos\<match_id>.vrf"
   ```
3. Call `coach_begin_replay_upload(match_id, expected_sha256, expected_bytes)` on Cozy Commons MCP to obtain a single-use, 5-minute presigned `upload_url`.
4. Upload via the credential-free thin client:
   ```sh
   python projects/coach-client/client.py upload --file "<parsed.json.gz>" --put-url "<upload_url>" --expected-sha256 "<sha256>"
   ```
5. Call `coach_finalize_replay(upload_id)` on Cozy Commons MCP to verify SHA-256 and queue analysis.

## Tests

```sh
python -m unittest discover -s projects/coach-client -p "test_*.py" -v
```
