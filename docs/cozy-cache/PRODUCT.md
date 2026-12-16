# Cozy Cache

## Summary

Cozy Cache is encrypted, tiered storage for Commons members. Each member plugs
in their own Google Drive as a cold tier. The Commons VPS adds a size-capped hot
tier and a blind relay. Members share objects with each other in two ways: a
revocable read grant that leaves the bytes where they are (zero-copy), or a copy
grant that moves a full copy into the other member's cold tier through the VPS.

Cloudflare R2 is not part of v1. Revisit it only if a Workers-hosted Cozy App
needs blobs at the edge, or VPS egress or disk becomes the limit.

## Behavior

1. A member enrolls a machine from the CLI. The machine shows a short code, and
   the member approves it on `/account#cache` in a signed-in browser. Approval
   gives that machine a revocable node token scoped to its owner. No agent or
   API call can approve a machine.
2. Enrollment authorizes Google Drive on the machine itself. The Drive refresh
   token never leaves the machine. Commons and the VPS hold no Drive token.
3. Everything stored in a cold tier is compressed with zstd level 9 and then
   encrypted on the member's machine. Google sees ciphertext, a sha256 path and
   sizes. It never sees names, catalog entries or contents.
4. A member's browser can open their own objects. A hot copy is served from the
   VPS at once. A cold object shows "warming" while one of the member's online
   machines fetches it, then opens without a reload.
5. The hot tier has hard limits: a maximum object size, a per-member quota, and
   a total cap on a fixed-size volume. A request that would exceed them gets a
   clear "over quota" or "too large" answer. The cache never overfills.
6. Hot copies expire on a TTL unless pinned. An object leaves the hot tier only
   after its cold copy is verified. The cold copy is the permanent one.
7. A member can grant another member read access to an object or collection.
   The grantee opens it from the owner's cold tier without a second copy.
   Removing the grant stops access for later requests.
8. A member can grant a copy. The bytes stream from the owner's machine through
   the VPS relay into the grantee's cold tier, paced by a capped spool. The
   transfer survives either machine going offline. A delivered copy cannot be
   revoked, and the approval screen says so.
9. Some kinds can never be shared, enforced by the server: disc images and game
   saves. They move only between the owner's own machines.
10. Agents connected to Commons MCP can list and search their member's objects
    and propose a warm, a pin or a grant. A proposal does nothing until the
    member approves it on `/account#cache`. Agents never receive file contents,
    download links, original file names or error text from storage providers.
11. A machine that belongs to another member never receives a job, key or
    plaintext for objects it was not granted, even if that member controls the
    machine fully.
12. Google Drive limits are respected across all of a member's machines
    together: 750 GiB of uploads per day per Google account and its request
    rate. When a limit is hit, every machine on that account waits.

## Non-goals for v1

- Public links or sharing outside Commons members.
- Editing objects in place. Changes are new objects; game saves are snapshots
  with a checkout lease.
- Any storage provider other than Google Drive for the cold tier.
- Agents running storage work. All background work is deterministic code.
