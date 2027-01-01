# Sprout (`sprout.cozycommons.dev`)

Sprout is a standalone Cozy App (Cloudflare Worker + one shared SQLite Durable Object + Vite/React frontend) for Hong Kong Cantonese and Taiwan Mandarin ear-first practice.

## Architecture

- **Four tabs:** Home, Watch, Words (with the learning graph) and Library (Courses, Shows, Practice, My phrases). Every new visit starts on Home and a reload stays in place. `frontend/src/navigation.ts` holds the places. `/table`, `/journey` and invite links open Home. From 1024px the tabs become a sidebar. `frontend/src/shell.ts` types what the shell passes to every tab.
- **Watch** (`frontend/src/watch/`) plays short clips from the Fridge library labeled `sprout-watch-feed`. Wide clips sit above their captions. Tall clips (`video.height` over `video.width`, checked again when the video loads) fill the stage with captions over the lower third. The spoken word turns gold, and `show.title` labels the source, so a creator handle goes there. Tapping a word opens its meaning, saves it or marks it known, opens a linked course lesson and starts speaking practice.
- **Lesson practice** (`frontend/src/lesson/`) opens under a course lesson whose `catalog.json` entry has a `drill`: `kind` (`listen`, `say` or `write`), `fridgeLabel`, `fridgePath` and `items`. The file it points to holds the sentences and audio paths, or a writing prompt, in the Fridge library labeled `sprout-lessons`. Course text and audio stay in Fridge, never in this repository. Answers and drafts are saved on the device.
- **Home** (`frontend/src/journey/`) shows today's three bites, the next course lessons, clips and shows from Fridge (`Rails.tsx`), and a road of 12 stops in Simple or Detailed view. `stops.ts` holds the stops. A stop finishes when every graph node on it has been spoken. Skip and "I know this" save to `journey_marks` in the user's preferences.
- **Story lessons** (`frontend/src/story/`) are the first chapter: one player (`StoryPlayer.tsx`) and six lessons kept as data (`lessons/`), with their pictures drawn in SVG (`art/`). `catalog.ts` holds each story's level, languages, audience and words, so Home can choose one without loading the drawings.
  - **Order:** "Start here" on the check's result opens the story that fits the learner's Mouth level, language and whether a child plays, or today's first bite when no story fits. Until that story is finished it is the only thing marked first, and the road shows no active stop. After it, Home shows the line to try "Tonight", and the next day asks "What did they say back?". Easier stories stay open in the list.
  - **What a finished story changes:** its words and tone pairs count as recognized in the learning graph, and bites that reuse them come first. "They answered" counts as listening practice. Finishing never raises a level or marks a road stop, because repeating a line shows nothing yet.
  - **Saving:** finished stories and replies are kept in `journey_marks` as `story-<language>-<story>-<day>`, so they follow the learner to other devices. Shelves stay on the device under `sprout:<user>:story`.
  - **Listening** (`hear.ts`, `tuneFit.ts`): a speaking turn never calls a learner wrong when it is unsure. The waiter brings the other dish only when two readings of the tune agree and the speech service does not object. Syllables are marked only when the tune and the speech service both heard another tone, so never offline. A voice nobody could follow is asked once more, then the story goes on. With no microphone the learner says the line and taps on, and nothing is reported as heard.
