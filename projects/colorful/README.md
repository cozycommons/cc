# Colorful

Colorful is a Tape-style dual-build photography recipe studio for Ricoh GR IV, Ricoh GR III, Fujifilm X100V, and Fujifilm X cameras.

## Architecture

- **Shared `RecipeV1` core (`src/core/`):** Camera definitions, schema validation, cross-camera compatibility checks, deterministic SHA-256 `rv1:` recipe fingerprints, pure-TypeScript 33³ `.cube` 3D LUT generation, synthetic Macbeth-style reference chart rendering, and GRKit v1.6.0 `RECIPES.TXT` / Menu Entry Card exporters.
- **Browser-only preview:** Local photos opened in Studio stay strictly in browser memory (`URL.createObjectURL` + Canvas). Zero user images are uploaded.
- **Hosted Cozy App (`src/worker.ts`, `src/do.ts`, `frontend/src/bridge.ts`):** Private Cloudflare Worker + singleton SQLite Durable Object scoping user recipes, revisions, collections, and explicit per-recipe share tokens behind Commons auth.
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
