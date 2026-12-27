# Sprout (`sprout.cozycommons.dev`)

Sprout is a standalone Cozy App (Cloudflare Worker + per-user SQLite Durable Object + Vite/React frontend) for Hong Kong Cantonese and Taiwan Mandarin ear-first practice.

## Architecture

- **Four tabs:** Home, Watch, Words (with the learning graph) and Library (Courses, Shows, Practice, My phrases). Every new visit starts on Home and a reload stays in place. `frontend/src/navigation.ts` holds the places. `/table`, `/journey` and invite links open Home. From 1024px the tabs become a sidebar. `frontend/src/shell.ts` types what the shell passes to every tab.
- **Watch** (`frontend/src/watch/`) plays short clips from the Fridge library labeled `sprout-watch-feed`. Wide clips sit above their captions. Tall clips (`video.height` over `video.width`, checked again when the video loads) fill the stage with captions over the lower third. The spoken word turns gold, and `show.title` labels the source, so a creator handle goes there. Tapping a word opens its meaning, saves it or marks it known, opens a linked course lesson and starts speaking practice.
- **Lesson practice** (`frontend/src/lesson/`) opens under a course lesson whose `catalog.json` entry has a `drill`: `kind` (`listen`, `say` or `write`), `fridgeLabel`, `fridgePath` and `items`. The file it points to holds the sentences and audio paths, or a writing prompt, in the Fridge library labeled `sprout-lessons`. Course text and audio stay in Fridge, never in this repository. Answers and drafts are saved on the device.
- **Home** (`frontend/src/journey/`) shows today's three bites, the next course lessons, clips and shows from Fridge (`Rails.tsx`), and a road of 12 stops in Simple or Detailed view. `stops.ts` holds the stops. A stop finishes when every graph node on it has been spoken. Skip and "I know this" save to `journey_marks` in the user's preferences.
- **Family strip** (`frontend/src/journey/FamilyStrip.tsx`, `frontend/src/table/`) lets up to six people share the day's bites. A learner with no family gets their own bites, kept on the device. The library's `bites.json` supplies bites. Without it, `openBites.ts` serves an original family week in both languages. Bites never use the browser's speech voice: a phrase with no recording shows "Read it aloud".
- **Words** (`frontend/src/words/`) runs the FSRS study session, saved words, known words and saved sentences. `/api/sprout/review` and the word routes share one scheduler, `reviewWord`.
- **Bite history:** `POST /api/sprout/bites/seen` records each bite played, by day, with optional feedback (`again`, `boring` or `too_hard`) from one tap on the receipt. `/api/sprout/state` returns the last 120 as `recent_bites`, and `pick` in `frontend/src/table/bites.ts` offers unseen bites first, then the ones played longest ago. `POST /api/sprout/bites/day` keeps a solo learner's three bites for the day: the first device to ask picks them and the others get the same ones.
- **Curriculum packages** (`src/contracts/curriculum.ts`, `frontend/src/curriculum/`): a Fridge library labeled `sprout-curriculum` holds one `curriculum.json` with arcs, lessons, characters, phrase packs, branching dialogues and roleplays, plus its audio. Lessons show in Library, Courses. A package is validated before it is kept, and a broken one leaves the learner's last working copy in place, with the ID of the library that has its audio. That copy is kept per account. `language` can be any BCP 47 code. Set `language.speech` only when Sprout can score it. Lesson text stays in Fridge; `tests/fixtures/curriculum.json` is a made-up example.
- **Learning graph** (`frontend/src/graph/`) links glue patterns, characters, tone pairs, clips and course lessons. `core.ts` and `model.ts` hold the built-in patterns and the graph logic. The Worker imports both, so keep them free of DOM code. A `graph.json` in the feed library adds patterns, clips and course lessons. Never put private lesson titles or IDs in this repository.
- **Speaking practice** (`frontend/src/speech/ShadowSheet.tsx`) is one sheet that Watch, Home, Words and the graph open with a `ShadowRequest`. The browser compares pitch. The speech agent checks the words when it is online, and the sheet says "Checking tune only" when it is not. A pass marks the matching graph nodes as spoken.
- **Onboarding** (`frontend/src/onboarding/`) opens once for a new user and again from "Check my level". It asks for a buddy, a language and adult or kid, then runs short reading, listening and speaking checks that set the four-axis level.
- **Language look** (`frontend/src/critters/`, `frontend/src/theme/surfaces.css`): `data-lane` on the app switches the scene, greeting, colors and course order between Hong Kong Cantonese and Taiwan Mandarin. `courseLane` in `frontend/src/courseProgress.ts` decides which language a course belongs to.
- **Fast start:** Home opens from `/api/sprout/state` alone. It carries the user ID, both sets of preferences, complete counts and the 40 cards due first (at most 16 KB of cards). `?cards=60` asks for up to 60, which the Minecraft bridge uses. `/api/sprout/cards?after=<id>` pages through the rest in the background. Phrase packs and the open bank load when Practice or My phrases opens. `frontend/src/fridgeKeep.ts` keeps the last Fridge list and the Home files (`feed.json`, `graph.json`, `bites.json`) on the device, which is safe because a published library never changes. Files go when their library leaves the list, and everything goes on sign-out.
- **When Fridge fails:** `fridgeApi.library()` rejects on any failure, including one malformed item. Never turn that into an empty list, because saving an empty list deletes the kept files. "Start today" waits until 1.2 seconds after page load, or until the Fridge list fails, then offers starter bites. They are saved, or locked for the family, only when one is played, so the library's own bites still replace them if they arrive first. A family bite plays only after the lock is confirmed, and it plays the bite that won. Every Fridge read has a total time limit (`maxMs`).
- **Errors:** `src/failures.ts` logs each unhandled error as one JSON line made only of fixed words, numbers and flags. Add new causes to `KINDS`, and never log a message. A read that hits a restarting Durable Object is tried once more, then answers 503. Writes are never repeated.
- **Retries and time limits:** each failure is repeated in one place. The edge repeats the sign-in check, the Worker repeats a read of a restarting Durable Object, and `steadyFetch` repeats dropped connections and Fridge calls. A server that already repeated the work answers with `Retry-After: 5`, and `steadyFetch` then stops. The Apps manager answers within 5 seconds, the edge waits 8 and the browser 10, so every layer hears why the one below it failed.
- **401 or 503:** the Worker answers 401 only when nobody, or somebody else, is signed in. The browser then forgets everything it keeps for the learner. A sign-in that could not be checked is a 503, which never clears anything.
- **Hidden libraries:** `frontend/src/libraries.ts` lists the Fridge labels that hold data rather than courses. Add new data labels there so their files never show in Library.
- **Loading:** each tab, sheet and the onboarding flow is a separate chunk behind `LazyBoundary`, fetched when opened or when the browser is idle. Keep runtime `zod` imports out of `SproutApp.tsx` and the modules it imports directly.
- **Characters:** `Avatar.tsx` puts a `Critter` (`frontend/src/critters/`, animated SVG) in a round medallion. Callers pass an animal, size and mood (`idle`, `wave`, `listen`, `check` or `cheer`).
- **1 SQLite Durable Object per Commons user (`user:<uuid>`):** stores learner preferences, 4-axis Level-Set calibrations (`Ear / Tone / Read / Speak`), FSRS Ear Review cards, review logs, personal corpus lake sentences, and tutor/voice sessions.
- **100% Open CC-BY Starter Data:** ships 8 level-grouped (`L1–L4`, 48 dual-lane sentences) Phrase Packs, 60 Hong Kong Cantonese ↔ Taiwan Mandarin Bridge pairs, 11 tone minimal pairs, and 16 link-only Learn Shelf references sourced exclusively from CC-BY 2.0 Tatoeba, CC-BY 4.0 HKCanCor, and Taiwan MOE TBCL. No purchased video courses or scraped dictionaries are bundled.
- **Shared Durable Objects:** `SproutTableDO` (one per table) holds seats, invites and completions. `SpeechBrokerDO` (one) relays scoring requests to the speech agent, which connects by WebSocket to `/api/speech/agent` with an `X-Sprout-Speech-Key` header whose SHA-256 matches the public `SPROUT_SPEECH_KEY_SHA256` variable in `wrangler.jsonc`. The key itself is random and lives only on the agent's machine; to change it, update both. Any other key gets a 404. When a learner opens the speaking sheet, the broker sends the agent the text `wake`, so a model the computer has swapped out is loaded before the 6-second scoring limit starts.
- **Schema changes:** append a numbered step to `src/migrations.ts`. Do not edit a step that has shipped.
- **iOS-Ready JSON API + MCP:** all app actions run through `/api/sprout/*` JSON routes, in-browser WebMCP (`@ui-sdk/react/agent`), and Remote MCP (`projects/commons/backend/sprout_mcp/`).

