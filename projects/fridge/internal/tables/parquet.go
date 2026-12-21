package tables

import (
	"bufio"
	"compress/gzip"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/parquet-go/parquet-go"
)

var (
	ErrUnsupportedInput = errors.New("table input must be JSONL or CSV files of one format")
	ErrBadRow           = errors.New("table input has a malformed row")
)

const rowGroupRows = 250_000

type kind int

const (
	kindNone kind = iota
	kindBool
	kindInt
	kindDouble
	kindString
)

func (k kind) duckType() string {
	switch k {
	case kindBool:
		return "BOOLEAN"
	case kindInt:
		return "BIGINT"
	case kindDouble:
		return "DOUBLE"
	}
	return "VARCHAR"
}

func (k kind) node() parquet.Node {
	switch k {
	case kindBool:
		return parquet.Optional(parquet.Leaf(parquet.BooleanType))
	case kindInt:
		return parquet.Optional(parquet.Int(64))
	case kindDouble:
		return parquet.Optional(parquet.Leaf(parquet.DoubleType))
	}
	return parquet.Optional(parquet.String())
}

func merge(a, b kind) kind {
	switch {
	case a == kindNone:
		return b
	case b == kindNone || a == b:
		return a
	case (a == kindInt && b == kindDouble) || (a == kindDouble && b == kindInt):
		return kindDouble
	}
	return kindString
}

type Column struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type Stats struct {
	InputKind string   `json:"input_kind"`
	FileCount int      `json:"file_count"`
	Unpacked  int64    `json:"unpacked"`
	Rows      int64    `json:"rows"`
	RowGroups int      `json:"row_groups"`
	Columns   []Column `json:"columns"`
}

func inputKind(name string) string {
	low := strings.ToLower(strings.TrimSuffix(strings.ToLower(name), ".gz"))
	switch {
	case strings.HasSuffix(low, ".jsonl"), strings.HasSuffix(low, ".ndjson"):
		return "json"
	case strings.HasSuffix(low, ".csv"):
		return "csv"
	case strings.HasSuffix(low, ".tsv"):
		return "tsv"
	}
	return ""
}

func discover(src string) (string, []string, int64, error) {
	info, err := os.Stat(src)
	if err != nil {
		return "", nil, 0, err
	}
	var files []string
	if info.IsDir() {
		err = filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			if inputKind(d.Name()) != "" {
				files = append(files, p)
			}
			return nil
		})
		if err != nil {
			return "", nil, 0, err
		}
		sort.Strings(files)
	} else {
		files = []string{src}
	}
	if len(files) == 0 {
		return "", nil, 0, ErrUnsupportedInput
	}
	kinds := map[string]bool{}
	var total int64
	for _, f := range files {
		k := inputKind(f)
		if k == "" {
			return "", nil, 0, ErrUnsupportedInput
		}
		kinds[k] = true
		st, err := os.Stat(f)
		if err != nil {
			return "", nil, 0, err
		}
		total += st.Size()
	}
	if len(kinds) != 1 {
		return "", nil, 0, ErrUnsupportedInput
	}
	for k := range kinds {
		return k, files, total, nil
	}
	return "", nil, 0, ErrUnsupportedInput
}

func openInput(path string) (io.Reader, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	if !strings.HasSuffix(strings.ToLower(path), ".gz") {
		return bufio.NewReaderSize(f, 1<<20), func() { f.Close() }, nil
	}
	z, err := gzip.NewReader(f)
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return bufio.NewReaderSize(z, 1<<20), func() { z.Close(); f.Close() }, nil
}

type row map[string]any

func eachRow(inKind string, files []string, fn func(row) error) error {
	for _, path := range files {
		in, done, err := openInput(path)
		if err != nil {
			return err
		}
		if inKind == "json" {
			err = eachJSON(in, fn)
		} else {
			err = eachCSV(in, inKind == "tsv", fn)
		}
		done()
		if err != nil {
			return fmt.Errorf("%s: %w", filepath.Base(path), err)
		}
	}
	return nil
}

func eachJSON(in io.Reader, fn func(row) error) error {
	dec := json.NewDecoder(in)
	dec.UseNumber()
	for {
		var r map[string]any
		err := dec.Decode(&r)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("%w: %v", ErrBadRow, err)
		}
		if r == nil {
			return ErrBadRow
		}
		if err := fn(r); err != nil {
			return err
		}
	}
}

