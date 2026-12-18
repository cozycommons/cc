#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
migration_dir="$repo_dir/projects/commons/backend/fridge/migrations"
contract="$(tr -d '[:space:]' < "$migration_dir/FRIDGE_SCHEMA_CONTRACT_VERSION")"

[[ "$contract" =~ ^[0-9]+$ ]] || {
  echo "Invalid Fridge schema contract version: $contract" >&2
  exit 1
}

latest="$(find "$migration_dir" -maxdepth 1 -type f \
  -name '[0-9][0-9][0-9][0-9]_fridge_*.sql' -exec basename {} \; \
  | sed -E 's/^([0-9]{4}).*/\1/' | sort -n | tail -1)"
[[ "$latest" =~ ^[0-9]{4}$ ]] || {
  echo 'No Fridge migrations found.' >&2
  exit 1
}

duplicates="$(find "$migration_dir" -maxdepth 1 -type f \
  -name '[0-9][0-9][0-9][0-9]_fridge_*.sql' -exec basename {} \; \
  | cut -c1-4 | sort | uniq -d)"
[[ -z "$duplicates" ]] || {
  echo "Duplicate Fridge migration versions: $duplicates" >&2
  exit 1
}

latest_number="$((10#$latest))"
contract_number="$((10#$contract))"
if (( contract_number != latest_number )); then
  echo "Fridge schema contract $contract must match latest migration $latest." >&2
  exit 1
fi
[[ -f "$migration_dir/fridge_schema_contract.sql" ]] || {
  echo 'Fridge schema contract SQL is missing.' >&2
  exit 1
}
grep -q 'fridge' "$repo_dir/projects/commons/backend/migration_runner.py" || {
  echo 'Migration runner does not declare the Fridge family.' >&2
  exit 1
}

latest_file="$(find "$migration_dir" -maxdepth 1 -type f -name "${latest}_fridge_*.sql")"
grep -q "fridge_schema_migrations WHERE version = $contract_number" "$latest_file" || {
  echo 'Latest Fridge migration does not attest its own receipt.' >&2
  exit 1
}
for table in fridge_drive_accounts fridge_nodes fridge_enrollments fridge_handoffs fridge_objects fridge_object_replicas fridge_tasks \
  fridge_owner_settings fridge_library fridge_library_members fridge_cache_items fridge_usage_daily fridge_library_grants; do
  grep -q "ALTER TABLE public.$table ENABLE ROW LEVEL SECURITY" "$migration_dir"/[0-9][0-9][0-9][0-9]_fridge_*.sql || {
    echo "Fridge table $table has no row level security." >&2
    exit 1
  }
done

echo "Fridge migration contract is aligned at $contract."