- **Recorded lines** (`frontend/src/spokenLines.ts`): every Chinese line in the starting check and the stories has an ID and can have a recording at `frontend/public/spoken-lines/<language>/<id>.mp3`. List it in `spokenLines.json` as `"<language>/<id>": { "text": "…", "durationMs": 1234 }`. The rules and the MP3 format are those of the starter recordings below. An optional second voice for the check is `<id>-other`. A line with no recording, or whose text differs, uses the device voice.
- **Family strip** (`frontend/src/journey/FamilyStrip.tsx`, `frontend/src/table/`) lets up to six people share the day's bites. A learner with no family gets their own bites, kept on the device. The library's `bites.json` supplies bites. Without it, `openBites.ts` serves two original weeks of starter bites in each language. Bites never use the browser's speech voice: a phrase with no recording shows "Read it aloud". The quiet level items after a bite do use it. A learner's first bites are not made final until the starting check is done or skipped.
- **Starter recordings:** every starter phrase has an MP3 in `frontend/public/starter-audio/`, served with the site, so a learner with no Fridge library still hears it. `frontend/src/starterAudio.json` lists each recording by file with the exact text it says and its length. A phrase plays its recording only when the two texts match, so an edited or swapped phrase has no audio and the tests fail until the recording is fixed. The files are mono, 24 kHz, 48 kbps constant bitrate, with no ID3 or Xing header. The voices are synthetic, from Apache-2.0 models: Cantonese is `hk_voice_343` of [hk-cantonese-cc0](https://huggingface.co/jmtl/hk-cantonese-cc0-qwen3-tts) v0.0.6, Mandarin is `zf_001` of [Kokoro v1.1-zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh), given the pinyin on the page. Do not record with a system or cloud voice whose license forbids sharing the sound.
- **Words** (`frontend/src/words/`) runs the FSRS study session, saved words, known words and saved sentences. `/api/sprout/review` and the word routes share one scheduler, `reviewWord`.
- **Bite history:** `POST /api/sprout/bites/seen` records each bite played, by day, with optional feedback (`again`, `boring` or `too_hard`) from one tap on the receipt. `/api/sprout/state` returns the last 120 as `recent_bites`, and `pick` in `frontend/src/table/bites.ts` offers unseen bites first, then the ones played longest ago. `POST /api/sprout/bites/day` keeps a solo learner's three bites for the day: the first device to ask picks them and the others get the same ones.
- **Curriculum packages** (`src/contracts/curriculum.ts`, `frontend/src/curriculum/`): a Fridge library labeled `sprout-curriculum` holds one `curriculum.json` with arcs, lessons, characters, phrase packs, branching dialogues and roleplays, plus its audio. Lessons show in Library, Courses. A package is validated before it is kept, and a broken one leaves the learner's last working copy in place, with the ID of the library that has its audio. That copy is kept per account. `language` can be any BCP 47 code. Set `language.speech` only when Sprout can score it. Lesson text stays in Fridge; `tests/fixtures/curriculum.json` is a made-up example.
- **Languages:** `src/languages.ts` is the only list. Each entry has its tags, script, reading system, tones, voice hint and whether the speech agent can score it. Words, cards, phrases, levels, bites, curricula and the proofreader accept any entry. `supportedByDefault` puts a language in the app's switcher, and then the type checker asks for its road, scene, starter bites and onboarding lines. Spanish is there without them, so it cannot be a learner's `primary_lane` yet.
- **Card text:** `card_texts` holds one row per card and language, with its reading, notes and audio. Cantonese and Mandarin stay in their `ear_cards` columns too, and triggers keep both in step, so older clients see the same cards. A card gains a `texts` field only when it has more than those columns hold.
- **Learning graph** (`frontend/src/graph/`) links glue patterns, characters, tone pairs, clips and course lessons. `core.ts` and `model.ts` hold the built-in patterns and the graph logic. The Worker imports both, so keep them free of DOM code. A `graph.json` in the feed library adds patterns, clips and course lessons. Never put private lesson titles or IDs in this repository.
- **Speaking practice** (`frontend/src/speech/ShadowSheet.tsx`) is one sheet that Watch, Home, Words and the graph open with a `ShadowRequest`. The browser compares pitch. The speech agent checks the words when it is online, and the sheet says "Checking tune only" when it is not. A pass marks the matching graph nodes as spoken.
- **Starting check** (`frontend/src/onboarding/`) opens once for a new user and again from "Check my level" in Settings. It asks who is holding the phone, which language, and whether people spoke it around them, then tries Ear, Mouth, Tune and Eyes in turn. Each part stops once it has found the level, and has a time limit, and the whole check ends at four minutes. A child of four or more plays a short version with a grown-up. Without a microphone it skips Mouth and the copying part of Tune. With neither recordings nor a device voice for the language it skips Ear and Tune. The recording never leaves the device.
- **Levels** (`src/levels/`, `src/contracts/levels.ts`): each language keeps four lines, from 0 to 5. Every line says whether it was measured, told to us by the learner, or unknown, and why. `check.ts` holds the rules of the check, `start.ts` turns the lines into a starting point, and `week.ts` corrects them. They are pure functions. The level a learner sees is Mouth, by name and picture and never as a number. Eyes never blocks anything.
  - **What it changes:** the first open stop on the road, today's bites, the first phrase pack, the order and speed of clips, and whether characters and readings show. Stops below the level say "You know this". They still open and never count as done. When Mouth is more than one step ahead of Tune, old words come back before new ones.
  - **Correction** (`frontend/src/level/`): bites and word sessions end with up to two extra items, one level above and one below. Three reach hits in the last four, on three different days, move a line up one. Two floor misses in the last three move it down one. Both show the next day. `bank.ts` holds their lines.
  - The older `POST /api/sprout/level-set` still works and is marked as told by the learner.
- **Language look** (`frontend/src/critters/`, `frontend/src/theme/surfaces.css`): `data-lane` on the app switches the scene, greeting, colors and course order between Hong Kong Cantonese and Taiwan Mandarin. `courseLane` in `frontend/src/courseProgress.ts` decides which language a course belongs to.
- **Fast start:** Home opens from `/api/sprout/state` alone. It carries the user ID, both sets of preferences, complete counts and the 40 cards due first (at most 16 KB of cards). `?cards=60` asks for up to 60, which the Minecraft bridge uses. `/api/sprout/cards?after=<id>` pages through the rest in the background. Phrase packs and the open bank load when Practice or My phrases opens. `frontend/src/fridgeKeep.ts` keeps the last Fridge list and the Home files (`feed.json`, `graph.json`, `bites.json`) on the device, which is safe because a published library never changes. Files go when their library leaves the list, and everything goes on sign-out.
- **When Fridge fails:** `fridgeApi.library()` rejects on any failure, including one malformed item. Never turn that into an empty list, because saving an empty list deletes the kept files. "Start today" waits until 1.2 seconds after page load, or until the Fridge list fails, then offers starter bites. They are saved, or locked for the family, only when one is played, so the library's own bites still replace them if they arrive first. A family bite plays only after the lock is confirmed, and it plays the bite that won. Every Fridge read has a total time limit (`maxMs`).
- **Errors:** `src/failures.ts` logs each unhandled error as one JSON line made only of fixed words, numbers and flags. Add new causes to `KINDS`, and never log a message. A read that hits a restarting Durable Object is tried once more, then answers 503. Writes are never repeated.
- **Retries and time limits:** each failure is repeated in one place. The edge repeats the sign-in check, the Worker repeats a read of a restarting Durable Object, and `steadyFetch` repeats dropped connections and Fridge calls. A server that already repeated the work answers with `Retry-After: 5`, and `steadyFetch` then stops. The Apps manager answers within 5 seconds, the edge waits 8 and the browser 10, so every layer hears why the one below it failed.
- **401 or 503:** the Worker answers 401 only when nobody, or somebody else, is signed in. The browser then forgets everything it keeps for the learner. A sign-in that could not be checked is a 503, which never clears anything.
- **Hidden libraries:** `frontend/src/libraries.ts` lists the Fridge labels that hold data rather than courses. Add new data labels there so their files never show in Library.
- **Loading:** each tab, sheet and the onboarding flow is a separate chunk behind `LazyBoundary`, fetched when opened or when the browser is idle. Keep runtime `zod` imports out of `SproutApp.tsx` and the modules it imports directly.
- **Characters:** `Avatar.tsx` puts a `Critter` (`frontend/src/critters/`, animated SVG) in a round medallion. Callers pass an animal, size and mood (`idle`, `wave`, `listen`, `check` or `cheer`).
- **One SQLite Durable Object for everyone:** `SproutDO` (binding `APP`, name `singleton`) holds every learner's preferences, four level lines for each language, FSRS cards, review logs, phrases, tutor sessions, words, graph and bite history, and every family table with its seats, invites and completions. SQLite has no row-level security, so the code keeps learners apart:
  - The object answers 401 without a valid `X-Commons-App-User` and 404 under any other name.
  - Each learner table starts its primary key and indexes with `user_id`, so two learners can hold the same card, lesson or word.
  - Every query names `user_id` and binds the caller. `tests/scope.test.ts` fails on one that does not, and on one that would scan other learners' rows. Add new routes to `tests/everyRoute.ts`, which it and `tests/isolation.test.ts` run.
  - Read rows with `columnsOf(table)`, not `*`, so an answer never carries `user_id`.
  - Never use `blockConcurrencyWhile` or `deleteAll` here. Either would reach every learner.
- **Moving from the old objects:** learners used to have one `SproutAppDO` each (`user:<uuid>`, binding `SPROUT`) and each family table one `SproutTableDO` (`table:<uuid>`, binding `TABLES`). A learner's first request copies their rows and records it in `migrated_users` in the same transaction. That transaction also lists their family tables in `pending_tables`. Each table is then copied on its own and recorded in `migrated_tables`. An old invite link or table address copies that table first, so it works before the person who made it returns. The old object is sealed (`_legacy_sealed`) and keeps its rows. It refuses every write with a 409, and an unused one stays empty. If the learner's old object cannot answer, nothing is marked, they get a 503 and the next request tries again. If a family table cannot answer, only that table gives a 503. It stays in `pending_tables`, and listing the tables or opening that one tries again. After release, fix forward: the old Worker cannot see anything written to `SproutDO`. Delete the old classes only in a later release, once nobody is left to copy. First check:
  - `pending_tables` is empty.
  - `migration_skips` lists old rows that the new tables refused, with a reason of `constraint` or `invalid_value`. Only the sealed old object still has them.
  - The log has no `sprout_legacy_extra_tables`. It counts tables that a learner made with the old SQL tool, which are not copied.
- **Test account reset:** `POST /api/sprout/test/reset` deletes only the caller's rows, seats and family scores, in one transaction. The caller stays in `migrated_users` with a `reset_at`, so their old rows never come back and a family table copied later does not seat them again. It works even when an old family table cannot be read.
- **100% Open CC-BY Starter Data:** ships 8 level-grouped (`L1–L4`, 48 dual-lane sentences) Phrase Packs, 60 Hong Kong Cantonese ↔ Taiwan Mandarin Bridge pairs, 11 tone minimal pairs, and 16 link-only Learn Shelf references sourced exclusively from CC-BY 2.0 Tatoeba, CC-BY 4.0 HKCanCor, and Taiwan MOE TBCL. No purchased video courses or scraped dictionaries are bundled.
- **Speech broker:** `SpeechBrokerDO` (binding `SPEECH`, one object) relays scoring requests to the speech agent. It stays apart from `SproutDO`, so audio and long waits never hold up learners' data. The Worker checks who is signed in and calls the broker itself (`src/routes/speech.ts`). The agent connects by WebSocket to `/api/speech/agent` with an `X-Sprout-Speech-Key` header whose SHA-256 matches the public `SPROUT_SPEECH_KEY_SHA256` variable in `wrangler.jsonc`. The key itself is random and lives only on the agent's machine; to change it, update both. Any other key gets a 404. When a learner opens the speaking sheet, the broker sends the agent the text `wake`, so a model the computer has swapped out is loaded before the 6-second scoring limit starts.
- **Schema changes:** append a numbered step to `src/migrations.ts`. Do not edit a step that has shipped. List a new learner column in `learnerColumns` (`src/storage.ts`), which exports, imports, copies and resets all use.
- **Native iOS shell:** the shell runs this same site from a checked local copy. `vite build` writes `app-manifest.json` (`scripts/app-manifest.ts`): a version plus the SHA-256 and size of every served file. The Worker answers `/app-manifest.json` and `/api/version` without sign-in and with `no-store`, and sends a 404 when a build has no manifest. `frontend/src/nativeBridge.ts` holds the typed messages. In a browser it is off and nothing is sent. `nativeUpdates.ts` lets the shell reload into a new build only from an idle Home. `nativePlayback.ts` moves lesson sound to the shell while the page is hidden. `learnerStorage.ts` reads and writes the learner's `sprout:<user>:<name>` values. In a browser that is `localStorage`; in the shell a durable copy is kept too, and read when iOS has cleared `localStorage`. Signing out or changing account removes the other learner's values from both. The shell opens Google sign-in in the system's sign-in sheet ([how the ticket gets back](../../docs/apps/HOSTING.md#native-app-sign-in)).
- **iOS-Ready JSON API + MCP:** all app actions run through `/api/sprout/*` JSON routes, in-browser WebMCP (`@ui-sdk/react/agent`), and Remote MCP (`projects/commons/backend/sprout_mcp/`). MCP tools call these same routes. There is no raw SQL route, because it could read every learner.

## Commands

Run from `projects/sprout/`:

- `npm run deploy:check` — TypeScript check, Worker + frontend Vitest suites, and Vite production build
- `npm run build` — frontend build + credential-free `wrangler deploy --dry-run`
- `npm run dev` — local Worker dev server
- `npm run cold-load -- [runs]` — sign in as this computer's [test account](../../docs/test-accounts.md), empty its Sprout data, and time first and return visits on the live site. It fails on a 5xx, an unexpected 4xx, a boot answer over 40 KB or a stale answer. Options after the number go to `cozy-tester.py`
- `npm run playtest -- [days]` — play as a new learner for 14 days against the local Worker, moving its clock a day at a time. Reports repeats, exercise streaks, new phrases, dead ends, errors and missing audio, with and without bite history. Fails if a phrase has no recording or any of the first 14 days has nothing new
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
on-demand preview and a link that uses the viewer's existing Drive permissions.
Drive controls its own clock. The viewer can read along manually or choose a
local copy to synchronize the transcript, replay a line or loop it.

An optional `transcript` property names a root-level JSON file such as
`episode-01.json`. Use seconds on the video clock. Each line requires `start`,
`end` and `text`. The reading and English translation are optional. Mark
automatic captions with `"machine": true`.

```json
{
  "source": "Practice subtitles",
  "cues": [
    { "start": 1.2, "end": 2.5, "text": "早晨", "reading": "zou2 san4", "english": "Good morning" }
  ]
}
```

Sprout fetches each transcript when its title opens. The search box also
searches imported and previously opened lines during that session. Use
**Add transcripts** to search many titles at once. A local JSON pack uses
`{"format":"sprout-transcripts-1","tracks":{"TITLE_ID":TRANSCRIPT}}`, with each
key matching an existing catalog ID and each value a transcript object as
above. A pack may also carry a `glossary` of Chinese words mapped to
`[reading, meaning]`, a plain-text `credit`, and `posters` keyed by title ID.
Posters must be embedded JPEG data URLs under 500,000 characters each.
Selecting a marked word pauses playback and opens its meaning.
The pack limit is 16 MB and 100,000 total lines. For one title,
**Add subtitles** accepts SRT, WebVTT or a transcript JSON file up to 4 MB.
Imported files stay in memory until you leave Shows. Saved lines keep title
IDs and timestamps in the learner's browser. Reattach a local track to
read its text again after leaving.

Freeze the folder outside the repository, then run
`fridge publish OBJECT_ID --app sprout --kind media --label sprout-movies-tv`.
Keep the index private along with the videos. It is a snapshot and needs
republishing when the source collection changes.
