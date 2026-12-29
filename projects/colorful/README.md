# Colorful

Colorful (`https://colorful.cozycommons.dev`) is a private Cozy App and Tape-style dual-build photography recipe studio for **Ricoh GR IV**, **Ricoh GR III**, **Fujifilm X100V**, and **Fujifilm X** cameras.

## Architecture

- **Shared `RecipeV1` core (`src/core/`):**
  - `recipeV1.ts` & `sha256.ts`: Camera definitions, Zod validation, cross-camera compatibility checks, and deterministic SHA-256 `rv1:` recipe fingerprints.
  - `grkit.ts`: Upstream `ahonn/grkit@v1.6.0` bit-packed decimal state `RECIPES.TXT` encoder & parser (`991_000_000+` 6-word layout, `991_005_000+` 4×7-bit ASCII names, CRLF pairs omitting 0-words, `STATE_MAX_BYTES = 16384`, 0..28 unsigned WB shifts, base-9 native adjustments).
  - `ble.ts`: Ricoh GR IV 56-byte BLE Custom slot blob encoder/decoder, 32-byte ASCII NUL-padded slot names, WB mode byte mapping, and byte-for-byte readback verification.
  - `translate.ts`: Bidirectional Ricoh ↔ Fujifilm translator using exact 45° orthonormal chromatic WB shift projection (`Amber = +R/-B`, `Magenta = +R/+B`), Image Control ↔ Film Simulation mapping, slider scaling, and explicit fidelity notes.
  - `score.ts`: Transparent 0–100 physics-informed **Daylight Skin**, **Warm Indoor Skin** (flags heavy-amber indoor traps), **Blue Sky**, and **Versatility** scorer plus **Fuji Film Sim Equivalence** readout.
  - `importer.ts`: Pure-TS multi-format recipe importer supporting `colorful.recipe.v1` JSON (single object or `{ recipes: [...] }` bundle), `colorful` `.toml` files, pasted `Label: value` web recipe text, and GRKit `RECIPES.TXT`.
  - `exifWb.ts`: ExifTool Pentax/Ricoh (`Pentax.pm:5263-5270`, `+B/+G` ↔ `+A/+M`) and Fujifilm `WhiteBalanceFineTune` (`0x100a`) converters.
  - `lut.ts` & `exporters.ts`: Pure-TypeScript 33³ `.cube` 3D LUT generation, synthetic Macbeth-style ColorChecker chart rendering, and printable Menu Entry Cards.
- **Browser-only photo preview:** Local photos opened in Studio stay strictly in browser memory (`URL.createObjectURL` + Canvas). Zero user images are uploaded.
- **Hosted Cozy App (`src/worker.ts`, `src/do.ts`, `frontend/src/bridge.ts`):** Private Cloudflare Worker (`workers_dev: false`, `preview_urls: false`) + singleton SQLite Durable Object behind `cc-app-edge`, storing user-scoped recipes, revisions, collections, revocable share links, and retryable private bulk imports. Saves accept up to 256 KiB per request and 500 recipes per user. Loading a revision opens a draft until you save it.
- **GR IV Web Bluetooth (`frontend/src/components/WebBlePanel.tsx`):** Read-Only Lock ON by default, read-only Custom 1–3 + WB diagnostic & 2× reconnect stability check, and manual WB/shift instructions. Unlocking registers the client on the Control Command service (`0f291746-0c80-4726-87a7-3c501fd3b4b6`) and permits one confirmed Custom 1–3 write or restore. Colorful appends raw data, name and global WB mode to a browser backup history per slot before writing (preserving pre-failure originals on retry, and listing backups from earlier browser sessions for explicit selection if Chrome assigns a new device ID after restart), then verifies all three byte-for-byte. BLE tests use an in-memory GATT simulator only. Works over HTTPS in Desktop Chrome/Edge, iOS C. Browser, or Bluefy.
- **Local dual build (`local/build.mjs`, `local/bridge.ts`):** Uses Vite's `resolve.alias` (mirroring `projects/commons/web/tape-local/build.mjs`) to swap `bridge.ts` to the local loopback adapter and emit a standalone `dist-local/` bundle with `Library`, `Studio`, `Export`, `Cull`, and `Camera` tabs for `127.0.0.1` mounting.

## Commands

Run from `projects/colorful/`:

```bash
npm run typecheck
npm test
npm run build:frontend
npm run build:local
npm run deploy:check
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy --dry-run
```
