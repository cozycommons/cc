# Sprout (`sprout.cozycommons.dev`)

Sprout is a standalone Cozy App (Cloudflare Worker + per-user SQLite Durable Object + Vite/React frontend) for Hong Kong Cantonese and Taiwan Mandarin ear-first practice.

## Architecture

- **1 SQLite Durable Object per Commons user (`user:<uuid>`):** stores learner preferences, 4-axis Level-Set calibrations (`Ear / Tone / Read / Speak`), FSRS Ear Review cards, review logs, personal corpus lake sentences, and tutor/voice sessions.
- **100% Open CC-BY Starter Data:** ships 8 level-grouped (`L1–L4`, 48 dual-lane sentences) Phrase Packs, 60 Hong Kong Cantonese ↔ Taiwan Mandarin Bridge pairs, 11 tone minimal pairs, and 16 link-only Learn Shelf references sourced exclusively from CC-BY 2.0 Tatoeba, CC-BY 4.0 HKCanCor, and Taiwan MOE TBCL. No purchased video courses or scraped dictionaries are bundled.
- **Pluggable Local Extension Hook:** the Roadmap, Courses, and Library views preserve Sprout's clickable reference layout with a "Coming soon" state and an optional `local_plugin_url` preference (`https://` or `http://localhost`) for self-hosted video courses and private corpora.
- **iOS-Ready JSON API + MCP:** all app actions run through `/api/sprout/*` JSON routes, in-browser WebMCP (`@ui-sdk/react/agent`), and Remote MCP (`projects/commons/backend/sprout_mcp/`).

## Commands

Run from `projects/sprout/`:

- `npm run deploy:check` — TypeScript check, Worker + frontend Vitest suites, and Vite production build
- `npm run build` — frontend build + credential-free `wrangler deploy --dry-run`
- `npm run dev` — local Worker dev server

### Private movies and TV

Library reads the signed-in user's Fridge media library labeled `sprout-movies-tv`.
Include a root-level `screening.json` containing an array of records with
`id` (Drive file ID), `title`, `group` (show or folder), and `kind` (`Movie`,
`TV`, or `Other`). Set `file` to a root-level MP4 filename such as
`episode-01.mp4` to enable playback inside Sprout. Leave it out for an
Open in Drive link that uses the viewer's existing Drive permissions.

Freeze the folder outside the repository, then run
`fridge publish OBJECT_ID --app sprout --kind media --label sprout-movies-tv`.
Keep the index private along with the videos. It is a snapshot and needs
republishing when the source collection changes.
