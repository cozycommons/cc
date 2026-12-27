#!/usr/bin/env python3
"""Check migration files, or print a family's newest or next free migration number.

  scripts/migrations.py check [--base REF]   verify every family; REF also catches shipped edits and stale numbers
  scripts/migrations.py latest FAMILY        the schema contract version, derived from the filenames
  scripts/migrations.py next FAMILY          the next free number, counting origin/main when it is fetched
"""
import argparse
from pathlib import Path
import re
import subprocess
import sys

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "projects/commons/backend"))
import migration_runner as runner  # noqa: E402

# Dice tables that shipped before the contract had to name every table.
UNATTESTED = {"dice_game_comments", "dice_live_command_metrics"}
SELF_ATTESTING = ("cc_mcp", "fridge")
NUMBERED = re.compile(r"([0-9]{4})_[^/]+\.sql")
CREATE_TABLE = re.compile(r"create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(\w+)", re.I)
SCHEMA = re.compile(
    r"drop\s+table\s+(?:if\s+exists\s+)?(?:public\.)?(?P<dropped>\w+)"
    r"|create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(?P<created>\w+)"
    r"|alter\s+function\s+public\.(?P<old>\w*readiness)\s*\(\)\s+rename\s+to\s+(?P<new>\w+)"
    r"|create\s+(?:or\s+replace\s+)?function\s+public\.(?P<name>\w*readiness)\s*\(\).*?\bas\s+(?P<quote>\$\w*\$)(?P<body>.*?)(?P=quote)",
    re.I | re.S,
)


def sql(path):
    return re.sub(r"--.*", "", path.read_text())


def git(*args):
    return subprocess.run(["git", "-C", str(runner.ROOT), *args], capture_output=True, text=True, check=True).stdout


def shipped_files(ref, directory):
    """Numbered migrations directly inside a family directory at a Git ref."""
    names = git("ls-tree", "--name-only", f"{ref}:./{directory}").splitlines()
    return [name for name in names if NUMBERED.fullmatch(name)]


def owned(name, owners):
    return any(re.fullmatch(rf"[0-9]{{4}}_{owner}_.+\.sql", name) for owner in owners)


def check_files():
    """Every SQL file belongs to a family, and no two in a directory share a number."""
    errors = []
    directories = {}
    for family, (directory, owners, _) in runner.FAMILIES.items():
        directories.setdefault(directory, []).append((family, owners))
        if not (runner.ROOT / directory / f"{family}_schema_contract.sql").is_file():
            errors.append(f"{directory}/{family}_schema_contract.sql is missing")
        if not runner.migration_files(family):
            errors.append(f"{family} has no migrations")
    found = {p.parent.relative_to(runner.ROOT).as_posix() for p in runner.ROOT.glob("**/migrations/*.sql")
             if ".venv" not in p.parts}
    for directory in sorted(found | set(directories)):
        families = directories.get(directory, [])
        contracts = {f"{family}_schema_contract.sql" for family, _ in families}
        seen = {}
        for path in sorted((runner.ROOT / directory).glob("*.sql")):
            if path.name in contracts:
                continue
            if not any(owned(path.name, owners) for _, owners in families):
                errors.append(f"{directory}/{path.name} has no declared owner; name it NNNN_<owner>_<description>.sql")
            elif path.name[:4] in seen:
                errors.append(f"{directory} uses {path.name[:4]} twice: {seen[path.name[:4]]} and {path.name}")
            else:
                seen[path.name[:4]] = path.name
    return errors


def check_contract(family):
    """The contract SQL, or a readiness function it reaches, names every table the family creates."""
    directory = runner.ROOT / runner.FAMILIES[family][0]
    contract = directory / f"{family}_schema_contract.sql"
    files = runner.migration_files(family)
    if not files or not contract.is_file():
        return []
    tables, functions = {}, {}
    for path in files:
        for match in SCHEMA.finditer(sql(path)):
            if match["created"]:
                tables[match["created"]] = path.name
            elif match["dropped"]:
                tables.pop(match["dropped"], None)
            elif match["old"]:
                functions[match["new"]] = functions.pop(match["old"], "")
            else:
                functions[match["name"]] = match["body"]
    words = set(re.findall(r"\w+", sql(contract)))
    while reached := words & functions.keys():
        for name in reached:
            words.update(re.findall(r"\w+", functions.pop(name)))
    errors = [f"{tables[table]} creates {table}, but {contract.name} does not attest it. "
              "Name it there or in a readiness function the contract calls"
              for table in sorted(tables.keys() - words - UNATTESTED)]
    latest = files[-1]
    version = int(latest.name[:4])
    if family in SELF_ATTESTING and not re.search(rf"\b{family}_schema_migrations\s+where\s+version\s*=\s*{version}\b", sql(latest), re.I):
        errors.append(f"{latest.name} must attest its own receipt, version {version}, in {family}_release_readiness()")
    return errors


