create table public.smart_home_commands (
  id uuid primary key default gen_random_uuid(),
  home_id uuid not null references public.smart_home_profiles(id) on delete cascade,
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  source_mode text not null check (source_mode in ('simulated', 'live')),
  entity_ids text[] not null check (cardinality(entity_ids) between 1 and 10),
  desired text not null check (desired in ('on', 'off')),
  brightness_pct smallint check (brightness_pct between 1 and 100),
  client_id text,
  state text not null default 'queued' check (state in ('queued', 'claimed', 'done', 'failed')),
  outcomes jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 seconds',
  claimed_at timestamptz,
  finished_at timestamptz,
  unique (home_id, idempotency_key)
);

create index smart_home_commands_claim_idx
  on public.smart_home_commands (home_id, source_mode, state, expires_at);
create index smart_home_commands_age_idx
  on public.smart_home_commands (home_id, created_at);

alter table public.smart_home_commands enable row level security;
revoke all on public.smart_home_commands from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.smart_home_commands to service_role;
