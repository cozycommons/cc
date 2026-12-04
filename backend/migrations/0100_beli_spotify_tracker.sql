-- Spotify listening tracker: per-user accounts, play log and top-item
-- snapshots. One account is one person's Spotify connection: the OAuth
-- refresh token is Fernet-encrypted at rest (SPOTIFY_CREDENTIALS_KEY,
-- see credential_keys.py) and the personal API token ("ccs_...") is
-- stored only as its sha256 hash, shown once at onboarding. Lives in
-- the shared app-schema ("beli") family; see migration_runner.py.

create table if not exists public.spotify_accounts (
  id uuid primary key default gen_random_uuid(),
  label text not null default 'spotify',
  spotify_user_id text,
  refresh_token_enc text not null,
  access_token_enc text,
  access_expires_at timestamptz,
  scopes text not null default '',
  token_hash text not null unique,
  token_prefix text not null,
  owner_user_id uuid,
  last_polled_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.spotify_accounts enable row level security;
revoke all on public.spotify_accounts from public, anon, authenticated;
grant select, insert, update, delete on public.spotify_accounts to service_role;

-- One row per play the poller observed in /me/player/recently-played.
-- Tracks and episodes share the table (item_type discriminates): a
-- podcast play carries show_id/show_name, a track play carries
-- artist/album fields. The unique key is the poller's dedupe contract —
-- Spotify returns the last 50 plays on every poll, so the same play is
-- re-seen many times; (user_id, played_at, item_id) identifies it.
create table if not exists public.spotify_plays (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.spotify_accounts(id) on delete cascade,
  played_at timestamptz not null,
  item_type text not null check (item_type in ('track', 'episode')),
  item_id text not null,
  item_name text not null,
  duration_ms integer not null default 0,
  artist_id text,
  artist_name text,
  album_id text,
  album_name text,
  show_id text,
  show_name text,
  context_uri text,
  received_at timestamptz not null default now(),
  unique (user_id, played_at, item_id)
);

create index if not exists spotify_plays_user_played_idx
  on public.spotify_plays (user_id, played_at desc);

alter table public.spotify_plays enable row level security;
revoke all on public.spotify_plays from public, anon, authenticated;
grant select, insert, update, delete on public.spotify_plays to service_role;

-- One row per (account, kind, time_range, day): the account's top
-- tracks or top artists exactly as Spotify's /me/top endpoint returned
-- them, kept as jsonb so the read path serves the latest snapshot
-- without re-deriving ranks. captured_on makes the daily snapshot
-- idempotent — re-running the poller the same day replaces the row.
create table if not exists public.spotify_top_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.spotify_accounts(id) on delete cascade,
  kind text not null check (kind in ('tracks', 'artists')),
  time_range text not null check (time_range in ('short_term', 'medium_term', 'long_term')),
  captured_on date not null,
  items jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (user_id, kind, time_range, captured_on)
);

create index if not exists spotify_top_snapshots_user_kind_idx
  on public.spotify_top_snapshots (user_id, kind, time_range, captured_on desc);

alter table public.spotify_top_snapshots enable row level security;
revoke all on public.spotify_top_snapshots from public, anon, authenticated;
grant select, insert, update, delete on public.spotify_top_snapshots to service_role;
