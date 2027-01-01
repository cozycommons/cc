-- Per-account scheduler opt-out for Warner Tsang's legacy ESPN accounts
-- (requested and approved by Warner on 2026-12-14). The server-side lineup
-- scheduler (espn/scheduler.py) fans out to every account with
-- lineup_automation_enabled = true. Warner accumulated several onboarding
-- rows for the same league/season during the October 2026 onboarding and
-- extension-prototype work; the old rows still carry his ESPN cookies, so
-- the scheduler kept running his team from multiple rows alongside the
-- Muse cron passes on his active account, causing duplicate-trigger
-- races (see PR #433). His active account
-- (5e65bcb7-02e7-4ebb-adbf-0e4fbf580302) was already opted out through
-- POST /espn/automation/lineup on 2026-12-14; these legacy rows have no
-- surviving API token, so the opt-out is applied here instead.
--
-- Scoped to exactly these four account ids, all verified as Warner's:
--   8bc37e5b-841f-4c49-9a13-e98aae74cc38  previous vaulted account (superseded 2026-10-29)
--   a6d0539e-af70-4ca8-b892-deb01c7f0ffe  first onboard
--   1b810b58-e153-40dc-9136-a3c5a6a7ceca  extension prototype
--   9d542be1-4bda-468f-a47b-bcca19ca4c98  extension prototype
-- Rows are left in place (run history and snapshots stay attached); only
-- the scheduler flag changes. No other account is touched. The update is
-- a no-op for any row that is already disabled or no longer exists.
-- Lives in the shared app-schema ("beli") family; see migration_runner.py.

update public.espn_accounts
set lineup_automation_enabled = false
where id in (
  '8bc37e5b-841f-4c49-9a13-e98aae74cc38'::uuid,
  'a6d0539e-af70-4ca8-b892-deb01c7f0ffe'::uuid,
  '1b810b58-e153-40dc-9136-a3c5a6a7ceca'::uuid,
  '9d542be1-4bda-468f-a47b-bcca19ca4c98'::uuid
)
and lineup_automation_enabled is distinct from false;