func eachCSV(in io.Reader, tsv bool, fn func(row) error) error {
	rd := csv.NewReader(in)
	if tsv {
		rd.Comma = '\t'
	}
	header, err := rd.Read()
	if errors.Is(err, io.EOF) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("%w: %v", ErrBadRow, err)
	}
	seen := map[string]bool{}
	for _, h := range header {
		if seen[h] {
			return fmt.Errorf("%w: duplicate column %q", ErrBadRow, h)
		}
		seen[h] = true
	}
	for {
		rec, err := rd.Read()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("%w: %v", ErrBadRow, err)
		}
		r := row{}
		for i, h := range header {
			if rec[i] != "" {
				r[h] = csvValue(rec[i])
			}
		}
		if err := fn(r); err != nil {
			return err
		}
	}
}

func csvValue(s string) any {
	if s == "true" || s == "false" {
		return s == "true"
	}
	if _, err := strconv.ParseInt(s, 10, 64); err == nil {
		return json.Number(s)
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil && !strings.ContainsAny(s, "xXpP_") && f == f {
		return json.Number(s)
	}
	return s
}

func kindOf(v any) kind {
	switch t := v.(type) {
	case nil:
		return kindNone
	case bool:
		return kindBool
	case json.Number:
		if _, err := t.Int64(); err == nil {
			return kindInt
		}
		if _, err := t.Float64(); err == nil {
			return kindDouble
		}
	}
	return kindString
}

func value(k kind, v any) (parquet.Value, error) {
	switch k {
	case kindBool:
		return parquet.BooleanValue(v.(bool)), nil
	case kindInt:
		n, err := v.(json.Number).Int64()
		return parquet.Int64Value(n), err
	case kindDouble:
		f, err := v.(json.Number).Float64()
		return parquet.DoubleValue(f), err
	}
	switch t := v.(type) {
	case string:
		return parquet.ByteArrayValue([]byte(t)), nil
	case json.Number:
		return parquet.ByteArrayValue([]byte(t.String())), nil
	}
	raw, err := json.Marshal(v)
	return parquet.ByteArrayValue(raw), err
}

func WriteParquet(src string, out io.Writer) (*Stats, error) {
	inKind, files, unpacked, err := discover(src)
	if err != nil {
		return nil, err
	}
	kinds := map[string]kind{}
	err = eachRow(inKind, files, func(r row) error {
		for name, v := range r {
			kinds[name] = merge(kinds[name], kindOf(v))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(kinds) == 0 {
		return nil, fmt.Errorf("%w: no columns", ErrBadRow)
	}
	group := parquet.Group{}
	for name, k := range kinds {
		group[name] = k.node()
	}
	schema := parquet.NewSchema("fridge", group)
	order := schema.Columns()
	names := make([]string, len(order))
	for i, p := range order {
		names[i] = p[0]
	}
	w := parquet.NewWriter(out, schema, parquet.Compression(&parquet.Zstd), parquet.MaxRowsPerRowGroup(rowGroupRows))
	var rows int64
	batch := make([]parquet.Row, 0, 1024)
	flush := func() error {
		if _, err := w.WriteRows(batch); err != nil {
			return err
		}
		batch = batch[:0]
		return nil
	}
	err = eachRow(inKind, files, func(r row) error {
		pr := make(parquet.Row, len(names))
		for i, name := range names {
			v, ok := r[name]
			if !ok || v == nil {
				pr[i] = parquet.NullValue().Level(0, 0, i)
				continue
			}
			pv, err := value(kinds[name], v)
			if err != nil {
				return fmt.Errorf("%w: %v", ErrBadRow, err)
			}
			pr[i] = pv.Level(0, 1, i)
		}
		batch = append(batch, pr)
		rows++
		if len(batch) == cap(batch) {
			return flush()
		}
		return nil
	})
	if err == nil {
		err = flush()
	}
	if err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	columns := make([]Column, len(names))
	for i, n := range names {
		columns[i] = Column{n, kinds[n].duckType()}
	}
	if inKind == "tsv" {
		inKind = "csv"
	}
	return &Stats{inKind, len(files), unpacked, rows, 0, columns}, nil
}
