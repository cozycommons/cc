package catalog

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
)

var ErrBadSegment = errors.New("catalog segment is malformed")

const schema = `
CREATE TABLE IF NOT EXISTS objects(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  packed INTEGER NOT NULL,
  unpacked INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  host TEXT NOT NULL,
  owner TEXT NOT NULL,
  purpose TEXT NOT NULL,
  citation TEXT,
  review_date TEXT,
  source_path TEXT,
  content_type TEXT NOT NULL,
  tags TEXT NOT NULL,
  meta TEXT NOT NULL,
  dict_id TEXT
);
CREATE INDEX IF NOT EXISTS objects_ns_name ON objects(namespace, name);
CREATE TABLE IF NOT EXISTS members(
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  offset INTEGER NOT NULL,
  packed INTEGER NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  mode TEXT NOT NULL,
  PRIMARY KEY(object_id, path)
);
CREATE TABLE IF NOT EXISTS items(
  object_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  attrs TEXT NOT NULL,
  text TEXT,
  PRIMARY KEY(object_id, kind, key)
);
CREATE INDEX IF NOT EXISTS items_kind ON items(kind);
CREATE VIRTUAL TABLE IF NOT EXISTS objects_fts USING fts5(id UNINDEXED, name, purpose, tags, meta_text);
CREATE TABLE IF NOT EXISTS member_blocks(
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  block INTEGER NOT NULL,
  lens BLOB NOT NULL,
  sealed_sha256 TEXT NOT NULL,
  PRIMARY KEY(object_id, path)
);
CREATE TABLE IF NOT EXISTS segments(name TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

const objectColumns = "id, kind, namespace, name, remote_path, sha256, content_sha256, packed, unpacked, file_count, created_at, host, owner, purpose, citation, review_date, source_path, content_type, tags, meta, dict_id"

type Member struct {
	Path   string `json:"path"`
	Offset uint64 `json:"offset"`
	Packed uint64 `json:"packed"`
	Size   uint64 `json:"size"`
	SHA256 string `json:"sha256"`
	Mode   string `json:"mode"`
}

type BlocksMeta struct {
	Block   int                     `json:"block"`
	Members map[string]BlocksMember `json:"members"`
}

type BlocksMember struct {
	SHA256 string `json:"sha256"`
	Lens   string `json:"lens"`
}

func NewBlocksMeta(block int, layouts []archive.Layout) BlocksMeta {
	out := BlocksMeta{Block: block, Members: make(map[string]BlocksMember, len(layouts))}
	for _, l := range layouts {
		out.Members[l.Path] = BlocksMember{SHA256: l.SealedSHA256, Lens: archive.EncodeLens(l.Lens)}
	}
	return out
}

type Record struct {
	Op            string          `json:"op"`
	ID            string          `json:"id,omitempty"`
	Kind          string          `json:"kind"`
	Namespace     string          `json:"namespace,omitempty"`
	Name          string          `json:"name,omitempty"`
	RemotePath    string          `json:"remote_path,omitempty"`
	SHA256        string          `json:"sha256,omitempty"`
	ContentSHA256 string          `json:"content_sha256,omitempty"`
	Packed        int64           `json:"packed"`
	Unpacked      int64           `json:"unpacked"`
	FileCount     int64           `json:"file_count"`
	CreatedAt     string          `json:"created_at,omitempty"`
	Host          string          `json:"host,omitempty"`
	Owner         string          `json:"owner"`
	Purpose       string          `json:"purpose"`
	Citation      *string         `json:"citation"`
	ReviewDate    *string         `json:"review_date"`
	SourcePath    *string         `json:"source_path"`
	ContentType   string          `json:"content_type,omitempty"`
	Tags          []string        `json:"tags"`
	Meta          json.RawMessage `json:"meta"`
	DictID        *string         `json:"dict_id"`
	Members       []Member        `json:"members"`
	ObjectID      string          `json:"object_id,omitempty"`
	Key           string          `json:"key,omitempty"`
	Attrs         json.RawMessage `json:"attrs,omitempty"`
	Text          *string         `json:"text,omitempty"`
}

type Object struct {
	ID            string          `json:"id"`
	Kind          string          `json:"kind"`
	Namespace     string          `json:"namespace"`
	Name          string          `json:"name"`
	RemotePath    string          `json:"remote_path"`
	SHA256        string          `json:"sha256"`
	ContentSHA256 string          `json:"content_sha256"`
	Packed        int64           `json:"packed"`
	Unpacked      int64           `json:"unpacked"`
	FileCount     int64           `json:"file_count"`
	CreatedAt     string          `json:"created_at"`
	Host          string          `json:"host"`
	Owner         string          `json:"owner"`
	Purpose       string          `json:"purpose"`
	Citation      *string         `json:"citation"`
	ReviewDate    *string         `json:"review_date"`
	SourcePath    *string         `json:"source_path"`
	ContentType   string          `json:"content_type"`
	Tags          []string        `json:"tags"`
	Meta          json.RawMessage `json:"meta"`
	DictID        *string         `json:"dict_id"`
}

type Catalog struct {
	db *sql.DB
}

func Open(path string) (*Catalog, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+"?_pragma=busy_timeout(15000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	return &Catalog{db: db}, nil
}

func (c *Catalog) Close() error { return c.db.Close() }

func (c *Catalog) AppliedSegments() (map[string]bool, error) {
	rows, err := c.db.Query("SELECT name FROM segments")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func (c *Catalog) State(key string, into any) (bool, error) {
	var raw string
	err := c.db.QueryRow("SELECT value FROM state WHERE key=?", key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, json.Unmarshal([]byte(raw), into)
}

func (c *Catalog) SetState(key string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = c.db.Exec("INSERT OR REPLACE INTO state VALUES(?, ?)", key, string(raw))
	return err
}

func (c *Catalog) DeleteState(key string) error {
	_, err := c.db.Exec("DELETE FROM state WHERE key=?", key)
	return err
}

func ParseSegment(body []byte) ([]Record, error) {
	var out []Record
	for _, line := range strings.Split(string(body), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var r Record
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrBadSegment, err)
		}
		out = append(out, r)
	}
	return out, nil
}

func EncodeSegment(records []Record) ([]byte, error) {
	var b strings.Builder
	for _, r := range records {
		raw, err := json.Marshal(r)
		if err != nil {
			return nil, err
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	return []byte(b.String()), nil
}

func (c *Catalog) ApplySegment(name string, records []Record) error {
	tx, err := c.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var seen int
	if err := tx.QueryRow("SELECT COUNT(*) FROM segments WHERE name=?", name).Scan(&seen); err != nil {
		return err
	}
	if seen > 0 {
		return nil
	}
	for _, r := range records {
		switch r.Op {
		case "object":
			err = insertObject(tx, r)
		case "item":
			err = upsertItem(tx, r)
		default:
			err = fmt.Errorf("%w: unknown op %q in %s", ErrBadSegment, r.Op, name)
		}
		if err != nil {
			return err
		}
	}
	if _, err := tx.Exec("INSERT OR IGNORE INTO segments VALUES(?)", name); err != nil {
		return err
	}
	return tx.Commit()
}

func jsonOr(raw json.RawMessage, empty string) string {
	if len(raw) == 0 || string(raw) == "null" {
		return empty
	}
	return string(raw)
}

func insertObject(tx *sql.Tx, r Record) error {
	if r.ID == "" || r.Kind == "" || r.RemotePath == "" || r.SHA256 == "" {
		return fmt.Errorf("%w: object record misses id, kind, remote_path or sha256", ErrBadSegment)
	}
	tags := r.Tags
	if tags == nil {
		tags = []string{}
	}
	tagsRaw, err := json.Marshal(tags)
	if err != nil {
		return err
	}
	meta := jsonOr(r.Meta, "{}")
	res, err := tx.Exec("INSERT OR IGNORE INTO objects("+objectColumns+") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
		r.ID, r.Kind, r.Namespace, r.Name, r.RemotePath, r.SHA256, r.ContentSHA256, r.Packed, r.Unpacked, r.FileCount,
		r.CreatedAt, r.Host, r.Owner, r.Purpose, r.Citation, r.ReviewDate, r.SourcePath, r.ContentType, string(tagsRaw), meta, r.DictID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		var existing string
		if err := tx.QueryRow("SELECT sha256 FROM objects WHERE id=?", r.ID).Scan(&existing); err != nil {
			return err
		}
		if existing != r.SHA256 {
			return fmt.Errorf("%w: object %s is already cataloged with sha256 %s, segment says %s", ErrBadSegment, r.ID, existing, r.SHA256)
		}
		return nil
	}
	for _, m := range r.Members {
		if _, err := tx.Exec("INSERT OR IGNORE INTO members VALUES(?,?,?,?,?,?,?)", r.ID, m.Path, m.Offset, m.Packed, m.Size, m.SHA256, m.Mode); err != nil {
			return err
		}
	}
	if err := insertBlocks(tx, r.ID, meta, r.Members); err != nil {
		return err
	}
	var metaValue any
	if err := json.Unmarshal([]byte(meta), &metaValue); err != nil {
		return fmt.Errorf("%w: meta: %v", ErrBadSegment, err)
	}
	_, err = tx.Exec("INSERT INTO objects_fts VALUES(?,?,?,?,?)", r.ID, r.Name, r.Purpose, strings.Join(tags, " "), strings.Join(textLeaves(metaValue, nil), " "))
	return err
}

func textLeaves(v any, out []string) []string {
	switch t := v.(type) {
	case string:
		out = append(out, t)
	case map[string]any:
		for k, x := range t {
			if k != "wrapped_key" && k != "blocks" {
				out = textLeaves(x, out)
			}
		}
	case []any:
		for _, x := range t {
			out = textLeaves(x, out)
		}
	}
	return out
}

func blocksMeta(meta string) (*BlocksMeta, error) {
	var parsed struct {
		Fridge struct {
			Blocks *BlocksMeta `json:"blocks"`
		} `json:"fridge"`
	}
	if err := json.Unmarshal([]byte(meta), &parsed); err != nil {
		return nil, fmt.Errorf("%w: meta: %v", ErrBadSegment, err)
	}
	return parsed.Fridge.Blocks, nil
}

func insertBlocks(tx *sql.Tx, objectID, meta string, members []Member) error {
	sealed, err := blocksMeta(meta)
	if err != nil || sealed == nil {
		return err
	}
	byPath := make(map[string]Member, len(members))
	for _, m := range members {
		byPath[m.Path] = m
	}
	for path, sm := range sealed.Members {
		m, ok := byPath[path]
		if !ok {
			return fmt.Errorf("%w: object %s block layout names unknown member %q", ErrBadSegment, objectID, path)
		}
		lens, err := archive.DecodeLens(sm.Lens)
		if err != nil {
			return fmt.Errorf("%w: object %s member %q: %v", ErrBadSegment, objectID, path, err)
		}
		l := layoutOf(m, sealed.Block, lens, sm.SHA256)
		if err := l.Check(); err != nil {
			return fmt.Errorf("%w: object %s: %v", ErrBadSegment, objectID, err)
		}
		if _, err := tx.Exec("INSERT OR REPLACE INTO member_blocks VALUES(?,?,?,?,?)", objectID, path, sealed.Block, archive.LensBytes(lens), sm.SHA256); err != nil {
			return err
		}
	}
	return nil
}

func layoutOf(m Member, block int, lens []uint32, sealedSHA256 string) archive.Layout {
	return archive.Layout{Path: m.Path, Offset: m.Offset, Packed: m.Packed, Size: m.Size, Mode: m.Mode, Block: block, Lens: lens, SealedSHA256: sealedSHA256}
}

func rebuildBlocks(tx *sql.Tx) error {
	if _, err := tx.Exec("DELETE FROM main.member_blocks"); err != nil {
		return err
	}
	rows, err := tx.Query("SELECT id, meta FROM main.objects WHERE meta LIKE '%\"blocks\"%'")
	if err != nil {
		return err
	}
	type pending struct{ id, meta string }
	var objs []pending
	for rows.Next() {
		var p pending
		if err := rows.Scan(&p.id, &p.meta); err != nil {
			rows.Close()
			return err
		}
		objs = append(objs, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, o := range objs {
		members, err := membersOf(tx, o.id)
		if err != nil {
			return err
		}
		if err := insertBlocks(tx, o.id, o.meta, members); err != nil {
			return err
		}
	}
	return nil
}

func upsertItem(tx *sql.Tx, r Record) error {
	if r.ObjectID == "" || r.Kind == "" {
		return fmt.Errorf("%w: item record misses object_id or kind", ErrBadSegment)
	}
	_, err := tx.Exec("INSERT OR REPLACE INTO items VALUES(?,?,?,?,?)", r.ObjectID, r.Kind, r.Key, jsonOr(r.Attrs, "{}"), r.Text)
	return err
}

func (c *Catalog) ReplaceFromSnapshot(path string) (bool, error) {
	if _, err := c.db.Exec("ATTACH DATABASE ? AS snap", path); err != nil {
		return false, err
	}
	defer c.db.Exec("DETACH DATABASE snap")
	tx, err := c.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var missing int
	if err := tx.QueryRow("SELECT COUNT(*) FROM (SELECT name FROM main.segments EXCEPT SELECT name FROM snap.segments)").Scan(&missing); err != nil {
		return false, err
	}
	var local, snap int
	if err := tx.QueryRow("SELECT COUNT(*) FROM main.segments").Scan(&local); err != nil {
		return false, err
	}
	if err := tx.QueryRow("SELECT COUNT(*) FROM snap.segments").Scan(&snap); err != nil {
		return false, err
	}
	if missing > 0 || snap <= local {
		return false, nil
	}
	for _, table := range []string{"objects", "members", "items", "objects_fts", "segments"} {
		if _, err := tx.Exec("DELETE FROM main." + table); err != nil {
			return false, err
		}
		if _, err := tx.Exec("INSERT INTO main." + table + " SELECT * FROM snap." + table); err != nil {
			return false, err
		}
	}
	if err := rebuildBlocks(tx); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

type scanner interface {
	Scan(dest ...any) error
}

func scanObject(s scanner) (Object, error) {
	var o Object
	var tags, meta string
	err := s.Scan(&o.ID, &o.Kind, &o.Namespace, &o.Name, &o.RemotePath, &o.SHA256, &o.ContentSHA256, &o.Packed, &o.Unpacked,
		&o.FileCount, &o.CreatedAt, &o.Host, &o.Owner, &o.Purpose, &o.Citation, &o.ReviewDate, &o.SourcePath, &o.ContentType,
		&tags, &meta, &o.DictID)
	if err != nil {
		return o, err
	}
	if err := json.Unmarshal([]byte(tags), &o.Tags); err != nil {
		return o, err
	}
	o.Meta = json.RawMessage(meta)
	return o, nil
}

func (c *Catalog) query(where string, args ...any) ([]Object, error) {
	rows, err := c.db.Query("SELECT "+objectColumns+" FROM objects o WHERE "+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Object{}
	for rows.Next() {
		o, err := scanObject(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (c *Catalog) first(where string, args ...any) (*Object, error) {
	found, err := c.query(where+" LIMIT 1", args...)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return &found[0], nil
}

func (c *Catalog) Object(ref string) (*Object, error) {
	o, err := c.first("id=? OR remote_path=? ORDER BY created_at DESC", ref, ref)
	if err != nil || o != nil {
		return o, err
	}
	if i := strings.LastIndex(ref, "/"); i > 0 {
		return c.first("namespace=? AND name=? ORDER BY created_at DESC", ref[:i], ref[i+1:])
	}
	return nil, nil
}

func (c *Catalog) ByName(kind, namespace, name string) ([]Object, error) {
	return c.query("kind=? AND namespace=? AND name=?", kind, namespace, name)
}

func (c *Catalog) ByContent(kind, contentSHA256 string) (*Object, error) {
	return c.first("kind=? AND content_sha256=? ORDER BY created_at", kind, contentSHA256)
}

func (c *Catalog) BySHA256(sha string) (*Object, error) {
	return c.first("kind=? AND (sha256=? OR content_sha256=?) ORDER BY created_at", "payload", sha, sha)
}

func (c *Catalog) Kind(kind string) ([]Object, error) {
	return c.query("kind=? ORDER BY namespace, name", kind)
}

func (c *Catalog) List(namespace string) ([]Object, error) {
	if namespace == "" {
		return c.query("kind != 'dict' ORDER BY namespace, created_at, name")
	}
	return c.query("kind != 'dict' AND (namespace=? OR namespace LIKE ? ESCAPE '\\') ORDER BY namespace, created_at, name",
		namespace, likePrefix(strings.TrimRight(namespace, "/"))+"/%")
}

func likePrefix(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func ftsQuery(text string) string {
	var terms []string
	for _, t := range strings.Fields(text) {
		terms = append(terms, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
	}
	return strings.Join(terms, " ")
}

func (c *Catalog) Find(text string, limit int) ([]Object, error) {
	q := ftsQuery(text)
	if q == "" {
		return []Object{}, nil
	}
	return c.query("kind IN ('payload', 'table_part') AND id IN (SELECT id FROM objects_fts WHERE objects_fts MATCH ?) ORDER BY created_at, name LIMIT ?", q, limit)
}

type querier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

func (c *Catalog) Members(objectID string) ([]Member, error) {
	return membersOf(c.db, objectID)
}

func (c *Catalog) Layouts(objectID string) (map[string]archive.Layout, error) {
	rows, err := c.db.Query(`SELECT m.path, m.offset, m.packed, m.size, m.sha256, m.mode, b.block, b.lens, b.sealed_sha256
