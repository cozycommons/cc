# `cozy publish` — Private Content Releases for Cozy Apps

`cozy publish` lets any Cozy App serve owner-published private files (audio clips, phrase packs, images, transcripts) **same-origin** from Cloudflare R2 with Range support and immutable browser caching, while keeping public git 100% open and staying safely inside Cloudflare's $0 Free tier via a hard budget and rotating-bucket `prune`.

Use this only for small files that a Cloudflare Worker serves itself. Large files, game data, media libraries and archives go in [Cozy Fridge](cozy-fridge/PRODUCT.md), which is the default (see `AGENTS.md`).

## Storage & Free-Tier Protection

- **One private R2 bucket per app (`cozy-<slug>-blobs`):** bound to the Worker as `BLOBS` (`r2_buckets`), no public bucket access, no custom domain, no R2 keys in the Worker.
- **Rotating-bucket budget (`COZY_BLOBS_BUDGET_BYTES`, default 500 MB):** keeps Cozy App blobs safely under Cloudflare's 10 GB Free Standard tier (even alongside Crowdset). Run `publish --prune` or `prune --keep 2` to automatically delete blobs not referenced by the active release and recent rollback history.
- **Per-file cap (`COZY_BLOBS_MAX_FILE_BYTES`, default 100 MB):** multi-GB video courses belong in a self-hosted vault (`tier: "vault"`), never in R2.
- **Public-repo safety:** the CLI refuses any source directory inside the `cozy-commons` git worktree.

## Bucket Key Layout

```text
app/<sha256>                    owner-published blobs readable by admitted app members
user/<uuid>/<sha256>            per-user private blobs (derived strictly from X-Commons-App-User)
releases/<release_sha256>.json  immutable canonical release manifests (cozy-release/1)
channels/<name>.json            mutable channel pointer + activation history (cozy-channel/1)
```

## App Integration

1. Bind `BLOBS` in `projects/<slug>/wrangler.jsonc`:
   ```jsonc
   "r2_buckets": [{ "binding": "BLOBS", "bucket_name": "cozy-<slug>-blobs" }]
   ```
2. Apps using `createWorker` from `@cozy/app/worker` automatically serve `/api/blobs/app/<sha256>`, `/api/blobs/me/<sha256>`, and `/api/release/<channel>` when `BLOBS` is bound. Custom routers call `blobRoutes(env, request, user)` from `@cozy/app/blobs` after validating `X-Commons-App-User`.
3. `infra/apps/edge` preserves `Cache-Control: private, max-age=31536000, immutable` strictly on `200`/`206` responses from `/api/blobs/(app|me)/<64-hex-sha256>`.

## CLI Commands

Provide bucket-scoped R2 Object Read & Write credentials via environment variables (`COZY_R2_ACCOUNT_ID`, `COZY_R2_ACCESS_KEY_ID`, `COZY_R2_SECRET_ACCESS_KEY`):

```bash
npm run cozy:publish -- <slug> dry-run  <dir> [--channel live]
npm run cozy:publish -- <slug> publish  <dir> [--channel live] [--no-activate] [--prune] [--keep 2]
npm run cozy:publish -- <slug> list     [--channel live]
npm run cozy:publish -- <slug> activate <release-prefix> [--channel live]
npm run cozy:publish -- <slug> rollback [--channel live]
npm run cozy:publish -- <slug> prune    [--keep 2] [--dry-run]
```