def check_table_access():
    """Connector and Fridge tables keep RLS on; connector migrations also revoke the browser roles."""
    errors = []
    for path in runner.migration_files("cc_mcp"):
        text = sql(path).lower()
        for table in CREATE_TABLE.findall(text):
            if (f"alter table public.{table} enable row level security;" not in text
                    or f"revoke all on public.{table} from public, anon, authenticated;" not in text):
                errors.append(f"{path.name}: public.{table} must enable RLS and revoke browser roles")
    fridge = "".join(sql(path) for path in runner.migration_files("fridge")).lower()
    errors += [f"Fridge table {table} has no row level security" for table in sorted(set(CREATE_TABLE.findall(fridge)))
               if f"alter table public.{table} enable row level security" not in fridge]
    return errors


def check_history(ref):
    """Shipped files are unchanged, and each new number comes after its family's newest shipped one."""
    errors = []
    fork = git("merge-base", ref, "HEAD").strip()
    changed = git("diff", "--name-only", "--no-renames", "--diff-filter=MDT", "--relative", fork, "--", ".").splitlines()
    errors += [f"{path} has shipped; restore it and add a new migration instead" for path in changed
               if re.search(r"(^|/)migrations/(prerequisites/)?[0-9]{4}_[^/]+\.sql$", path)]
    for family, (directory, owners, _) in runner.FAMILIES.items():
        if not git("ls-tree", ref, f"./{directory}"):
            continue
        shipped = [name for name in shipped_files(ref, directory) if owned(name, owners)]
        newest = max((int(name[:4]) for name in shipped), default=0)
        errors += [f"{path.name} would leave a gap: {family} already shipped {newest:04}. Renumber it to {next_version(family, ref):04} or later"
                   for path in runner.migration_files(family)
                   if path.name not in shipped and int(path.name[:4]) <= newest]
    return errors


def next_version(family, ref=None):
    """Families that share a directory share its numbers."""
    directory = runner.FAMILIES[family][0]
    names = [p.name for p in (runner.ROOT / directory).glob("*.sql") if NUMBERED.fullmatch(p.name)]
    if ref:
        names += shipped_files(ref, directory)
    return max((int(name[:4]) for name in names), default=0) + 1


def check(ref=None):
    errors = check_files()
    for family in runner.FAMILIES:
        errors += check_contract(family)
    errors += check_table_access()
    if ref:
        errors += check_history(ref)
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check").add_argument("--base", default="", help="Git ref the change will merge into")
    for name in ("latest", "next"):
        commands.add_parser(name).add_argument("family", choices=runner.FAMILIES)
    args = parser.parse_args()
    if args.command == "check":
        try:
            errors = check(args.base)
        except subprocess.CalledProcessError as error:
            parser.error(f"Cannot compare with {args.base}: {error.stderr.strip()}")
        for error in errors:
            print(error, file=sys.stderr)
        if errors:
            raise SystemExit(1)
        print("Migrations are aligned: " + ", ".join(f"{f} {runner.latest_version(f)}" for f in runner.FAMILIES))
    elif args.command == "latest":
        print(runner.latest_version(args.family))
    else:
        try:
            git("rev-parse", "--verify", "--quiet", "origin/main^{commit}")
            ref = "origin/main"
        except subprocess.CalledProcessError:
            ref = None
        print(f"{next_version(args.family, ref):04}")
        directory = runner.FAMILIES[args.family][0]
        print(f"Review {directory}/{args.family}_schema_contract.sql for the schema this migration adds.", file=sys.stderr)


if __name__ == "__main__":
    main()
