-- ESPN scoreboard relay: raw public-scoreboard payloads pushed by an
-- off-backend relay (the backend's egress IP is 403'd by ESPN's edge
-- for site.api.espn.com, so a Muse cron on a residential-egress host
-- fetches the payloads and POSTs them to /espn/scoreboard/relay).
-- One row per ESPN `dates` request key: a day (YYYYMMDD) or a month
-- (YYYYMM, fetched with limit=1000). The slate layer
-- (espn/scoreboard.py) serves a date from the stored payload while it
-- is fresh and falls back to the NBA schedule feed when none is.
-- Payloads are public schedule data — no credentials, nothing
-- per-account — so the table is keyed by request key alone.
-- Lives in the shared app-schema ("beli") family; see migration_runner.py.

create table if not exists public.espn_scoreboard_payloads (
  request_key text primary key,
  payload jsonb not null,
  fetched_at timestamptz not null,
  received_at timestamptz not null default now()
);

alter table public.espn_scoreboard_payloads enable row level security;
revoke all on public.espn_scoreboard_payloads from public, anon, authenticated;
grant select, insert, update, delete on public.espn_scoreboard_payloads to service_role;
