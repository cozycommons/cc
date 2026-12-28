# cc-arcade-rooms

Live rooms and co-op signaling for the [Arcade](../../docs/cozy-arcade.md#rooms-and-relay), at
`https://arcade-rooms.cozycommons.dev`.

The Commons API keeps its rooms in memory, so every deploy of it ends every match. This Worker keeps them in SQLite Durable
Objects instead. It is not behind `cc-app-edge`, which asks the Apps manager on the VPS about every request: a room must
outlive the VPS. It is off until the API has both settings below, and the API then still serves rooms itself.

| Route | Who | How it is checked |
| --- | --- | --- |
| `GET /v1/health` | Anyone | Nothing. It reads no secret and no object |
| `GET /v1/rooms/stream?ticket=` | The Flash movie, through Ruffle's `socketProxy` | `Origin` and a `room` ticket. Length-prefixed frames |
| `GET /v1/rooms/socket?ticket=` | A web game | The same. JSON text frames |
| `GET /v1/rooms/held?user_id=` | The Commons API | `X-Arcade-Rooms-Signature` |
| `GET`, `POST /v1/coop/rooms` | A Commons page | `Origin`, and a `coop` ticket as the bearer to open a room |
| `GET`, `POST /v1/coop/rooms/:code/signal` | A Commons page | `Origin` and a `coop` ticket |
| `GET /v1/coop/rooms/:code/ws?ticket=&role=&since=` | A Commons page | The same. Signals arrive without polling |

## Objects

| Object | How many | What it holds |
| --- | --- | --- |
| `ArcadeRoomHubDO` | One, `hub` | Every live room. The limits of a player and their held seat reach across rooms |
| `CoopRoomDO` | One for each code, `coop:<code>` | The seats and signals of a co-op room. It is the truth about that room |
| `CoopIndexDO` | One, `index` | The lobby, five rooms for each player and 200 in all. The rooms repair it, so it may be wrong for a while |

- **The protocol is that of `projects/commons/backend/arcade/rooms.py`**, described in
  [Rooms and relay](../../docs/cozy-arcade.md#rooms-and-relay). Three things differ:
  - The ticket in the address says who the player is. The `session` of the `hello` must be there, but it is not read,
    because only the API has the key to it.
  - An `ack` may take up to 500 ms in a busy hub. Each saved row counts against a daily limit, so commits are grouped.
  - A reader is slow when 256 messages that it was sent wait for its `ack`, or 2 MiB wait to be sent. A member may hold back
    1 MiB in all.
- **An `ack` means saved.** It goes out with the commit that holds its message. After a crash or a deploy every seat is held
  for the 30 seconds of grace, and players come back to the same room, match and messages. If both players of a match stay
  away, it has no winner and is not recorded.
- **A write that fails** is tried again, after 250 ms and then twice as long each time up to 30 seconds. Until it succeeds its
  messages get no `ack`, and a join is closed with 1011. Other rooms go on.
- **A commit writes only what is new.** The messages since the last one are one row, `chunk:<room>:<member>:<last seq>`, which
  is deleted once everybody has them. `stream:<room>:<member>` holds how far a stream without chunks came, and
  `snapshots:<room>:<member>` its snapshots. Both the chunk and its deletion count as a written row.
- **One alarm** serves the 5 s for a `hello`, the 120 s of silence, the 30 s of grace and the results. Between events the hub
  hibernates and costs nothing.
- **A match result** is saved with the room it came from and sent to the API until the API takes it: after 2 s, then twice as
  long each time up to 5 minutes, for 72 hours. After 400, 413 or 422 it is dropped. At most five are on their way at once. The
  API counts each match id once, in `arcade_room_match_receipts`, however often it arrives.

## Trust

- **`ROOM_ORIGINS`** may open a room socket, and **`ALLOWED_ORIGINS`** may use co-op signaling. Only the first has
  `https://api.cozycommons.dev`, because the API serves the frame itself while `ARCADE_PLAYER_ORIGIN` is unset.
- **A ticket** is `rt1.<payload>.<HMAC-SHA256>`, both in base64url. The API mints it at `POST /arcade/rooms/ticket`, for a
  launch capability or a Commons session, and it lasts 30 minutes. It holds the user id, launch id, game, display name and
  whether it is a guest. The frame gets a new one every 10 minutes for the next time the movie connects, and at once when a page
  wakes or comes back online with an older one. It names the package version of its launch, so this goes on after a release.
- **The package's wire key never leaves the API.** The movie's encrypted capability is worth nothing here.
- **A signature** is `t=<unix seconds>,v1=<HMAC-SHA256>` of `arcade-rooms`, the time, method, path with query, and body, one on
  each line. It is good for five minutes and for that one call. `tests/vectors.json` holds examples that both sides check.
- **Secrets** are compared in constant time. If `ARCADE_ROOMS_SECRET` is missing or shorter than 32 characters, every route but
  health answers 503.
- **Room codes, payloads and tickets** never enter a log.

## Setup, in this order

1. Make one secret with `openssl rand -hex 32` and save it as the repository secret `ARCADE_ROOMS_SECRET`. The workflow gives it
   to the Worker if the Worker has none, because each change of a secret drops every socket once more. To change it later, or to
   set it by hand: `npx wrangler secret put ARCADE_ROOMS_SECRET`.
2. Merge. [`deploy-workers.yml`](../../.github/workflows/deploy-workers.yml) deploys the Worker and its hostname. Check that
   `GET /v1/health` answers 200 and `GET /v1/coop/rooms` answers 403. A 503 there means that the secret is not set.
3. Give the Commons API the same `ARCADE_ROOMS_SECRET`, and redeploy it. Rooms still run in the API, but it now takes results.
4. When no match is on, set `ARCADE_ROOMS_WORKER_URL=https://arcade-rooms.cozycommons.dev` on the API and redeploy it. New launches use
   the Worker. Play one match between two accounts, and check that it is in the match history.

To go back, unset `ARCADE_ROOMS_WORKER_URL`, redeploy the API and leave the secret, so that waiting results still arrive.
`ARCADE_ROOMS=off` turns live rooms off wherever they run.

## What is left

- **Co-op pages still use the API's `/arcade/coop`.** Moving them needs the Worker in the web app's CSP and its client in
  `CoopRoom.jsx`.
- **Tickets are in the address of a WebSocket**, because neither Ruffle nor a browser can set a header there. They are
  short-lived, and good for rooms only.
- **The account's Workers share 100,000 free requests and 100,000 written rows a day.** `REQUESTS` allows each
  player 240 requests a minute, and each address 240 reads of the public lobby. Calls without a good ticket are refused before
  that limit, and they count against the daily one.
- **All rooms share one object**, so they share its 128 MB and one thread. The caps on rooms, sockets and waiting bytes are there for that.

## Commands

```sh
npm ci --ignore-scripts
npm run deploy:check
npx wrangler deploy --dry-run
```

The tests run the real Worker and objects in the local runtime, with a stand-in for the Commons API.
