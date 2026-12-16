package tables

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/parquet-go/parquet-go"

	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

var ctx = context.Background()

func testKeys(t *testing.T) *keys.Keyring {
	t.Helper()
	k, err := keys.Load(filepath.Join("..", "..", "testdata", "cold", "TEST-ONLY-identity.txt"), filepath.Join(t.TempDir(), "none"))
	if err != nil || k == nil {
		t.Fatalf("load test identity: %v", err)
	}
	return k
}

func open(t *testing.T, root string) *freezer.Freezer {
	t.Helper()
	f, err := freezer.Open(remote.Local{Root: root}, testKeys(t), t.TempDir(), "tables-test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readParquet(t *testing.T, path string) (*parquet.File, []map[string]any) {
	t.Helper()
	in, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { in.Close() })
	st, _ := in.Stat()
	pf, err := parquet.OpenFile(in, st.Size())
	if err != nil {
		t.Fatal(err)
	}
	r := parquet.NewReader(in)
	defer r.Close()
	var rows []map[string]any
	for {
		m := map[string]any{}
		if err := r.Read(&m); err != nil {
			break
		}
		rows = append(rows, m)
	}
	return pf, rows
}

func duckdb(t *testing.T) {
	t.Helper()
	if os.Getenv(DuckDBEnv) != "" {
		return
	}
	if _, err := exec.LookPath("duckdb"); err != nil {
		t.Skip("duckdb CLI not installed; set FRIDGE_DUCKDB to run")
	}
}

func TestWriteParquetInfersTypesFromJSONL(t *testing.T) {
	src := filepath.Join(t.TempDir(), "steps.jsonl")
	write(t, src, `{"step": 1, "reward": 1, "agent": "a", "ok": true, "info": {"k": 1}}
{"step": 2, "reward": 2.5, "agent": null, "ok": false, "extra": "x"}
`)
	out := filepath.Join(t.TempDir(), "p.parquet")
	f, _ := os.Create(out)
	stats, err := WriteParquet(src, f)
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	types := map[string]string{}
	for _, c := range stats.Columns {
		types[c.Name] = c.Type
	}
	want := map[string]string{"step": "BIGINT", "reward": "DOUBLE", "agent": "VARCHAR", "ok": "BOOLEAN", "info": "VARCHAR", "extra": "VARCHAR"}
	for k, v := range want {
		if types[k] != v {
			t.Fatalf("column %s = %s, want %s (%v)", k, types[k], v, types)
		}
	}
	pf, rows := readParquet(t, out)
	if pf.NumRows() != 2 || len(rows) != 2 || rows[1]["reward"] != 2.5 || rows[0]["info"] != `{"k":1}` || rows[0]["extra"] != nil {
		t.Fatalf("rows = %v", rows)
	}
	if pf.Metadata().RowGroups[0].Columns[0].MetaData.Codec.String() != "ZSTD" {
		t.Fatalf("codec = %v", pf.Metadata().RowGroups[0].Columns[0].MetaData.Codec)
	}
}

