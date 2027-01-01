import json
import shutil
import sys
import tempfile
from pathlib import Path

from coldstore.archive import Codec
from coldstore.store import Config, Policy, Store
from coldstore.tables import put_table_part

out = Path(sys.argv[1]).resolve()
identity = Path(sys.argv[2]).resolve()
if out.exists():
    shutil.rmtree(out)
out.mkdir(parents=True)
policy = Policy(owner="fixture", purpose="fridge compatibility fixture", review_date="2027-06-16")

with tempfile.TemporaryDirectory(dir=sys.argv[3] if len(sys.argv) > 3 else None) as work:
    work = Path(work)
    plain_src = work / "plain-run"
    (plain_src / "logs").mkdir(parents=True)
    (plain_src / "logs" / "a.txt").write_bytes(("plain era log\n" * 50).encode())
    (plain_src / "score.json").write_bytes(json.dumps({"score": 7}).encode())
    rows = work / "steps.jsonl"
    rows.write_bytes(("".join(json.dumps({"step": i, "reward": i / 4, "agent": f"a{i % 3}"}) + "\n" for i in range(40))).encode())

    plain = Store(Config(remote=str(out), home=work / "plain-home", host="coldplain", identity=work / "absent.txt"))
    plain.put(plain_src, "games/old", policy, name="plain-run", meta={"map": "dust"}, tags=["plain"])
    put_table_part(plain, rows, "rl/steps", "2026-11", policy, name="part-a")
    plain.close()

    sealed = Store(Config(remote=str(out), home=work / "sealed-home", host="coldsealed", identity=identity))
    samples = work / "samples"
    samples.mkdir()
    for i in range(300):
        (samples / f"s{i}.json").write_bytes(json.dumps({"round": i, "kills": i % 5, "weapon": ["ak", "awp", "m4"][i % 3], "pad": "x" * (i % 40)}).encode())
    sealed.dict_train("games/new", [samples], policy, sample=300, size=4096, dict_max_size=Codec().dict_max_size)
    sealed_src = work / "sealed-run"
    (sealed_src / "rounds").mkdir(parents=True)
    for i in range(3):
        (sealed_src / "rounds" / f"r{i}.json").write_bytes(json.dumps({"round": i, "kills": i, "weapon": "awp"}).encode())
    (sealed_src / "big.bin").write_bytes(bytes(range(256)) * 512)
    sealed.put(sealed_src, "games/new", policy, name="sealed-run", meta={"map": "inferno"}, tags=["sealed"])
    sealed.compact()
    late_src = work / "late.txt"
    late_src.write_bytes(("written after the snapshot\n").encode())
    sealed.put(late_src, "games/new", policy, name="late", tags=["late"])
    sealed.close()
print(json.dumps(sorted(str(p.relative_to(out)).replace("\\", "/") for p in out.rglob("*") if p.is_file()), indent=1))
