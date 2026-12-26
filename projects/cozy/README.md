# Cozy CLI (`cozy`)

Terminal-first CLI for Cozy Commons, starting with Smart Home (`cozy home ...`).
Built with Python + Click and installed directly with `uv`—no PyPI publishing, no MCP linking, and OS Keychain credential storage.

## Install & update

On a machine with this repo (editable install—`git pull` updates `cozy` immediately):

```bash
uv tool install --editable projects/cozy
```

On any machine without a local checkout (VPS, fresh laptop):

```bash
uv tool install --from "git+https://github.com/cozycommons/cc.git#subdirectory=projects/cozy" cozy-cli
```

Keep it up to date anytime:

```bash
cozy update
```

## Authentication (OS Keychain, revocable key)

```bash
cozy home login             # opens /smart-home?mode=live, saves cch_ key to macOS Keychain (or 0600 file on Linux)
cozy home login --with-token < key.txt  # headless VPS / CI
cozy home auth              # verify storage backend + connectivity (never prints secrets)
cozy home logout            # remove stored key
```

## Common commands

Every layout/furniture/pin command edits your **live account** by default, or pass `--file apartment-layout.json` to edit a private local JSON file offline. Add `--json` on any command for agent/script output.

```bash
cozy home status
cozy home layout show
cozy home layout pull apartment-layout.json
cozy home layout diff apartment-layout.json
cozy home layout push apartment-layout.json
cozy home layout edit                                   # edit live layout in $EDITOR, validate, push

cozy home furniture add island kitchen-island --x 46 --y 72 --room kitchen
cozy home furniture move sofa-1 44 18 --rot 90
cozy home pin set switch.office_light 40 44
echo '[{"op":"upsert_furniture","furniture":{"id":"plant-1","type":"plant","x":64,"y":10}}]' | cozy home apply -
```

## Tests

```bash
cd projects/cozy && uv run --with pytest pytest -v
```
