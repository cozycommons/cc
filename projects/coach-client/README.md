# Cozy Coach Thin Client (`projects/coach-client`)

A **credential-free**, stdlib-only local CLI that pulls VALORANT `.vrf` replays from your PC, parses them with MIT-licensed `ValorantReplayParser`, and uploads the compact `.json.gz` (`~4–5 MB`) to a single-use presigned Storage PUT URL on Cozy Commons.

**Zero credentials live on your gaming PC:**
- No Riot / HenrikDev API keys
- No Supabase keys or GitHub tokens
- No long-lived Commons bearer tokens
- No local 3D map geometry required (map scenes, textures, and collision live privately on Cozy Commons)

## Agentic Upload Flow (Cozy Commons MCP)

1. Agent lists your local demos:
   ```sh
   python projects/coach-client/client.py list
   ```
2. Agent parses a new demo into a compact `.json.gz` and gets its exact SHA-256 + byte size:
   ```sh
   python projects/coach-client/client.py parse --demo "C:\Users\...\Demos\<match_id>.vrf"
   ```
3. Agent calls `coach_begin_replay_upload(match_id, expected_sha256, expected_bytes)` on Cozy Commons MCP → receives a single-use, 5-minute presigned `upload_url`.
4. Agent uploads via the credential-free thin client:
   ```sh
   python projects/coach-client/client.py upload --file "<parsed.json.gz>" --put-url "<upload_url>" --expected-sha256 "<sha256>"
   ```
5. Agent calls `coach_finalize_replay(upload_id)` on Cozy Commons MCP → server verifies SHA-256, stores the replay under your bounded ephemeral quota, and queues match analysis.

## Tests

```sh
python -m unittest discover -s projects/coach-client -p "test_*.py" -v
```
