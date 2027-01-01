# Cozy Fridge

## Summary

Cozy Fridge is encrypted, tiered storage for Commons members. Each member's own
Google Drive is the freezer: cheap, permanent and encrypted. The Commons VPS is
the fridge: a size-capped hot tier and a blind relay. `fridge freeze` puts
something in the freezer, `fridge thaw` brings it back, and `fridge share`
gives another member read access (zero-copy) or a full copy.

Fridge is the default for large files across Commons projects, ahead of
Cloudflare R2 or any other paid bucket. R2 is only for Crowdset and for small
files a Cloudflare Worker serves itself. `AGENTS.md` holds the rule.

## Behavior

1. Onboarding is one command and one click. A member runs the install line from
   `/account#fridge` on a machine. The browser opens, already signed in, and the
   member approves the machine. That is the only click for every machine after
   the first.
2. The first machine also asks for one Google consent. The Drive token lands on
   that machine directly; Commons never sees it. Later machines receive the same
   token and the owner key from an enrolled machine, encrypted to the new
   machine's key, so Commons relays them without being able to read them.
3. No agent or API call can approve a machine. A revoked machine's token stops
   working on its next request.
4. The CLI compresses archives with zstd and encrypts them on the member's
   machine. `freeze --compression` defaults to `best` and offers faster levels.
   Google sees ciphertext, sha256 paths and sizes. It never sees names,
   catalog entries or contents.
5. The CLI is one binary with no runtime to install. It prints JSON, never
   prompts, and reports errors as fixed codes, so agents and scripts drive it
   safely. Updating it is replacing the binary.
6. A member's browser can open their own objects. A hot copy is served from the
   VPS at once. A frozen object shows "thawing" while one of the member's online
   machines fetches it, then opens without a reload.
7. The fridge has hard limits: a maximum object size, a per-member quota, and a
   total cap on a fixed-size volume. A request that would exceed them gets a
   clear "over quota" or "too large" answer. The fridge never overfills.
8. Hot copies expire on a TTL unless pinned. An object leaves the fridge only
   after its frozen copy is verified.
9. Each object has a replica count by class: regenerable data keeps one frozen
   copy, cited datasets one by default, and irreplaceable data (photo decisions,
   game saves, disc images the member owns) two, the second in another Google
   account the member owns. Only `regenerable` and `cited` objects can opt into
   `--ttl` at freeze time. Expiring objects cannot be published or satisfy a
   permanent backup request. `fridge prune --apply` skips local publications
   and records expirations before reclaiming unreferenced blobs. Failed
   deletions are retried on the next run. `fridge verify --sync` refreshes
   the catalog before checking backups.
10. A member can grant another member read access to an object or collection.
    The grantee opens it from the owner's freezer without a second copy.
    Removing the grant stops access for later requests.
11. A member can grant a copy. The bytes stream from the owner's machine through
    the VPS relay into the grantee's freezer, paced by a capped spool. The
    transfer survives either machine going offline. A delivered copy cannot be
    revoked, and the approval screen says so.
12. Disc images and game saves can be shared like anything else, by the
    owner's own choice.
13. Agents connected to Commons MCP can list and search their member's objects
    and propose a thaw, a pin or a grant. A proposal does nothing until the
    member approves it on `/account#fridge`. The one exception is `fridge share`
    on the member's own machine, which changes what someone can open at once, but
    only for people the member already added. Agents never receive file contents,
    download links, original file names or error text from storage providers.
14. A machine that belongs to another member never receives a job, key or
    plaintext for objects it was not granted, even if that member controls the
    machine fully.
15. Google Drive limits are respected across all of a member's machines
    together: 750 GiB of uploads per day per Google account and its request
    rate. When a limit is hit, every machine on that account waits.
16. Objects frozen by the earlier Python `cold` tool stay readable, sealed or
    not.

## Non-goals for v1

- Public links or sharing outside Commons members.
- Editing objects in place. Changes are new objects; game saves are snapshots
  with a checkout lease.
- Any freezer other than Google Drive.
- Repairing corrupted objects. Corruption is detected; a second replica is the
  recovery path.
- Agents running storage work. All background work is deterministic code.
