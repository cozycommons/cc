# fridge

The Cozy Fridge CLI. Spec: [PRODUCT](../../docs/cozy-fridge/PRODUCT.md), [TECH](../../docs/cozy-fridge/TECH.md).

```sh
cd projects/fridge
go test ./...
go build -o fridge ./cmd/fridge
./fridge key init
./fridge pack ./photos photos.cold
./fridge unpack photos.cold ./restored
```

Every command prints one JSON document and never prompts. Exit codes: 0 ok,
2 not found, 3 integrity or format, 4 identity, 5 would overwrite, 64 usage.

`testdata/cold` holds archives written by the Python `cold` tool, and the
identity that opens them. That identity is for tests only and protects nothing.

Sealed `pack` and `unpack` process 8 MiB blocks across `GOMAXPROCS` workers
(overridable via `archive.Options.Workers`) with at most `2 * workers` blocks in
flight; plain `pack` uses concurrent single-frame zstd blocks. Run
`go test -run '^$' -bench . -benchtime=3x ./internal/archive` for the 256 MiB
mixed-corpus benchmarks.