FROM members m JOIN member_blocks b ON b.object_id = m.object_id AND b.path = m.path WHERE m.object_id=?`, objectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]archive.Layout{}
	for rows.Next() {
		var m Member
		var block int
		var raw []byte
		var sealed string
		if err := rows.Scan(&m.Path, &m.Offset, &m.Packed, &m.Size, &m.SHA256, &m.Mode, &block, &raw, &sealed); err != nil {
			return nil, err
		}
		lens, err := archive.LensFromBytes(raw)
		if err != nil {
			return nil, err
		}
		out[m.Path] = layoutOf(m, block, lens, sealed)
	}
	return out, rows.Err()
}

func membersOf(q querier, objectID string) ([]Member, error) {
	rows, err := q.Query("SELECT path, offset, packed, size, sha256, mode FROM members WHERE object_id=? ORDER BY offset", objectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Member{}
	for rows.Next() {
		var m Member
		if err := rows.Scan(&m.Path, &m.Offset, &m.Packed, &m.Size, &m.SHA256, &m.Mode); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

type Group struct {
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Objects   int64  `json:"n"`
	Packed    int64  `json:"packed"`
	Unpacked  int64  `json:"unpacked"`
	Files     int64  `json:"files"`
}

type Stats struct {
	Namespaces      []Group          `json:"namespaces"`
	Items           map[string]int64 `json:"items"`
	SegmentsApplied int              `json:"segments_applied"`
}

func (c *Catalog) Stats() (*Stats, error) {
	rows, err := c.db.Query("SELECT kind, namespace, COUNT(*), COALESCE(SUM(packed),0), COALESCE(SUM(unpacked),0), COALESCE(SUM(file_count),0) FROM objects GROUP BY kind, namespace ORDER BY kind, namespace")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	s := &Stats{Namespaces: []Group{}, Items: map[string]int64{}}
	for rows.Next() {
		var g Group
		if err := rows.Scan(&g.Kind, &g.Namespace, &g.Objects, &g.Packed, &g.Unpacked, &g.Files); err != nil {
			return nil, err
		}
		s.Namespaces = append(s.Namespaces, g)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	items, err := c.db.Query("SELECT kind, COUNT(*) FROM items GROUP BY kind")
	if err != nil {
		return nil, err
	}
	defer items.Close()
	for items.Next() {
		var k string
		var n int64
		if err := items.Scan(&k, &n); err != nil {
			return nil, err
		}
		s.Items[k] = n
	}
	applied, err := c.AppliedSegments()
	if err != nil {
		return nil, err
	}
	s.SegmentsApplied = len(applied)
	return s, items.Err()
}
