# fridge

The Cozy Fridge CLI. Spec: [PRODUCT](../../docs/cozy-fridge/PRODUCT.md), [TECH](../../docs/cozy-fridge/TECH.md).

```sh
cd projects/fridge
go test ./...
go build -o fridge ./cmd/fridge
./fridge key init
./fridge pack ./photos photos.cold
./fridge unpack photos.cold ./restored

export FRIDGE_FREEZER=/path/to/freezer
./fridge sync
./fridge freeze ./photos --ns photos/2026 --name trip --class irreplaceable
./fridge ls photos
./fridge find trip
./fridge thaw photos/2026/trip ./restored --member img/001.jpg
./fridge table put steps.jsonl --table rl/steps --partition 2026-12
./fridge query "SELECT count(*) FROM rl_steps"
```

`FRIDGE_FREEZER` is a local freezer directory until the Drive remote lands.
`fridge query` runs the `duckdb` CLI from `PATH` or `FRIDGE_DUCKDB`.

Every command prints one JSON document and never prompts. Exit codes: 0 ok,
1 failed, 2 not found, 3 integrity or format, 4 identity, 5 would overwrite or
conflict, 6 unavailable (`duckdb_missing`, `upload_limit`), 64 usage or bad name.

`testdata/cold` holds archives written by the Python `cold` tool, and the
identity that opens them. `testdata/coldfreezer` is a whole freezer written by
`cold` (plain-era and sealed payloads, a dictionary, a snapshot, a Parquet
part); regenerate it with `uv run --project <playground>/coldstore python
testdata/make-coldfreezer.py testdata/coldfreezer
testdata/cold/TEST-ONLY-identity.txt`. That identity is for tests only and
protects nothing.