func TestPutSealsPartsAndQueryReadsThem(t *testing.T) {
	root := t.TempDir()
	f := open(t, root)
	src := filepath.Join(t.TempDir(), "in")
	write(t, filepath.Join(src, "a.csv"), "agent,score\na,1\nb,2\n")
	write(t, filepath.Join(src, "b.csv"), "agent,score\na,10\n")
	res, err := Put(ctx, f, src, PutOptions{Table: "rl/scores", Partition: "2026-12", Name: "part-1"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "stored" || res.Rows != 3 || res.RemotePath != SealedPartPath(res.SHA256) || res.Name != "2026-12__part-1" {
		t.Fatalf("put = %+v", res)
	}
	raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(res.RemotePath)))
	if err != nil || !keys.IsSealed(raw) {
		t.Fatal("stored part is not an age envelope")
	}
	again, err := Put(ctx, f, src, PutOptions{Table: "rl/scores", Partition: "2026-12", Name: "part-1"})
	if err != nil || again.Status != "exists" {
		t.Fatalf("re-put = %+v %v", again, err)
	}
	write(t, filepath.Join(src, "b.csv"), "agent,score\na,11\n")
	if _, err := Put(ctx, f, src, PutOptions{Table: "rl/scores", Partition: "2026-12", Name: "part-1"}); !errors.Is(err, freezer.ErrConflict) {
		t.Fatalf("conflict = %v", err)
	}
	for _, bad := range []PutOptions{{Table: "../x", Partition: "p"}, {Table: "t", Partition: "../p"}, {Table: "t", Partition: "p", Name: "a/b"}} {
		if _, err := Put(ctx, f, src, bad); !errors.Is(err, freezer.ErrBadName) {
			t.Fatalf("%+v: %v", bad, err)
		}
	}

	o, _ := f.Catalog.Object(res.ID)
	local, fetched, err := Thaw(ctx, f, *o)
	if err != nil || !fetched || filepath.Dir(local) != filepath.Join(f.Home, "tables") {
		t.Fatalf("thaw = %s %v %v", local, fetched, err)
	}
	if _, rows := readParquet(t, local); len(rows) != 3 {
		t.Fatalf("thawed rows = %v", rows)
	}
	if _, fetched, err := Thaw(ctx, f, *o); err != nil || fetched {
		t.Fatal("second thaw should hit the cache")
	}

	t.Setenv(DuckDBEnv, filepath.Join(t.TempDir(), "no-duckdb"))
	if _, err := Query(ctx, f, "SELECT 1", nil, 10); !errors.Is(err, ErrDuckDBMissing) {
		t.Fatalf("missing duckdb = %v", err)
	}
}

func TestQueryRunsDuckDB(t *testing.T) {
	duckdb(t)
	f := open(t, t.TempDir())
	src := filepath.Join(t.TempDir(), "s.jsonl")
	write(t, src, `{"agent":"a","score":1}
{"agent":"b","score":2}
{"agent":"a","score":10}
`)
	if _, err := Put(ctx, f, src, PutOptions{Table: "rl/scores", Partition: "p1"}); err != nil {
		t.Fatal(err)
	}
	res, err := Query(ctx, f, "SELECT agent, sum(score)::BIGINT AS total FROM rl_scores GROUP BY agent ORDER BY agent", nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(res.Columns, ",") != "agent,total" || !res.Truncated || res.RowCount != 1 || res.Rows[0]["total"] != json.Number("11") {
		t.Fatalf("query = %+v", res)
	}
	if _, err := Query(ctx, f, "SELECT nope FROM rl_scores", nil, 10); !errors.Is(err, ErrQuery) {
		t.Fatalf("bad column = %v", err)
	}
}

func TestQueryReadsColdPlainParquet(t *testing.T) {
	f := open(t, filepath.Join("..", "..", "testdata", "coldfreezer"))
	if _, err := f.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	parts, err := f.Catalog.Kind(PartKind)
	if err != nil || len(parts) != 1 || parts[0].RemotePath != "_tables/rl/steps/2026-11/part-a.parquet" {
		t.Fatalf("parts = %v %v", parts, err)
	}
	local, _, err := Thaw(ctx, f, parts[0])
	if err != nil {
		t.Fatal(err)
	}
	if pf, _ := readParquet(t, local); pf.NumRows() != 40 {
		t.Fatalf("rows = %d", pf.NumRows())
	}
}

func TestReadOnlySQL(t *testing.T) {
	for _, ok := range []string{"SELECT 1", "  with x as (select 1) select * from x", "DESCRIBE t", "SUMMARIZE t"} {
		if CheckReadOnly(ok) != nil {
			t.Fatalf("%q rejected", ok)
		}
	}
	for _, bad := range []string{"DROP TABLE t", "SELECT 1; COPY t TO 'x'", "INSTALL httpfs", "ATTACH 'x.db'", "select 1; set x=1"} {
		if !errors.Is(CheckReadOnly(bad), ErrNotReadOnly) {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestScriptQuotesHostileTableNames(t *testing.T) {
	s := Script(map[string][]string{`a"b`: {`C:\x\it's.parquet`}}, "SELECT 1;")
	if !strings.Contains(s, `"a""b"`) || !strings.Contains(s, `'C:/x/it''s.parquet'`) {
		t.Fatal(s)
	}
}
