package tables

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/parquet-go/parquet-go"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

const (
	PartKind      = "table_part"
	ParquetType   = "application/vnd.apache.parquet"
	SealedTables  = "_sealed/tables"
	DuckDBEnv     = "FRIDGE_DUCKDB"
	DefaultLimit  = 1000
	copyBufferLen = 8 << 20
)

var (
	ErrDuckDBMissing = errors.New("duckdb is not on PATH; install the duckdb CLI or set FRIDGE_DUCKDB")
	ErrNotReadOnly   = errors.New("only read-only SELECT, WITH, EXPLAIN, DESCRIBE, SHOW or SUMMARIZE queries are allowed")
	ErrNoTables      = errors.New("no table parts in the catalog")
	ErrQuery         = errors.New("duckdb rejected the query")

	readOnlyStart = regexp.MustCompile(`(?i)^\s*(SELECT|WITH|EXPLAIN|DESCRIBE|SHOW|SUMMARIZE|PRAGMA\s+table_info)\b`)
	forbidden     = regexp.MustCompile(`(?i)\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|COPY|ATTACH|DETACH|EXPORT|IMPORT|INSTALL|LOAD|CALL|SET)\b`)
	hexSHA        = regexp.MustCompile(`^[0-9a-f]{64}$`)
	aliasChars    = regexp.MustCompile(`[^A-Za-z0-9_]`)
)

type PutOptions struct {
	Table     string
	Partition string
	Name      string
	Purpose   string
}

type PutResult struct {
	freezer.Summary
	Table     string `json:"table"`
	Partition string `json:"partition"`
	Rows      int64  `json:"rows"`
	RowGroups int    `json:"row_groups"`
	Columns   int    `json:"columns"`
}

func partName(src, name string) string {
	if name != "" {
		return strings.TrimSuffix(name, ".parquet")
	}
	base := filepath.Base(src)
	if st, err := os.Stat(src); err == nil && !st.IsDir() {
		base = strings.TrimSuffix(base, filepath.Ext(base))
		if inputKind(filepath.Base(src)) != "" && strings.HasSuffix(strings.ToLower(src), ".gz") {
			base = strings.TrimSuffix(base, filepath.Ext(base))
		}
	}
	return base
}

func SealedPartPath(sha string) string {
	return path.Join(SealedTables, sha[:2], sha+".parquet")
}

