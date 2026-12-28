# Loop

A vertical feed of short films directed by AI, drawn in the browser with three.js and Canvas. Loop is a public
[Cozy App](../../docs/apps/COZY-APP.md) at `https://loop.cozycommons.dev`.

Anyone can watch, like, save and share without an account. A visitor is known by a random `__Host-loop-viewer`
cookie. People who sign in from the account button keep their likes and films on every device. Signing in starts
with the account's own history: what a browser did before stays with its cookie and comes back after signing out.

## Films

- **Launch library:** 63 films. `library.json` is bundled with the page and the Worker, and the art and narration in
  `public/` are static assets. They play without the API, a database or a key.
- **New films:** made with OpenAI when the `OPENAI_API_KEY` secret is set. Someone who types a request gets a film for
  it. Someone who has watched a film and is running low gets more to their taste. Without the key, the feed keeps
  playing the launch library and says new shorts are paused.

## API

| Route | What it does |
| --- | --- |
| `GET /health` | Checks the Worker |
| `GET /api/loop/health` | Returns the signed-in user ID and role, or `null` and `public` |
| `GET /api/feed?clip=ID` | Ranked unseen films, history and the shared film, if any |
| `GET /api/feed?image=ID`, `?voice=ID` | Art and narration of a generated film |
| `POST /api/feed` | `{kind: "watch", id, value}`, `{kind: "liked" or "saved", id, value}` or `{kind: "generate", note}` |

The page sends `X-Loop-Account` with every POST. If another tab has since changed accounts, the Worker answers 409
and saves nothing. The page then drops everything it held for the old account, ignores answers still on their way for
it, and loads the new one's feed. It also checks who is signed in each time its tab comes back. A generated film is visible to its owner and to anyone with its share link.

## Where the work happens

- The stateless Worker ranks the feed and makes every OpenAI call, so a slow film never blocks the Durable Object.
- Each request makes one film, to stay inside the 10 ms of CPU that Workers Free allows. A film takes a minute or
  more, and closing the page cancels it.
- Narration is stored as the MP3s OpenAI returns, one per shot, back to back. `voiceBytes` has their lengths, and
  `sound.js` starts each with its shot.
- `LoopDO`, one SQLite Durable Object, holds reactions, notes, rate limits and generated films.

## Limits

| What | Limit |
| --- | --- |
| Films made in 24 hours | 300 in all, 220 of either kind (typed or automatic), 120 per network, 60 per viewer per hour |
| Bursts | 12 a minute in all, 8 per network, one of each kind per viewer every 7 seconds |
| Reactions | 300 in 10 minutes and 2,000 a day, for each signed-in viewer or each network of visitors |
| Stored films | 200 films and 100 MiB of art and narration |
| Stored reactions and notes | 20,000 and 1,000 |

Over the film limit, films that nobody liked or saved go first: those their owner has watched, then the oldest. If every
film is liked or saved, one goes anyway. Over the stored reaction limit, visitors' oldest plain views go before
signed-in people's. Networks are stored only as salted hashes, removed by the next request a day later.

A failed film still uses its slot, unless OpenAI refused the first call and so charged nothing. That one counts only
toward the bursts. The page waits longer after each failure before it asks again on its own.

`loop_totals` and `loop_meta` hold the likes per film and the number of stored reactions. SQLite triggers update them
with every write, so showing a feed never reads the whole reaction table.

## Develop

Run from `projects/loop` with Node 24 or newer.

```sh
npm ci --ignore-scripts
npm run dev            # build the page and run the Worker locally
npm run deploy:check   # typecheck, all tests and the production build
npm run build          # production build and a Wrangler dry run
```

To make films locally, put `OPENAI_API_KEY=...` in `.dev.vars`, which Git ignores. This costs money. Tests never
call OpenAI.

Merging to `main` deploys the Worker. The [edge manifest](../../infra/apps/edge/apps.json) registers the app, and the
[edge Worker config](../../infra/apps/edge/wrangler.jsonc) supplies its domain and service binding.
`Cozy Commons Apps Pilot` in Coolify must also deploy the same revision to register the app
([Apps hosting](../../docs/apps/HOSTING.md)). To turn on new films, run `npx wrangler secret put OPENAI_API_KEY` here.
