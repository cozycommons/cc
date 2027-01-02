# Cozy Move

Minimalist strength, tendon-aware training readiness, hands-free sprints, and opt-in peer observation at `https://move.cozycommons.dev`.

## What it does

- **Today:** 15-second morning tissue check-in (with 1-tap all-clear), a deterministic 5-mode readiness state machine (`stop > rehab > deload > hold > build`) anchored to a frozen healthy `build` morning baseline, separate exposure ledgers (longest run 30-day +10% cap, weekly barefoot minutes, sprints, climbing sessions with a down-climbed toggle), and a single guided "Do Next" recommendation card.
- **Workout:** step-by-step coach mode with 1-tap set completion, built-in rest/hang timers, live insertional-Achilles and climb-tired exercise swaps, minimalist starter templates, and private custom templates (optional `https://` demo links).
- **Sprints:** hands-free sprint timer with warm-up picker ([rules](src/warmup.ts)), tap-anywhere finish timing, rest countdowns, and offline `localStorage` queue for poor track signal.
- **Observe:** private by default; opt-in `commons` read-only sharing lets invited Commons members view your current mode, exposure ledgers, recent activities, and templates (and copy templates) without exposing pain scores or personal notes unless explicitly opted in.

`form-lab/` holds an optional local Python side-view running video analyzer (runs locally; never deployed to Cloudflare).

## Architecture and checks

It is a private Cozy App with `singleton` SQLite Durable Object storage, so every query is scoped by `user.id` except explicitly opted-in `commons` observe reads.

Edit [the actions](src/app.ts) and [the React client](frontend/main.tsx) together. After shipping, append SQL to `migrations` and preserve existing schema text. Only actions marked with `mcp` are available through Commons Remote MCP.

- Check types, SQLite tests, and frontend bundle: `npm run deploy:check`
- Build and dry-run Worker bundle: `npm run build`
- Refresh Remote MCP metadata after action changes (from repo root): `npm run cozy:sync -- move`
- Exercise browser flows (from repo root): `node scripts/verify-cozy-app.mjs move`

See the [Cozy Apps guide](../../docs/apps/SDK.md) for deployment and access policy.
