create table public.cli_tokens (
    id uuid primary key default gen_random_uuid(),
    owner_user_id uuid not null,
    label text not null check (length(btrim(label)) > 0 and label ~ '^[[:print:]]{1,80}$'),
    token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
    token_prefix text not null check (token_prefix ~ '^czc_[A-Za-z0-9_-]{6}$'),
    scopes text[] not null check (cardinality(scopes) between 1 and 3
        and scopes <@ array['arcade:release', 'arcade:stage', 'perf:read']),
    created_at timestamptz not null default now(),
    last_used_at timestamptz,
    expires_at timestamptz,
    revoked_at timestamptz
);
create index cli_tokens_owner on public.cli_tokens (owner_user_id, id);

create table public.cli_login_challenges (
    id uuid primary key default gen_random_uuid(),
    user_code text not null unique check (user_code ~ '^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'),
    poll_token_hash text not null unique check (poll_token_hash ~ '^[0-9a-f]{64}$'),
    label text not null check (length(btrim(label)) > 0 and label ~ '^[[:print:]]{1,80}$'),
    scopes text[] not null check (cardinality(scopes) between 1 and 3
        and scopes <@ array['arcade:release', 'arcade:stage', 'perf:read']),
    status text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'consumed')),
    approved_by uuid,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default (now() + interval '10 minutes'),
    check ((status in ('approved', 'consumed')) = (approved_by is not null))
);
create index cli_login_challenges_expiry on public.cli_login_challenges (expires_at);

alter table public.cli_tokens enable row level security;
revoke all on public.cli_tokens from public, anon, authenticated;
grant select, insert, update, delete on public.cli_tokens to service_role;

alter table public.cli_login_challenges enable row level security;
revoke all on public.cli_login_challenges from public, anon, authenticated;
grant select, insert, update, delete on public.cli_login_challenges to service_role;
