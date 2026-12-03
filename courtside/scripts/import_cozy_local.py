"""One-time, local-only import. Source cookies and tokens are never printed."""
import argparse
import hashlib
import json
import subprocess
from pathlib import Path

from cryptography.fernet import Fernet
from courtside.roster_policy import POLICY
from courtside.storage import SQLiteStore


def command(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--container", default="supabase_db_cozy-commons-dice")
    args = parser.parse_args()
    context = json.loads(command("docker", "context", "inspect"))[0]
    if not context["Endpoints"]["docker"]["Host"].startswith("unix://"):
        raise RuntimeError("Import requires a local Docker socket")
    state = args.source / ".dice-dev"
    token_hash = hashlib.sha256((state / "espn-api-token").read_text().strip().encode()).hexdigest()

    def query(sql):
        return command("docker", "exec", args.container, "psql", "-U", "postgres", "-d", "postgres",
                       "-At", "-c", sql)

    raw = query("SELECT row_to_json(a)::text FROM public.espn_accounts a WHERE token_hash='" + token_hash + "'")
    rows = [json.loads(line) for line in raw.splitlines() if line]
    if len(rows) != 1:
        raise RuntimeError("The local API token must match exactly one account")
    row = rows[0]
    cipher = Fernet((state / "espn-credentials-key").read_bytes().strip())
    account = {key: row[key] for key in ("id", "label", "league_id", "season")}
    account.update({key: cipher.decrypt(row[key + "_enc"].encode()).decode() for key in ("espn_s2", "swid")})
    store = SQLiteStore()
    try:
        store.save_account(account)
        store.set_preference("policy", store.get_preference("policy", POLICY))
        # Only UUIDs from the local database reach this query.
        import uuid
        account_id = str(uuid.UUID(account["id"]))
        history = query("SELECT row_to_json(r)::text FROM public.espn_lineup_runs r WHERE account_id='" + account_id + "' ORDER BY created_at")
        for line in history.splitlines():
            if line:
                store.append_run(json.loads(line))
        for filename in ("espn-league-latest.json", "espn-team-latest.json", "espn-snapshot-latest.json",
                         "espn-standings.json", "espn-transactions-latest.json", "espn-player-trends-latest.json"):
            path = state / filename
            marker = "import:" + str(path.resolve())
            if path.is_file() and not store.get_preference(marker):
                store.save_snapshot(account_id, filename.removesuffix(".json"), json.loads(path.read_text()))
                store.set_preference(marker, True)
        print(json.dumps({"imported": True, **store.status()}))
    finally:
        store.close()


if __name__ == "__main__":
    main()
