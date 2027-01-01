# Cozy Arcade data model and bottlenecks

What Arcade stores, what a launch costs, and what has to change before the
platform hosts many games from many owners. Measurements come from the local
proof stack described in `docs/cozy-arcade.md` (real migrations and PostgREST,
a directory in place of Storage, headless Chromium). Byte counts and database
round trips are exact. Loopback timings are only indicative: the machine was
at 94–97% CPU from unrelated work during the runs.

## Current model

| Table | One row per | Holds | Written by |
| --- | --- | --- | --- |
| `arcade_profiles` | player | handling, frame rate, sound, controls per game (`settings` jsonb), the movie's own settings XML, the movie's avatar tile (`avatar`, NULL until chosen), the player's unique arcade name (`nickname`), the account name earlier launches of self-hosted games used (`legacy_launch_name`) and whether another player may have used it (`legacy_launch_shared`) | profile API, `arcade_set_nickname`, settings call |
| `arcade_package` | deployment | the active package digest | publish |
| `arcade_package_versions` | published archive | digest, game summary, size, publisher | publish (insert only) |
| `arcade_sessions` | launch | capability hash, expiry, game, pinned digest, current run | launch |
| `arcade_runs` | started game | game, metrics jsonb, replay record, generated `has_record` | start and save functions |
| `arcade_standings` | player and game | runs recorded, Sprint best time, Marathon best score/level, Battle rank/stars | `arcade_save_run`, in the same transaction as the record |
| `arcade_match_results` | player and match, for shooters | mode, map, times, result, score, kills, deaths, extras jsonb, room, who reported it | `arcade_save_match`; the same id replaces the row |
| `arcade_vault_tokens` | player's device | label, password hash, last use | saves page |
| `arcade_vault_games` | player and ROM hash | file name, platform, added game file, current save and since when, play time | vault API, `arcade_vault_keep_rom`, `arcade_vault_drop_rom`, `arcade_vault_push`, `arcade_vault_use`, `arcade_vault_played` |
| `arcade_vault_saves` | emulator save or state | Storage file, content hash, size, save counter, trainer, on hold or not | `arcade_vault_push`; battery saves are never replaced; past the storage limit the oldest that is not current goes |

Package bytes live in the private `arcade-packages` bucket under their digest.
Everything is service-role only; browsers never reach these tables.

A Blocks shell session can play several ranked modes without replacing the
player. Each start creates an independent run in its actual mode. The ranked
record closes that exact run, with ownership, session and mode checked in the
same transaction. Only the first record affects the result or standing. A
tokenless completion notification is not a ranked record, and starts without a
record stay incomplete. Existing single-mode launches retain their original
flow. The shell adapter is not selected by the public launcher yet.

## What a launch cost, and what changed

| | Before | After |
| --- | --- | --- |
| Bytes, first launch of a version | 17.1 MB (Ruffle wasm 14.2 MB uncompressed) | 7.4 MB (runtime gzipped once per version: wasm 5.0 MB, js 0.16 MB) |
| Bytes, every later launch in the same browser | 17.1 MB (no `Cache-Control`, ETags not honoured) | 2.6 KB: only the game API calls; versioned files are `private, max-age=21600, immutable` |
| Database round trips: launch / game start / run start / record | 3 / 3 / 3 / 3 | 2 / 2 / 2 / 2 |
| Standing at game start | read up to 500 recorded runs and computed in Python; a best older than 500 runs was lost | one `arcade_standings` row |
| First launch after a deploy | waits for the 29 MB download, unpack, hash and compression (2.3 s locally, plus the Storage download) | the active version loads in a startup thread |

The second-launch figure is what the server sent to a real Chromium profile
for two launches in a row (43 responses and 7,399,655 bytes, then 3 responses
and 2,615 bytes).

Migration 0098 also changes `arcade_runs.session_id` to `ON DELETE SET NULL`.
Before, deleting a session deleted its runs, so any session cleanup would have
erased history.

## Bottlenecks that remain

1. **Package bytes are served by the API process.** One uvicorn process
   streams game files and answers every other Commons request. With 24 players
   loading at once on loopback, game API calls went from about 14 ms to
   70–130 ms at p50 and max, and each load took 4–6 s. Caching removes repeat
   loads but not first loads of a new version, which every player makes after
   each publish. Serving versioned files from Storage or a CDN (signed or
   grant-scoped URLs, arcade-1nv.20) moves this traffic off the API process.
   It needs a deployment decision.
2. **Replay records grow without limit.** Each recorded run keeps its replay
   XML (about 23 KB for a two-minute game) in `arcade_runs`. 1,000 players at
   20 runs a day is about 460 MB a day of database storage. A retention rule is
   a product decision: for example, keep every player's best and latest N per
   game and drop the rest, or move records to Storage.
3. **Sessions are never pruned.** Every launch adds a row. Pruning is now safe
   (runs keep their history), and `arcade_sessions_expiry` indexes it, but
   nothing deletes expired rows yet.
4. **Controls are one jsonb map per profile, capped at 64 games.** Every save
   rewrites the whole map, and `controls.validate` refuses a 65th game. A
   library needs a row per player and game.
5. **Game identity lives inside one active package.** The singleton
   `arcade_package` means one publisher's package is live at a time, and game
   ids are bare slugs that two owners could both choose.
6. **Rooms are in process memory** (documented in `docs/cozy-arcade.md`): one
   API process, and a restart ends every room.

## Target model for the next beads

These shapes are proposals for the beads that need them, not migrations yet.

- **Library (arcade-1nv.10).** `arcade_games(id uuid, slug, owner_id,
  title, visibility, adapter, version_digest, entry, frame_rates,
  callbacks)`. A game points into a package version, and several games may
  share one version, as Sprint, Marathon and Battle do. Publishing a v3 manifest
  upserts its games. `arcade_package` then becomes the default featured
  version rather than the only one. Runs, standings, sessions and controls
  reference `arcade_games.id`, so two owners' slugs never collide. Ownership
  comes from the authenticated publisher, never from the manifest.
- **Controls.** `arcade_controls(user_id, game_id, keys jsonb, pad jsonb,
  updated_at)`, one row per player and game. Old profiles are read through the
  existing `upgrade()` path until they are migrated.
- **Saves (arcade-1nv.19).** Games on one player origin share
  `localStorage`. Instead of one origin per game, the frame could hand
  Ruffle's `SharedObject` storage to a size-capped
  `arcade_saves(user_id, game_id, name, data bytea, updated_at)`. Saves would
  then follow the player across devices and be isolated per game.
- **Ratings (arcade-1nv.8).** `arcade_matches(id, game_id, room, started_at,
  ended_at, status)`, `arcade_match_players(match_id, user_id, seat,
  reported jsonb)`, and `arcade_ratings(user_id, game_id, pool, rating, rd,
  volatility, games, updated_at)`. A result counts when the players' reports
  agree. Ratings stay separate from `arcade_standings`, which describes solo
  play the movie scores for itself.
- **Grants (arcade-1nv.20)** need no table: they are stateless HMAC tokens
  scoped to a player and a version, per the bead's agreed design.
