# Tape Client

The Tape Client runs on the computer that holds your recordings. It uses the same viewer as [Tape](https://cozycommons.dev/tape) and reads the analysis engines from `projects/commons/backend/coach`. Keep the monorepo layout intact.

## Start on Windows

Run from the repository root with Node, npm and Python 3.12 or later. Pick a data directory you control. A fresh empty directory is fine for a first launch.

```powershell
npm --prefix projects/commons/web ci
npm --prefix projects/commons/web run build:tape-local
$env:TAPE_CLIENT_DATA = "$env:LOCALAPPDATA\cozy-coach\data"
python projects/coach-client/app/server.py
```

Open [Tape Client](http://127.0.0.1:8777). `PORT` selects another port. The app can write to the data folder, refresh analysis and use configured accounts, so keep it on loopback. Run [the read-only node](../README.md) to serve Source replays to other viewers.

The local build writes only to `app/web/viewer`. Rebuild it after changing the player. The library, before-queue report, match review, personal flash collection, practice and CS:GO comparison pages come from `app/web`. Run `python projects/coach-client/app/refresh.py` to update derived analysis.

## Automatic replay uploads

Open [Tools](http://127.0.0.1:8777/tools), choose **Connect to Tape**, and compare the code in both windows before approving. New Competitive, Premier and Deathmatch replays upload to your Tape library as **private** by default until you share them or switch them to public. Keep Tape Client running and configure HenrikDev and your Riot account for scoreboards. Uploads wait for games to close.

On Windows, register silent background login startup (no console window, current user only):

```powershell
python projects/coach-client/app/server.py --install-startup
python projects/coach-client/app/server.py --startup-status
python projects/coach-client/app/server.py --uninstall-startup
```

**Disconnect** removes the local key. To stop a lost PC, open [Lab](https://cozycommons.dev/tape?tab=lab) and revoke it under **Connected PCs**. Windows protects the key with your user account. Other systems store it in a file readable only by its owner.

## Data and optional integrations

| Setting | Meaning |
| --- | --- |
| `TAPE_CLIENT_DATA` | Contains `replays`, `matches`, `geometry`, `viewer-rounds` and derived reports. The app defaults to `app/data`. |
| `TAPE_DEMOS` | Windows replay watcher input glob. Existing recordings can also be converted with [the importer](../README.md). |
| `TAPE_DOTNET` and `TAPE_VRF_CLI` | Runtime executable and directory containing `CliReader.dll`. Defaults follow `setup_vrf.ps1`. |
| `HENRIK_API_KEY` | Optional match sync. A local `henrik_key.txt` in the data folder is also supported. |
| `TAPE_RANGE_URL`, `TAPE_REPORTS_DIR`, `TAPE_PARSER_SETUP` | Optional practice feed, external review directory and parser rebuild script. Each is off unless configured. |

The Windows watcher checks for new replays while the Tape Client runs. Syncing a match requires the configured account and API key. Crosshair reports use `uv` with Python 3.12, NumPy and Embree. A static map can estimate first sight. It cannot tell whether someone noticed a cue. The lineup catalog links to the credited creators’ sites. Opening a linked example contacts that provider.

## Local maps

The [Source round format](replay-round.md) covers local replay and model files. The tools in `geometry` read locally supplied inputs. For VALORANT, the two .NET 10 projects take a game archive directory, matching mappings and an optional map. Set `TAPE_CLIENT_DATA` and supply `VALORANT_ARCHIVE_KEY` locally if using those tools. Leave the game closed during an export. Keep the resulting files and keys private.

Run these checks from `projects/coach-client/app`. The [floor check](geometry/FIDELITY.md) needs a matching installed map. The test suite uses synthetic inputs.

```sh
uv run --no-project --python 3.12 --with pytest --with pillow --with "numpy>=1.24,<2" --with "embreex>=2.17,<3" python -m pytest -q
```