## Commands

Run from `projects/sprout/`:

- `npm run deploy:check` — TypeScript check, Worker + frontend Vitest suites, and Vite production build
- `npm run build` — frontend build + credential-free `wrangler deploy --dry-run`
- `npm run dev` — local Worker dev server
- `npm run cold-load -- [runs]` — sign in as this computer's [test account](../../docs/test-accounts.md), empty its Sprout data, and time first and return visits on the live site. It fails on a 5xx, an unexpected 4xx, a boot answer over 40 KB or a stale answer. Options after the number go to `cozy-tester.py`
- `npm run playtest -- [days]` — play as a new learner for 14 days against the local Worker, moving its clock a day at a time. Reports repeats, exercise streaks, new phrases, dead ends, errors and missing audio, with and without bite history
- `npm run proofread -- [--root <folder with the audio>] [--quiet] <file.json...>` — check any content file, open or private: syllable counts, pinyin and jyutping, 一 and 不 tone changes, 得 and other easily misread words, conflicting readings or meanings, audio and dialogue links. Errors fail; warnings do not
- `npm run contracts -- schema <dir>` — write JSON Schemas for the contracts in `src/contracts/`
- `npm run contracts -- validate <kind> <file...>` — check files such as `clip.json`, `feed.json`, `bites.json`, `graph.json` or `curriculum.json`. Run this on generated data, because JSON Schema cannot express the checks between fields.

From the repository root, `node scripts/verify-cozy-app.mjs sprout --role owner` drives the tabs in a browser and saves screenshots.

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