func sha256File(p string) (string, error) {
	in, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer in.Close()
	h := sha256.New()
	if _, err := io.Copy(h, in); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func parquetShape(p string) (int64, int, error) {
	in, err := os.Open(p)
	if err != nil {
		return 0, 0, err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return 0, 0, err
	}
	pf, err := parquet.OpenFile(in, st.Size())
	if err != nil {
		return 0, 0, err
	}
	return pf.NumRows(), len(pf.RowGroups()), nil
}

func Put(ctx context.Context, f *freezer.Freezer, src string, opts PutOptions) (*PutResult, error) {
	part := partName(src, opts.Name)
	if !freezer.Namespace.MatchString(opts.Table) || !freezer.Name.MatchString(opts.Partition) || !freezer.Name.MatchString(part) {
		return nil, freezer.ErrBadName
	}
	if f.Keys == nil {
		return nil, keys.ErrNoIdentity
	}
	abs, err := filepath.Abs(src)
	if err != nil {
		return nil, err
	}
	if _, err := f.Sync(ctx); err != nil {
		return nil, err
	}
	dir, done, err := f.TempDir()
	if err != nil {
		return nil, err
	}
	defer done()
	plain := filepath.Join(dir, "part.parquet")
	out, err := os.OpenFile(plain, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	stats, err := WriteParquet(abs, out)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, err
	}
	if stats.Rows, stats.RowGroups, err = parquetShape(plain); err != nil {
		return nil, err
	}
	content, err := sha256File(plain)
	if err != nil {
		return nil, err
	}
	catalogName := opts.Partition + "__" + part
	prior, err := f.Catalog.ByName(PartKind, opts.Table, catalogName)
	if err != nil {
		return nil, err
	}
	for _, p := range prior {
		if p.ContentSHA256 == content {
			return &PutResult{Summary: freezer.Summarize("exists", p), Table: opts.Table, Partition: opts.Partition}, nil
		}
		return nil, freezer.ErrConflict
	}

	sealed := filepath.Join(dir, "part.parquet.age")
	if err := sealFile(f.Keys, plain, sealed); err != nil {
		return nil, err
	}
	sha, err := sha256File(sealed)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(sealed)
	if err != nil {
		return nil, err
	}
	rel := SealedPartPath(sha)
	if err := f.UploadFile(ctx, rel, sealed, sha); err != nil {
		return nil, err
	}
	meta, err := json.Marshal(map[string]any{
		"table": opts.Table, "partition": opts.Partition, "part_name": part, "rows": stats.Rows,
		"row_groups": stats.RowGroups, "columns": stats.Columns, "compression": "zstd", "input_kind": stats.InputKind,
		"fridge": map[string]any{"sealed": "age"},
	})
	if err != nil {
		return nil, err
	}
	record := catalog.Record{
		Op: "object", ID: sha[:16], Kind: PartKind, Namespace: opts.Table, Name: catalogName, RemotePath: rel,
		SHA256: sha, ContentSHA256: content, Packed: st.Size(), Unpacked: stats.Unpacked, FileCount: int64(stats.FileCount),
		CreatedAt: freezer.ISOTime(f.Now()), Host: f.Host, Owner: "fridge@" + f.Host, Purpose: opts.Purpose, SourcePath: &abs,
		ContentType: ParquetType, Tags: []string{"parquet", "partition:" + opts.Partition}, Meta: meta, Members: []catalog.Member{},
	}
	segment, err := f.WriteSegment(ctx, []catalog.Record{record})
	if err != nil {
		return nil, err
	}
	o, err := f.Catalog.Object(record.ID)
	if err != nil {
		return nil, err
	}
	res := &PutResult{Summary: freezer.Summarize("stored", *o), Table: opts.Table, Partition: opts.Partition,
		Rows: stats.Rows, RowGroups: stats.RowGroups, Columns: len(stats.Columns)}
	res.Segment = segment
	return res, nil
}

func sealFile(k *keys.Keyring, src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	w, err := k.SealTo(out)
	if err == nil {
		_, err = io.CopyBuffer(w, in, make([]byte, copyBufferLen))
		if cerr := w.Close(); err == nil {
			err = cerr
		}
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return err
}

func Alias(table string) string {
	return aliasChars.ReplaceAllString(table, "_")
}

func cachePath(f *freezer.Freezer, o catalog.Object) (string, error) {
	if !hexSHA.MatchString(o.ContentSHA256) {
		return "", freezer.ErrMismatch
	}
	return filepath.Join(f.Home, "tables", o.ContentSHA256+".parquet"), nil
}

func Thaw(ctx context.Context, f *freezer.Freezer, o catalog.Object) (string, bool, error) {
	dst, err := cachePath(f, o)
	if err != nil {
		return "", false, err
	}
	if got, err := sha256File(dst); err == nil && got == o.ContentSHA256 {
		return dst, false, nil
	}
	dir, done, err := f.TempDir()
	if err != nil {
		return "", false, err
	}
	defer done()
	stored := filepath.Join(dir, "stored")
	if err := f.Download(ctx, o.RemotePath, stored, o.Packed, o.SHA256); err != nil {
		return "", false, err
	}
	in, err := os.Open(stored)
	if err != nil {
		return "", false, err
	}
	defer in.Close()
	plain, err := keys.OpenReaderMaybe(in, f.Keys)
	if err != nil {
		return "", false, err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return "", false, err
	}
	partial := dst + ".part"
	out, err := os.OpenFile(partial, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "", false, err
	}
	h := sha256.New()
	_, err = io.CopyBuffer(io.MultiWriter(out, h), plain, make([]byte, copyBufferLen))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && hex.EncodeToString(h.Sum(nil)) != o.ContentSHA256 {
		err = fmt.Errorf("%w: %s", freezer.ErrMismatch, o.RemotePath)
	}
	if err == nil {
		err = os.Rename(partial, dst)
	}
	if err != nil {
		os.Remove(partial)
		return "", false, err
	}
	return dst, true, nil
}

func CheckReadOnly(sql string) error {
	if !readOnlyStart.MatchString(sql) || forbidden.MatchString(sql) {
		return ErrNotReadOnly
	}
	return nil
}

func sqlString(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func sqlIdent(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

func duckdbPath() (string, error) {
	if p := os.Getenv(DuckDBEnv); p != "" {
		if _, err := os.Stat(p); err != nil {
			return "", ErrDuckDBMissing
		}
		return p, nil
	}
	p, err := exec.LookPath("duckdb")
	if err != nil {
		return "", ErrDuckDBMissing
	}
	return p, nil
}

type QueryResult struct {
	Tables     []string         `json:"tables"`
	Columns    []string         `json:"columns"`
	RowCount   int              `json:"row_count"`
	Truncated  bool             `json:"truncated"`
	Rows       []map[string]any `json:"rows"`
	Downloaded int              `json:"parts_downloaded"`
	Cached     int              `json:"parts_cached"`
}

func Script(views map[string][]string, sql string) string {
	var b strings.Builder
	names := make([]string, 0, len(views))
	for t := range views {
		names = append(names, t)
	}
	sort.Strings(names)
	for _, t := range names {
		files := make([]string, len(views[t]))
		for i, p := range views[t] {
			files[i] = sqlString(filepath.ToSlash(p))
		}
		expr := "SELECT * FROM read_parquet([" + strings.Join(files, ", ") + "], union_by_name=true)"
		fmt.Fprintf(&b, "CREATE OR REPLACE VIEW %s AS %s;\n", sqlIdent(t), expr)
		if a := Alias(t); a != t {
			fmt.Fprintf(&b, "CREATE OR REPLACE VIEW %s AS %s;\n", sqlIdent(a), expr)
		}
	}
	b.WriteString(strings.TrimRight(strings.TrimSpace(sql), ";"))
	b.WriteString(";\n")
	return b.String()
}

func mentions(sql, table string) bool {
	sql = strings.ToLower(sql)
	return strings.Contains(sql, table) || strings.Contains(sql, strings.ToLower(Alias(table)))
}

func Query(ctx context.Context, f *freezer.Freezer, sql string, only []string, limit int) (*QueryResult, error) {
	if err := CheckReadOnly(sql); err != nil {
		return nil, err
	}
	bin, err := duckdbPath()
	if err != nil {
		return nil, err
	}
	parts, err := f.Catalog.Kind(PartKind)
	if err != nil {
		return nil, err
	}
	wanted := map[string]bool{}
	for _, t := range only {
		wanted[t] = true
	}
	if len(wanted) == 0 {
		for _, o := range parts {
			if mentions(sql, o.Namespace) {
				wanted[o.Namespace] = true
			}
		}
	}
	res := &QueryResult{Tables: []string{}, Rows: []map[string]any{}}
	var reads []freezer.Access
	views := map[string][]string{}
	for _, o := range parts {
		if len(wanted) > 0 && !wanted[o.Namespace] && !wanted[Alias(o.Namespace)] {
			continue
		}
		local, fetched, err := Thaw(ctx, f, o)
		if err != nil {
			return nil, err
		}
		if fetched {
			res.Downloaded++
		} else {
			res.Cached++
		}
		views[o.Namespace] = append(views[o.Namespace], local)
		reads = append(reads, freezer.Access{Via: freezer.ViaQuery, Object: o.ID, Bytes: o.Packed})
	}
	if len(views) == 0 {
		return nil, ErrNoTables
	}
	for t := range views {
		res.Tables = append(res.Tables, t)
	}
	sort.Strings(res.Tables)
	cmd := exec.CommandContext(ctx, bin, "-json", "-bail", ":memory:")
	cmd.Stdin = strings.NewReader(Script(views, sql))
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "AI_AGENT=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%w: %s", ErrQuery, strings.TrimSpace(stderr.String()))
	}
	cols, rows, err := decodeRows(stdout.Bytes())
	if err != nil {
		return nil, err
	}
	if limit > 0 && len(rows) > limit {
		rows, res.Truncated = rows[:limit], true
	}
	res.Columns, res.Rows, res.RowCount = cols, rows, len(rows)
	f.NoteAccess(reads...)
	return res, nil
}

func decodeRows(out []byte) ([]string, []map[string]any, error) {
	cols := []string{}
	rows := []map[string]any{}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return cols, rows, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if t, err := dec.Token(); err != nil || t != json.Delim('[') {
		return nil, nil, fmt.Errorf("%w: unexpected output", ErrQuery)
	}
	for dec.More() {
		if t, err := dec.Token(); err != nil || t != json.Delim('{') {
			return nil, nil, fmt.Errorf("%w: unexpected output", ErrQuery)
		}
		r := map[string]any{}
		for dec.More() {
			k, err := dec.Token()
			if err != nil {
				return nil, nil, err
			}
			var v any
			if err := dec.Decode(&v); err != nil {
				return nil, nil, err
			}
			key := k.(string)
			if len(rows) == 0 {
				cols = append(cols, key)
			}
			r[key] = v
		}
		if _, err := dec.Token(); err != nil {
			return nil, nil, err
		}
		rows = append(rows, r)
	}
	return cols, rows, nil
}
