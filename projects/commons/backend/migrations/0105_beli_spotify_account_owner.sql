-- One Spotify tracker account per Commons user. Onboarding stores the
-- signed-in user as owner_user_id and replaces that user's row on reconnect
-- (projects/commons/backend/spotify/accounts.py); this index stops two
-- concurrent callbacks from leaving a second row whose token is never retired
-- and which keeps a poller slot. Rows from before onboarding required a user
-- stay NULL and are not polled.

create unique index if not exists spotify_accounts_owner_user_id_key
  on public.spotify_accounts (owner_user_id) where owner_user_id is not null;
