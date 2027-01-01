create table public.cc_mcp_factory_admin_grants (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null,
  granted_by uuid not null,
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid,
  check ((revoked_at is null) = (revoked_by is null))
);
create unique index cc_mcp_factory_admin_active_connection
  on public.cc_mcp_factory_admin_grants(connection_id) where revoked_at is null;

create table public.cc_mcp_factory_admin_requests (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references public.cc_mcp_factory_admin_grants(id),
  operation text not null check (length(operation) between 1 and 80),
  arguments jsonb not null check (jsonb_typeof(arguments) = 'object' and octet_length(arguments::text) <= 65536),
  requested_by uuid not null,
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes',
  approved_by uuid,
  approved_at timestamptz,
  outcome integer check (outcome between 200 and 599),
  result_enc text check (octet_length(result_enc) <= 1500000),
  check ((approved_at is null) = (approved_by is null)),
  check (outcome is null or approved_at is not null)
);
create index cc_mcp_factory_admin_requests_grant on public.cc_mcp_factory_admin_requests(grant_id, requested_at desc);

alter table public.cc_mcp_factory_admin_grants enable row level security;
alter table public.cc_mcp_factory_admin_requests enable row level security;
revoke all on public.cc_mcp_factory_admin_grants from public, anon, authenticated;
revoke all on public.cc_mcp_factory_admin_requests from public, anon, authenticated;
revoke all on public.cc_mcp_factory_admin_grants, public.cc_mcp_factory_admin_requests from service_role;
grant select, insert on public.cc_mcp_factory_admin_grants, public.cc_mcp_factory_admin_requests to service_role;
grant update (revoked_at, revoked_by) on public.cc_mcp_factory_admin_grants to service_role;
grant update (approved_by, approved_at, outcome, result_enc) on public.cc_mcp_factory_admin_requests to service_role;

create function public.cc_mcp_factory_admin_claim(p_request uuid, p_grant uuid, p_approver uuid)
returns setof public.cc_mcp_factory_admin_requests
language sql security invoker set search_path = '' as $$
  with granted as materialized (
    select g.id from public.cc_mcp_factory_admin_grants g
    join public.cc_mcp_connections c on c.id = g.connection_id
    join public.cc_mcp_oauth_state s on s.collection = 'mcp-upstream-tokens' and s.key = c.upstream_token_id
    where g.id = p_grant and g.revoked_at is null and c.revoked_at is null
      and (c.expires_at is null or c.expires_at > statement_timestamp())
      and (s.expires_at is null or s.expires_at > statement_timestamp())
    for share of g, c, s
  )
  update public.cc_mcp_factory_admin_requests r
  set approved_by = p_approver, approved_at = statement_timestamp()
  from granted g
  where r.id = p_request and r.grant_id = g.id and r.approved_at is null
    and r.expires_at > statement_timestamp() and p_approver is not null
  returning r.*;
$$;
revoke all on function public.cc_mcp_factory_admin_claim(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.cc_mcp_factory_admin_claim(uuid, uuid, uuid) to service_role;

create or replace function public.cc_mcp_release_readiness() returns boolean
language plpgsql stable set search_path = '' as $$
declare
  table_name text;
  browser_role text;
  column_name text;
  claim constant text := 'public.cc_mcp_factory_admin_claim(uuid,uuid,uuid)';
begin
  perform public.cc_mcp_oauth_readiness();
  perform public.cc_mcp_project_settings_readiness();
  perform public.cc_mcp_connections_readiness();
  if not exists (select 1 from public.cc_mcp_schema_migrations where version = 4) then
    raise exception 'Cozy Commons MCP: factory admin migration receipt missing';
  end if;
  foreach table_name in array array['public.cc_mcp_factory_admin_grants', 'public.cc_mcp_factory_admin_requests'] loop
    if not exists (select 1 from pg_catalog.pg_class where oid = pg_catalog.to_regclass(table_name) and relrowsecurity) then
      raise exception 'Cozy Commons MCP: factory admin table missing or RLS is disabled';
    end if;
    if not pg_catalog.has_table_privilege('service_role', table_name, 'SELECT')
      or not pg_catalog.has_table_privilege('service_role', table_name, 'INSERT')
      or pg_catalog.has_table_privilege('service_role', table_name, 'DELETE,TRUNCATE') then
      raise exception 'Cozy Commons MCP: factory admin service_role grants changed';
    end if;
    for column_name in select attname from pg_catalog.pg_attribute
      where attrelid = pg_catalog.to_regclass(table_name) and attnum > 0 and not attisdropped
    loop
      if pg_catalog.has_column_privilege('service_role', table_name, column_name, 'UPDATE')
        is distinct from (column_name in ('revoked_at','revoked_by','approved_by','approved_at','outcome','result_enc')) then
        raise exception 'Cozy Commons MCP: factory admin service_role column grants changed';
      end if;
    end loop;
    foreach browser_role in array array['anon', 'authenticated'] loop
      if pg_catalog.has_any_column_privilege(browser_role, table_name, 'SELECT,INSERT,UPDATE,REFERENCES')
        or pg_catalog.has_table_privilege(browser_role, table_name, 'DELETE,TRUNCATE') then
        raise exception 'Cozy Commons MCP: unsafe browser grants on factory admin';
      end if;
    end loop;
  end loop;
  if not pg_catalog.has_function_privilege('service_role', claim, 'EXECUTE')
    or pg_catalog.has_function_privilege('anon', claim, 'EXECUTE')
    or pg_catalog.has_function_privilege('authenticated', claim, 'EXECUTE') then
    raise exception 'Cozy Commons MCP: factory admin claim grants changed';
  end if;
  return true;
end;
$$;
