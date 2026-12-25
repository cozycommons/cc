-- Cozy Home: self-contained, owner-scoped smart-home profile, apartment layout,
-- and outbound-pushed telemetry snapshots.
-- Cozy Commons VPS never calls into a user's home LAN; the user's local Home
-- Assistant or simulator pushes sanitized snapshots outbound over HTTPS using a
-- per-home bearer ingest token (`cch_...`), stored only as a sha256 hash.

create table if not exists public.smart_home_profiles (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null unique,
  name text not null default 'My Home',
  layout jsonb not null default '{}'::jsonb,
  device_pins jsonb not null default '{}'::jsonb,
  ingest_token_hash text unique,
  ingest_token_prefix text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.smart_home_profiles enable row level security;
revoke all on public.smart_home_profiles from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.smart_home_profiles to service_role;

create table if not exists public.smart_home_snapshots (
  id uuid primary key default gen_random_uuid(),
  home_id uuid not null unique references public.smart_home_profiles(id) on delete cascade,
  source_mode text not null default 'simulated',
  captured_at timestamptz not null default now(),
  summary jsonb not null default '{}'::jsonb,
  devices jsonb not null default '[]'::jsonb,
  history jsonb not null default '[]'::jsonb,
  events jsonb not null default '[]'::jsonb,
  received_at timestamptz not null default now()
);

create index if not exists smart_home_snapshots_home_received_idx
  on public.smart_home_snapshots (home_id, received_at desc);

alter table public.smart_home_snapshots enable row level security;
revoke all on public.smart_home_snapshots from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.smart_home_snapshots to service_role;
