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
