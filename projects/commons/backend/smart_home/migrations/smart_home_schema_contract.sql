-- Cozy Home schema contract attestation.
do $$
declare
  object_name text;
  column_spec text;
begin
  foreach object_name in array array['smart_home_profiles', 'smart_home_snapshots', 'smart_home_commands'] loop
    if to_regclass('public.' || object_name) is null then
      raise exception 'Home schema contract: missing table public.%', object_name;
    end if;
    if not exists (
      select 1 from pg_catalog.pg_class
      where oid = to_regclass('public.' || object_name) and relrowsecurity
    ) then
      raise exception 'Home schema contract: RLS disabled on public.%', object_name;
    end if;
    if exists (
      select 1 from pg_catalog.pg_class c, lateral pg_catalog.aclexplode(c.relacl) acl
      where c.oid = to_regclass('public.' || object_name)
        and acl.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)
    ) or pg_catalog.has_any_column_privilege('anon', 'public.' || object_name, 'SELECT,INSERT,UPDATE,REFERENCES')
        or pg_catalog.has_any_column_privilege('authenticated', 'public.' || object_name, 'SELECT,INSERT,UPDATE,REFERENCES')
        or pg_catalog.has_table_privilege('anon', 'public.' || object_name, 'DELETE,TRUNCATE,TRIGGER')
        or pg_catalog.has_table_privilege('authenticated', 'public.' || object_name, 'DELETE,TRUNCATE,TRIGGER') then
      raise exception 'Home schema contract: unsafe browser access to public.%', object_name;
    end if;
    if not pg_catalog.has_table_privilege('service_role', 'public.' || object_name, 'SELECT')
        or not pg_catalog.has_table_privilege('service_role', 'public.' || object_name, 'INSERT')
        or not pg_catalog.has_table_privilege('service_role', 'public.' || object_name, 'UPDATE')
        or not pg_catalog.has_table_privilege('service_role', 'public.' || object_name, 'DELETE') then
      raise exception 'Home schema contract: missing service_role CRUD grants on public.%', object_name;
    end if;
    if pg_catalog.has_table_privilege('service_role', 'public.' || object_name, 'TRUNCATE,TRIGGER') then
      raise exception 'Home schema contract: unexpected service_role TRUNCATE/TRIGGER grants on public.%', object_name;
    end if;
  end loop;

  foreach column_spec in array array[
    'smart_home_profiles.id',
    'smart_home_profiles.owner_user_id',
    'smart_home_profiles.name',
    'smart_home_profiles.layout',
    'smart_home_profiles.device_pins',
    'smart_home_profiles.ingest_token_hash',
    'smart_home_profiles.ingest_token_prefix',
    'smart_home_snapshots.id',
    'smart_home_snapshots.home_id',
    'smart_home_snapshots.source_mode',
    'smart_home_snapshots.captured_at',
    'smart_home_snapshots.summary',
    'smart_home_snapshots.devices',
    'smart_home_snapshots.history',
    'smart_home_snapshots.events',
    'smart_home_snapshots.received_at',
    'smart_home_commands.id',
    'smart_home_commands.home_id',
    'smart_home_commands.idempotency_key',
    'smart_home_commands.source_mode',
    'smart_home_commands.entity_ids',
    'smart_home_commands.desired',
    'smart_home_commands.brightness_pct',
    'smart_home_commands.client_id',
    'smart_home_commands.state',
    'smart_home_commands.outcomes',
    'smart_home_commands.created_at',
    'smart_home_commands.expires_at',
    'smart_home_commands.claimed_at',
    'smart_home_commands.finished_at'
  ] loop
    perform from information_schema.columns
      where table_schema = 'public'
        and table_name = split_part(column_spec, '.', 1)
        and column_name = split_part(column_spec, '.', 2);
    if not found then
      raise exception 'Home schema contract: missing column %', column_spec;
    end if;
  end loop;

  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.smart_home_commands'::regclass
      and contype = 'u'
      and pg_catalog.pg_get_constraintdef(oid) = 'UNIQUE (home_id, idempotency_key)'
  ) then
    raise exception 'Home schema contract: missing unique (home_id, idempotency_key) on public.smart_home_commands';
  end if;
end
$$;
