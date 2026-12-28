package catalog

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	_ "modernc.org/sqlite"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
)

var ErrBadSegment = errors.New("catalog segment is malformed")

const schemaVersion = 3

const baseSchema = `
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

const perfSchema = `
CREATE INDEX IF NOT EXISTS objects_sha256 ON objects(sha256, created_at);
CREATE INDEX IF NOT EXISTS objects_content_sha256 ON objects(kind, content_sha256, created_at);
CREATE INDEX IF NOT EXISTS objects_remote_path ON objects(remote_path, created_at DESC);
CREATE INDEX IF NOT EXISTS objects_kind_ns_name ON objects(kind, namespace, name);
CREATE INDEX IF NOT EXISTS objects_ns_created_name ON objects(namespace, created_at, name);
CREATE INDEX IF NOT EXISTS objects_find_order ON objects(created_at, name) WHERE kind IN ('payload', 'table_part');
CREATE INDEX IF NOT EXISTS members_path ON members(path);
CREATE INDEX IF NOT EXISTS members_obj_offset ON members(object_id, offset);
CREATE TABLE IF NOT EXISTS namespace_stats(
  kind TEXT NOT NULL,
  namespace TEXT NOT NULL,
  objects INTEGER NOT NULL,
  packed INTEGER NOT NULL,
  unpacked INTEGER NOT NULL,
  files INTEGER NOT NULL,
  PRIMARY KEY(kind, namespace)
);
CREATE VIRTUAL TABLE IF NOT EXISTS members_fts USING fts5(
  path,
  content='members',
  content_rowid='rowid',
  tokenize='trigram',
  detail='none'
);
`

const memberTriggers = `
CREATE TRIGGER IF NOT EXISTS members_ai AFTER INSERT ON members BEGIN
  INSERT INTO members_fts(rowid, path) VALUES (new.rowid, new.path);
END;
CREATE TRIGGER IF NOT EXISTS members_ad AFTER DELETE ON members BEGIN
  INSERT INTO members_fts(members_fts, rowid, path) VALUES ('delete', old.rowid, old.path);
END;
`

const objectColumns = "id, kind, namespace, name, remote_path, sha256, content_sha256, packed, unpacked, file_count, created_at, host, owner, purpose, citation, review_date, source_path, content_type, tags, meta, dict_id"

const (
	objectBatchSize = 16
	ftsBatchSize    = 32
	memberBatchSize = 64
)

type Member struct {
	Path   string `json:"path"`
	Offset uint64 `json:"offset"`
	Packed uint64 `json:"packed"`
	Size   uint64 `json:"size"`
	SHA256 string `json:"sha256"`
	Mode   string `json:"mode"`
}

type MemberMatch struct {
	ObjectID  string `json:"object_id"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Member
}

// Variable is separate from Members because older clients reject a whole segment
// when a layout in Members does not match Block; they ignore this key.
type BlocksMeta struct {
	Block    int                       `json:"block"`
	Members  map[string]BlocksMember   `json:"members"`
	Variable map[string]VariableMember `json:"variable,omitempty"`
}

type BlocksMember struct {
	SHA256 string `json:"sha256"`
	Lens   string `json:"lens"`
}

type VariableMember struct {
	BlocksMember
	Runs []archive.Run `json:"runs"`
}

func NewBlocksMeta(block int, layouts []archive.Layout) BlocksMeta {
	out := BlocksMeta{Block: block, Members: make(map[string]BlocksMember, len(layouts)), Variable: map[string]VariableMember{}}
	for _, l := range layouts {
		m := BlocksMember{SHA256: l.SealedSHA256, Lens: archive.EncodeLens(l.Lens)}
		if l.Runs != nil {
			out.Variable[l.Path] = VariableMember{m, l.Runs}
		} else {
			out.Members[l.Path] = m
		}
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
	ExpiresAt     string          `json:"expires_at,omitempty"`
	DeletedAt     string          `json:"deleted_at,omitempty"`
	EligibleAt    string          `json:"eligible_at,omitempty"`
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
	db   *sql.DB
	path string
}

func openSQLite(path string, bulk bool) (*sql.DB, error) {
	var dsn string
	if bulk {
		dsn = "file:" + filepath.ToSlash(path) + "?_pragma=busy_timeout(15000)&_pragma=journal_mode(OFF)&_pragma=synchronous(OFF)&_pragma=cache_size(-131072)&_pragma=temp_store(MEMORY)&_pragma=locking_mode(EXCLUSIVE)"
	} else {
		dsn = "file:" + filepath.ToSlash(path) + "?_pragma=busy_timeout(15000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=cache_size(-65536)&_pragma=temp_store(MEMORY)&_pragma=wal_autocheckpoint(4000)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

func Open(path string) (*Catalog, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	db, err := openSQLite(path, false)
	if err != nil {
		return nil, err
	}
	if err := ensureSchema(db, false); err != nil {
		db.Close()
		return nil, err
	}
	return &Catalog{db: db, path: path}, nil
}

// Variable layouts stay out of member_blocks: an older client on the same catalog fails verification on them.
const runsSchema = `
CREATE TABLE IF NOT EXISTS main.member_runs(
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  block INTEGER NOT NULL,
  lens BLOB NOT NULL,
  sealed_sha256 TEXT NOT NULL,
  runs TEXT NOT NULL,
  PRIMARY KEY(object_id, path)
);
CREATE INDEX IF NOT EXISTS main.objects_variable ON objects(id) WHERE instr(meta,'"variable"')>0;
`

func ensureSchema(db *sql.DB, checkBlocks bool) error {
	if err := ensureBlocksSchema(db, checkBlocks); err != nil {
		return err
	}
	if _, err := db.Exec(runsSchema); err != nil {
		return err
	}
	return backfillRuns(db)
}

const missingRunsSQL = `SELECT id, meta FROM main.objects INDEXED BY objects_variable
WHERE instr(meta,'"variable"')>0 AND NOT EXISTS(SELECT 1 FROM main.member_runs r WHERE r.object_id=objects.id)`

// An older client sharing the catalog, or a rollback to one, applies segments without storing their variable layouts.
func backfillRuns(db *sql.DB) error {
	objs, err := objectMetas(db, missingRunsSQL)
	if err != nil {
		return err
	}
	type found struct {
		objectMeta
		sealed  *BlocksMeta
		members []Member
	}
	var missing []found
	for _, o := range objs {
		sealed, err := storedBlocks(o.meta)
		if err != nil || sealed == nil || len(sealed.Variable) == 0 {
			continue
		}
		members, err := membersOf(db, o.id, 64)
		if err != nil {
			return err
		}
		dropBadVariable(o.id, sealed, members)
		if len(sealed.Variable) == 0 {
			continue
		}
		sealed.Members = nil
		missing = append(missing, found{o, sealed, members})
	}
	if len(missing) == 0 {
		return nil
	}
	// The transaction only writes: one that reads first fails at once when another process writes in between.
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, o := range missing {
		if err := insertBlocks(tx, o.id, o.sealed, o.members); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func ensureBlocksSchema(db *sql.DB, checkBlocks bool) error {
	var ver int
	if err := db.QueryRow("PRAGMA user_version").Scan(&ver); err != nil {
		return err
	}
	if ver == schemaVersion && !checkBlocks {
		_, err := db.Exec(payloadSchema)
		return err
	}
	if ver == 2 || checkBlocks && ver >= schemaVersion {
		if _, err := db.Exec(retentionSchema); err != nil {
			return err
		}
	}
	if ver == 2 {
		if _, err := db.Exec(fmt.Sprintf("PRAGMA user_version = %d", schemaVersion)); err != nil {
			return err
		}
		ver = schemaVersion
	}
	var hadMemberBlocks int
	if ver >= schemaVersion {
		if !checkBlocks {
			return nil
		}
		if err := db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='member_blocks'").Scan(&hadMemberBlocks); err != nil {
			return err
		}
		if hadMemberBlocks > 0 {
			return nil
		}
		if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS member_blocks(
			object_id TEXT NOT NULL,
			path TEXT NOT NULL,
			block INTEGER NOT NULL,
			lens BLOB NOT NULL,
			sealed_sha256 TEXT NOT NULL,
			PRIMARY KEY(object_id, path)
		)`); err != nil {
			return err
		}
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := rebuildBlocks(tx); err != nil {
			return err
		}
		return tx.Commit()
	}
	var hadMembersFTS int
	if err := db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='members_fts'").Scan(&hadMembersFTS); err != nil {
		return err
	}
	if err := db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='member_blocks'").Scan(&hadMemberBlocks); err != nil {
		return err
	}
	if _, err := db.Exec(baseSchema + retentionSchema); err != nil {
		return err
	}
	if _, err := db.Exec("DROP TRIGGER IF EXISTS members_ai; DROP TRIGGER IF EXISTS members_ad;"); err != nil {
		return err
	}
	if _, err := db.Exec(perfSchema); err != nil {
		return err
	}
	if _, err := db.Exec("INSERT INTO members_fts(members_fts, rank) VALUES('pgsz', 4000)"); err != nil {
		return err
	}
	if err := rebuildNamespaceStats(db); err != nil {
		return err
	}
	if err := alignObjectsFTS(db); err != nil {
		return err
	}
	if hadMemberBlocks == 0 {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if err := rebuildBlocks(tx); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	var hasMembers int
	if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM members LIMIT 1)").Scan(&hasMembers); err != nil {
		return err
	}
	if hasMembers > 0 && hadMembersFTS == 0 {
		if _, err := db.Exec("INSERT INTO members_fts(members_fts) VALUES('rebuild')"); err != nil {
			return err
		}
	}
	if _, err := db.Exec(memberTriggers); err != nil {
		return err
	}
	_, err := db.Exec(fmt.Sprintf("PRAGMA user_version = %d", schemaVersion))
	return err
}

func rebuildNamespaceStats(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("DELETE FROM namespace_stats"); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO namespace_stats(kind, namespace, objects, packed, unpacked, files)
		SELECT kind, namespace, COUNT(*), COALESCE(SUM(packed),0), COALESCE(SUM(unpacked),0), COALESCE(SUM(file_count),0)
		FROM objects GROUP BY kind, namespace`); err != nil {
		return err
	}
	return tx.Commit()
}

func alignObjectsFTS(db *sql.DB) error {
	var objCount, ftsCount int64
	if err := db.QueryRow("SELECT COUNT(*) FROM objects").Scan(&objCount); err != nil {
		return err
	}
	if err := db.QueryRow("SELECT COUNT(*) FROM objects_fts").Scan(&ftsCount); err != nil {
		return err
	}
	if objCount == 0 && ftsCount == 0 {
		return nil
	}
	needsRebuild := objCount != ftsCount
	if !needsRebuild {
		var bad int
		if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM objects_fts f LEFT JOIN objects o ON o.rowid = f.rowid WHERE o.id IS NULL OR o.id != f.id)").Scan(&bad); err != nil {
			return err
		}
		needsRebuild = bad > 0
	}
	if !needsRebuild {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("DELETE FROM objects_fts"); err != nil {
		return err
	}
	rows, err := tx.Query("SELECT rowid, id, name, purpose, tags, meta FROM objects")
	if err != nil {
		return err
	}
	type ftsRow struct {
		rowid   int64
		id      string
		name    string
		purpose string
		tags    string
		meta    string
	}
	var all []ftsRow
	for rows.Next() {
		var r ftsRow
		if err := rows.Scan(&r.rowid, &r.id, &r.name, &r.purpose, &r.tags, &r.meta); err != nil {
			rows.Close()
			return err
		}
		all = append(all, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	stmt, err := tx.Prepare("INSERT INTO objects_fts(rowid, id, name, purpose, tags, meta_text) VALUES(?,?,?,?,?,?)")
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, r := range all {
		tags, err := parseTagsJSON([]byte(r.tags))
		if err != nil {
			return err
		}
		metaText, err := extractMetaText(r.meta)
		if err != nil {
			return err
		}
		if _, err := stmt.Exec(r.rowid, r.id, r.name, r.purpose, strings.Join(tags, " "), metaText); err != nil {
			return err
		}
	}
	return tx.Commit()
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
	for len(body) > 0 {
		var line []byte
		if i := bytes.IndexByte(body, '\n'); i >= 0 {
			line = body[:i]
			body = body[i+1:]
		} else {
			line = body
			body = nil
		}
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var r Record
		if err := json.Unmarshal(line, &r); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrBadSegment, err)
		}
		out = append(out, r)
	}
	return out, nil
}

func EncodeSegment(records []Record) ([]byte, error) {
	var b bytes.Buffer
	for _, r := range records {
		raw, err := json.Marshal(r)
		if err != nil {
			return nil, err
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	return b.Bytes(), nil
}

type statsKey struct {
	kind      string
	namespace string
}

type statsDelta struct {
	objects  int64
	packed   int64
	unpacked int64
	files    int64
}

type pendingObj struct {
	rec      *Record
	tagsJSON string
	tagsText string
	metaJSON string
	metaText string
}

type pendingFTS struct {
	rowid    int64
	id       string
	name     string
	purpose  string
	tags     string
	metaText string
}

type pendingMember struct {
	objectID string
	m        Member
}

type applyBatcher struct {
	tx           *sql.Tx
	objOne       *sql.Stmt
	objBatch     *sql.Stmt
	objCheckSHA  *sql.Stmt
	ftsOne       *sql.Stmt
	ftsBatch     *sql.Stmt
	memOne       *sql.Stmt
	memBatch     *sql.Stmt
	blockOne     *sql.Stmt
	runsOne      *sql.Stmt
	itemOne      *sql.Stmt
	stats        map[statsKey]statsDelta
	objBuf       []pendingObj
	ftsBuf       []pendingFTS
	memBuf       []pendingMember
	objBatchArgs []any
	ftsBatchArgs []any
	memBatchArgs []any
	tagBuf       bytes.Buffer
	leafBuf      []string
}

func (b *applyBatcher) close() {
	if b.objOne != nil {
		b.objOne.Close()
	}
	if b.objBatch != nil {
		b.objBatch.Close()
	}
	if b.objCheckSHA != nil {
		b.objCheckSHA.Close()
	}
	if b.ftsOne != nil {
		b.ftsOne.Close()
	}
	if b.ftsBatch != nil {
		b.ftsBatch.Close()
	}
	if b.memOne != nil {
		b.memOne.Close()
	}
	if b.memBatch != nil {
		b.memBatch.Close()
	}
	if b.blockOne != nil {
		b.blockOne.Close()
	}
	if b.runsOne != nil {
		b.runsOne.Close()
	}
	if b.itemOne != nil {
		b.itemOne.Close()
	}
}

func repeatPlaceholders(cols, rows int) string {
	var row strings.Builder
	row.WriteByte('(')
	for i := 0; i < cols; i++ {
		if i > 0 {
			row.WriteByte(',')
		}
		row.WriteByte('?')
	}
	row.WriteByte(')')
	unit := row.String()
	var sb strings.Builder
	sb.Grow((len(unit) + 1) * rows)
	for i := 0; i < rows; i++ {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(unit)
	}
	return sb.String()
}

func (b *applyBatcher) ensureObjOne() error {
	if b.objOne != nil {
		return nil
	}
	var err error
	b.objOne, err = b.tx.Prepare("INSERT OR IGNORE INTO objects(" + objectColumns + ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
	return err
}

func (b *applyBatcher) ensureObjBatch() error {
	if b.objBatch != nil {
		return nil
	}
	q := "INSERT OR IGNORE INTO objects(" + objectColumns + ") VALUES " + repeatPlaceholders(21, objectBatchSize) + " RETURNING rowid, id"
	var err error
	b.objBatch, err = b.tx.Prepare(q)
	if err != nil {
		return err
	}
	b.objBatchArgs = make([]any, objectBatchSize*21)
	return nil
}

func (b *applyBatcher) verifyExistingSHA(id, sha string) error {
	if b.objCheckSHA == nil {
		var err error
		b.objCheckSHA, err = b.tx.Prepare("SELECT sha256 FROM objects WHERE id=?")
		if err != nil {
			return err
		}
	}
	var existing string
	if err := b.objCheckSHA.QueryRow(id).Scan(&existing); err != nil {
		return err
	}
	if existing != sha {
		return fmt.Errorf("%w: object %s is already cataloged with sha256 %s, segment says %s", ErrBadSegment, id, existing, sha)
	}
	return nil
}

func (b *applyBatcher) ensureFTSOne() error {
	if b.ftsOne != nil {
		return nil
	}
	var err error
	b.ftsOne, err = b.tx.Prepare("INSERT INTO objects_fts(rowid, id, name, purpose, tags, meta_text) VALUES(?,?,?,?,?,?)")
	return err
}

func (b *applyBatcher) ensureFTSBatch() error {
	if b.ftsBatch != nil {
		return nil
	}
	q := "INSERT INTO objects_fts(rowid, id, name, purpose, tags, meta_text) VALUES " + repeatPlaceholders(6, ftsBatchSize)
	var err error
	b.ftsBatch, err = b.tx.Prepare(q)
	if err != nil {
		return err
	}
	b.ftsBatchArgs = make([]any, ftsBatchSize*6)
	return nil
}

func (b *applyBatcher) ensureMemOne() error {
	if b.memOne != nil {
		return nil
	}
	var err error
	b.memOne, err = b.tx.Prepare("INSERT OR IGNORE INTO members(object_id, path, offset, packed, size, sha256, mode) VALUES(?,?,?,?,?,?,?)")
	return err
}

func (b *applyBatcher) ensureMemBatch() error {
	if b.memBatch != nil {
		return nil
	}
	q := "INSERT OR IGNORE INTO members(object_id, path, offset, packed, size, sha256, mode) VALUES " + repeatPlaceholders(7, memberBatchSize)
	var err error
	b.memBatch, err = b.tx.Prepare(q)
	if err != nil {
		return err
	}
	b.memBatchArgs = make([]any, memberBatchSize*7)
	return nil
}

func (b *applyBatcher) ensureBlockOne() error {
	if b.blockOne != nil {
		return nil
	}
	var err error
	if b.blockOne, err = b.tx.Prepare(insertBlockSQL); err != nil {
		return err
	}
	b.runsOne, err = b.tx.Prepare(insertRunsSQL)
	return err
}

func (b *applyBatcher) ensureItemOne() error {
	if b.itemOne != nil {
		return nil
	}
	var err error
	b.itemOne, err = b.tx.Prepare("INSERT OR REPLACE INTO items(object_id, kind, key, attrs, text) VALUES(?,?,?,?,?)")
	return err
}

func (b *applyBatcher) flushFTS(all bool) error {
	for len(b.ftsBuf) >= ftsBatchSize {
		if err := b.ensureFTSBatch(); err != nil {
			return err
		}
		args := b.ftsBatchArgs
		for i := 0; i < ftsBatchSize; i++ {
			f := &b.ftsBuf[i]
			base := i * 6
			args[base] = f.rowid
			args[base+1] = f.id
			args[base+2] = f.name
			args[base+3] = f.purpose
			args[base+4] = f.tags
			args[base+5] = f.metaText
		}
		if _, err := b.ftsBatch.Exec(args...); err != nil {
			return err
		}
		b.ftsBuf = b.ftsBuf[ftsBatchSize:]
	}
	if all && len(b.ftsBuf) > 0 {
		if err := b.ensureFTSOne(); err != nil {
			return err
		}
		for i := range b.ftsBuf {
			f := &b.ftsBuf[i]
			if _, err := b.ftsOne.Exec(f.rowid, f.id, f.name, f.purpose, f.tags, f.metaText); err != nil {
				return err
			}
		}
		b.ftsBuf = b.ftsBuf[:0]
	}
	return nil
}

func (b *applyBatcher) flushMembers(all bool) error {
	for len(b.memBuf) >= memberBatchSize {
		if err := b.ensureMemBatch(); err != nil {
			return err
		}
		args := b.memBatchArgs
		for i := 0; i < memberBatchSize; i++ {
			pm := &b.memBuf[i]
			base := i * 7
			args[base] = pm.objectID
			args[base+1] = pm.m.Path
			args[base+2] = int64(pm.m.Offset)
			args[base+3] = int64(pm.m.Packed)
			args[base+4] = int64(pm.m.Size)
			args[base+5] = pm.m.SHA256
			args[base+6] = pm.m.Mode
		}
		if _, err := b.memBatch.Exec(args...); err != nil {
			return err
		}
		b.memBuf = b.memBuf[memberBatchSize:]
	}
	if all && len(b.memBuf) > 0 {
		if err := b.ensureMemOne(); err != nil {
			return err
		}
		for i := range b.memBuf {
			pm := &b.memBuf[i]
			if _, err := b.memOne.Exec(pm.objectID, pm.m.Path, int64(pm.m.Offset), int64(pm.m.Packed), int64(pm.m.Size), pm.m.SHA256, pm.m.Mode); err != nil {
				return err
			}
		}
		b.memBuf = b.memBuf[:0]
	}
	return nil
}

func (b *applyBatcher) insertBlocksFast(objectID, meta string, members []Member) error {
	if !strings.Contains(meta, `"blocks"`) {
		return nil
	}
	sealed, err := blocksMeta(meta)
	if err != nil || sealed == nil {
		return err
	}
	if err := b.ensureBlockOne(); err != nil {
		return err
	}
	return storeLayouts(b.blockOne, b.runsOne, objectID, sealed, members)
}

func (b *applyBatcher) recordInsertedObject(po *pendingObj, rowid int64) error {
	r := po.rec
	if err := b.insertBlocksFast(r.ID, po.metaJSON, r.Members); err != nil {
		return err
	}
	key := statsKey{kind: r.Kind, namespace: r.Namespace}
	d := b.stats[key]
	d.objects++
	d.packed += r.Packed
	d.unpacked += r.Unpacked
	d.files += r.FileCount
	b.stats[key] = d

	b.ftsBuf = append(b.ftsBuf, pendingFTS{
		rowid:    rowid,
		id:       r.ID,
		name:     r.Name,
		purpose:  r.Purpose,
		tags:     po.tagsText,
		metaText: po.metaText,
	})
	if len(b.ftsBuf) >= ftsBatchSize {
		if err := b.flushFTS(false); err != nil {
			return err
		}
	}
	for j := range r.Members {
		b.memBuf = append(b.memBuf, pendingMember{objectID: r.ID, m: r.Members[j]})
		if len(b.memBuf) >= memberBatchSize {
			if err := b.flushMembers(false); err != nil {
				return err
			}
		}
	}
	return nil
}

func (b *applyBatcher) flushObjects(all bool) error {
	for len(b.objBuf) >= objectBatchSize {
		if err := b.ensureObjBatch(); err != nil {
			return err
		}
		args := b.objBatchArgs
		for i := 0; i < objectBatchSize; i++ {
			po := &b.objBuf[i]
			r := po.rec
			base := i * 21
			args[base] = r.ID
			args[base+1] = r.Kind
			args[base+2] = r.Namespace
			args[base+3] = r.Name
			args[base+4] = r.RemotePath
			args[base+5] = r.SHA256
			args[base+6] = r.ContentSHA256
			args[base+7] = r.Packed
			args[base+8] = r.Unpacked
			args[base+9] = r.FileCount
			args[base+10] = r.CreatedAt
			args[base+11] = r.Host
			args[base+12] = r.Owner
			args[base+13] = r.Purpose
			args[base+14] = r.Citation
			args[base+15] = r.ReviewDate
			args[base+16] = r.SourcePath
			args[base+17] = r.ContentType
			args[base+18] = po.tagsJSON
			args[base+19] = po.metaJSON
			args[base+20] = r.DictID
		}
		rows, err := b.objBatch.Query(args...)
		if err != nil {
			return err
		}
		inserted := make(map[string]int64, objectBatchSize)
		var rid int64
		var id string
		for rows.Next() {
			if err := rows.Scan(&rid, &id); err != nil {
				rows.Close()
				return err
			}
			inserted[id] = rid
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		for i := 0; i < objectBatchSize; i++ {
			po := &b.objBuf[i]
			if rowid, ok := inserted[po.rec.ID]; ok {
				delete(inserted, po.rec.ID)
				if err := b.recordInsertedObject(po, rowid); err != nil {
					return err
				}
			} else if err := b.verifyExistingSHA(po.rec.ID, po.rec.SHA256); err != nil {
				return err
			}
		}
		b.objBuf = b.objBuf[objectBatchSize:]
	}
	if all && len(b.objBuf) > 0 {
		if err := b.ensureObjOne(); err != nil {
			return err
		}
		for i := range b.objBuf {
			po := &b.objBuf[i]
			r := po.rec
			res, err := b.objOne.Exec(
				r.ID, r.Kind, r.Namespace, r.Name, r.RemotePath, r.SHA256, r.ContentSHA256, r.Packed, r.Unpacked, r.FileCount,
				r.CreatedAt, r.Host, r.Owner, r.Purpose, r.Citation, r.ReviewDate, r.SourcePath, r.ContentType, po.tagsJSON, po.metaJSON, r.DictID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				if err := b.verifyExistingSHA(r.ID, r.SHA256); err != nil {
					return err
				}
				continue
			}
			rowid, err := res.LastInsertId()
			if err != nil {
				return err
			}
			if err := b.recordInsertedObject(po, rowid); err != nil {
				return err
			}
		}
		b.objBuf = b.objBuf[:0]
	}
	return nil
}

func encodeTagsFast(buf *bytes.Buffer, tags []string) (string, error) {
	if len(tags) == 0 {
		return "[]", nil
	}
	buf.Reset()
	buf.WriteByte('[')
	for i, t := range tags {
		if i > 0 {
			buf.WriteByte(',')
		}
		for j := 0; j < len(t); j++ {
			c := t[j]
			if c < 0x20 || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
				raw, err := json.Marshal(tags)
				return string(raw), err
			}
		}
		buf.WriteByte('"')
		buf.WriteString(t)
		buf.WriteByte('"')
	}
	buf.WriteByte(']')
	return buf.String(), nil
}

func (c *Catalog) ApplySegment(name string, records []Record) error {
	tx, err := c.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var seen int
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM segments WHERE name=?)", name).Scan(&seen); err != nil {
		return err
	}
	if seen > 0 {
		return nil
	}
	b := &applyBatcher{
		tx:     tx,
		stats:  map[statsKey]statsDelta{},
		objBuf: make([]pendingObj, 0, objectBatchSize),
		ftsBuf: make([]pendingFTS, 0, ftsBatchSize),
		memBuf: make([]pendingMember, 0, memberBatchSize),
	}
	defer b.close()

	var hasTombstones bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM tombstones)").Scan(&hasTombstones); err != nil {
		return err
	}
	for i := range records {
		r := &records[i]
		switch r.Op {
		case "object":
			if r.ID == "" || r.Kind == "" || r.RemotePath == "" || r.SHA256 == "" {
				return fmt.Errorf("%w: object record misses id, kind, remote_path or sha256", ErrBadSegment)
			}
			if hasTombstones {
				deleted, err := matchTombstone(tx, Object{ID: r.ID, Kind: r.Kind, Namespace: r.Namespace, SHA256: r.SHA256,
					RemotePath: r.RemotePath, Packed: r.Packed, Tags: r.Tags, Meta: r.Meta})
				if err != nil {
					return err
				}
				if deleted {
					continue
				}
			}
			tagsJSON, err := encodeTagsFast(&b.tagBuf, r.Tags)
			if err != nil {
				return err
			}
			meta := jsonOr(r.Meta, "{}")
			metaText, err := extractMetaTextBuf(meta, &b.leafBuf)
			if err != nil {
				return err
			}
			b.objBuf = append(b.objBuf, pendingObj{
				rec:      r,
				tagsJSON: tagsJSON,
				tagsText: strings.Join(r.Tags, " "),
				metaJSON: meta,
				metaText: metaText,
			})
			if len(b.objBuf) >= objectBatchSize {
				if err := b.flushObjects(false); err != nil {
					return err
				}
			}
		case "item":
			if r.ObjectID == "" || r.Kind == "" {
				return fmt.Errorf("%w: item record misses object_id or kind", ErrBadSegment)
			}
			if hasTombstones {
				var deleted bool
				if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM tombstones WHERE object_id=?)", r.ObjectID).Scan(&deleted); err != nil {
					return err
				}
				if deleted {
					continue
				}
			}
			if err := b.ensureItemOne(); err != nil {
				return err
			}
			if _, err := b.itemOne.Exec(r.ObjectID, r.Kind, r.Key, jsonOr(r.Attrs, "{}"), r.Text); err != nil {
				return err
			}
		case "delete":
			if err := b.flushObjects(true); err != nil {
				return err
			}
			if err := b.flushFTS(true); err != nil {
				return err
			}
			if err := b.flushMembers(true); err != nil {
				return err
			}
			if err := b.applyDelete(name, *r); err != nil {
				return err
			}
			hasTombstones = true
		default:
			return fmt.Errorf("%w: unknown op %q in %s", ErrBadSegment, r.Op, name)
		}
	}
	if err := b.flushObjects(true); err != nil {
		return err
	}
	if err := b.flushFTS(true); err != nil {
		return err
	}
	if err := b.flushMembers(true); err != nil {
		return err
	}
	if len(b.stats) > 0 {
		statStmt, err := tx.Prepare(`INSERT INTO namespace_stats(kind, namespace, objects, packed, unpacked, files)
			VALUES(?,?,?,?,?,?)
			ON CONFLICT(kind, namespace) DO UPDATE SET
			  objects = objects + excluded.objects,
			  packed = packed + excluded.packed,
			  unpacked = unpacked + excluded.unpacked,
			  files = files + excluded.files`)
		if err != nil {
			return err
		}
		for k, d := range b.stats {
			if _, err := statStmt.Exec(k.kind, k.namespace, d.objects, d.packed, d.unpacked, d.files); err != nil {
				statStmt.Close()
				return err
			}
		}
		statStmt.Close()
		if _, err := tx.Exec("DELETE FROM namespace_stats WHERE objects <= 0"); err != nil {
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

func extractMetaText(meta string) (string, error) {
	var scratch []string
	return extractMetaTextBuf(meta, &scratch)
}

func extractMetaTextBuf(meta string, scratch *[]string) (string, error) {
	if meta == "{}" {
		return "", nil
	}
	if strings.IndexByte(meta, '\\') < 0 && json.Valid([]byte(meta)) {
		*scratch = (*scratch)[:0]
		if ok := fastExtractJSONStrings(meta, scratch); ok {
			return strings.Join(*scratch, " "), nil
		}
	}
	var metaValue any
	if err := json.Unmarshal([]byte(meta), &metaValue); err != nil {
		return "", fmt.Errorf("%w: meta: %v", ErrBadSegment, err)
	}
	*scratch = textLeaves(metaValue, (*scratch)[:0])
	return strings.Join(*scratch, " "), nil
}

func fastExtractJSONStrings(s string, out *[]string) bool {
	n := len(s)
	i := 0
	var scanVal func(skip bool) bool
	skipWS := func() {
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
	}
	readStr := func() (string, bool) {
		if i >= n || s[i] != '"' {
			return "", false
		}
		i++
		start := i
		for i < n && s[i] != '"' {
			i++
		}
		if i >= n {
			return "", false
		}
		val := s[start:i]
		i++
		return val, true
	}
	scanVal = func(skip bool) bool {
		skipWS()
		if i >= n {
			return false
		}
		switch s[i] {
		case '"':
			v, ok := readStr()
			if !ok {
				return false
			}
			if !skip {
				*out = append(*out, v)
			}
			return true
		case '{':
			i++
			skipWS()
			if i < n && s[i] == '}' {
				i++
				return true
			}
			for {
				skipWS()
				k, ok := readStr()
				if !ok {
					return false
				}
				skipWS()
				if i >= n || s[i] != ':' {
					return false
				}
				i++
				if !scanVal(skip || k == "wrapped_key" || k == "blocks") {
					return false
				}
				skipWS()
				if i >= n {
					return false
				}
				if s[i] == '}' {
					i++
					return true
				}
				if s[i] != ',' {
					return false
				}
				i++
			}
		case '[':
			i++
			skipWS()
			if i < n && s[i] == ']' {
				i++
				return true
			}
			for {
				if !scanVal(skip) {
					return false
				}
				skipWS()
				if i >= n {
					return false
				}
				if s[i] == ']' {
					i++
					return true
				}
				if s[i] != ',' {
					return false
				}
				i++
			}
		default:
			for i < n && s[i] != ',' && s[i] != '}' && s[i] != ']' && s[i] != ' ' && s[i] != '\t' && s[i] != '\n' && s[i] != '\r' {
				i++
			}
			return true
		}
	}
	return scanVal(false)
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

// storedBlocks reads the meta of an object already in the catalog. Older clients store variable layouts
// without looking at them, so one that does not parse is left out instead of failing the object.
func storedBlocks(meta string) (*BlocksMeta, error) {
	var parsed struct {
		Fridge struct {
			Blocks *struct {
				Block    int                     `json:"block"`
				Members  map[string]BlocksMember `json:"members"`
				Variable json.RawMessage         `json:"variable"`
			} `json:"blocks"`
		} `json:"fridge"`
	}
	if err := json.Unmarshal([]byte(meta), &parsed); err != nil {
		return nil, fmt.Errorf("%w: meta: %v", ErrBadSegment, err)
	}
	blocks := parsed.Fridge.Blocks
	if blocks == nil {
		return nil, nil
	}
	out := &BlocksMeta{Block: blocks.Block, Members: blocks.Members, Variable: map[string]VariableMember{}}
	var variable map[string]json.RawMessage
	if json.Unmarshal(blocks.Variable, &variable) != nil {
		return out, nil
	}
	for path, raw := range variable {
		var vm VariableMember
		if json.Unmarshal(raw, &vm) == nil {
			out.Variable[path] = vm
		}
	}
	return out, nil
}

// dropBadVariable removes the layouts storeLayouts would reject. Those members derive theirs from the archive.
func dropBadVariable(objectID string, sealed *BlocksMeta, members []Member) {
	byPath := membersByPath(members)
	for path, vm := range sealed.Variable {
		if _, err := variableLayout(objectID, sealed, byPath, path, vm); err != nil {
			delete(sealed.Variable, path)
		}
	}
}

func insertBlocks(tx *sql.Tx, objectID string, sealed *BlocksMeta, members []Member) error {
	blockStmt, err := tx.Prepare(insertBlockSQL)
	if err != nil {
		return err
	}
	defer blockStmt.Close()
	runsStmt, err := tx.Prepare(insertRunsSQL)
	if err != nil {
		return err
	}
	defer runsStmt.Close()
	return storeLayouts(blockStmt, runsStmt, objectID, sealed, members)
}

const (
	insertBlockSQL = "INSERT OR REPLACE INTO member_blocks VALUES(?,?,?,?,?)"
	insertRunsSQL  = "INSERT OR REPLACE INTO member_runs VALUES(?,?,?,?,?,?)"
)

func membersByPath(members []Member) map[string]Member {
	byPath := make(map[string]Member, len(members))
	for _, m := range members {
		byPath[m.Path] = m
	}
	return byPath
}

func checkedLayout(objectID string, block int, byPath map[string]Member, path string, sm BlocksMember, runs []archive.Run) (archive.Layout, error) {
	m, ok := byPath[path]
	if !ok {
		return archive.Layout{}, fmt.Errorf("%w: object %s block layout names unknown member %q", ErrBadSegment, objectID, path)
	}
	lens, err := archive.DecodeLens(sm.Lens)
	if err != nil {
		return archive.Layout{}, fmt.Errorf("%w: object %s member %q: %v", ErrBadSegment, objectID, path, err)
	}
	l := layoutOf(m, block, runs, lens, sm.SHA256)
	if err := l.Check(); err != nil {
		return archive.Layout{}, fmt.Errorf("%w: object %s: %v", ErrBadSegment, objectID, err)
	}
	return l, nil
}

func variableLayout(objectID string, sealed *BlocksMeta, byPath map[string]Member, path string, vm VariableMember) (archive.Layout, error) {
	if _, both := sealed.Members[path]; both || len(vm.Runs) == 0 {
		return archive.Layout{}, fmt.Errorf("%w: object %s has no single block layout for %q", ErrBadSegment, objectID, path)
	}
	return checkedLayout(objectID, sealed.Block, byPath, path, vm.BlocksMember, vm.Runs)
}

func storeLayouts(blockStmt, runsStmt *sql.Stmt, objectID string, sealed *BlocksMeta, members []Member) error {
	byPath := membersByPath(members)
	for path, sm := range sealed.Members {
		l, err := checkedLayout(objectID, sealed.Block, byPath, path, sm, nil)
		if err != nil {
			return err
		}
		if _, err := blockStmt.Exec(objectID, path, l.Block, archive.LensBytes(l.Lens), l.SealedSHA256); err != nil {
			return err
		}
	}
	for path, vm := range sealed.Variable {
		l, err := variableLayout(objectID, sealed, byPath, path, vm)
		if err != nil {
			return err
		}
		runs, err := json.Marshal(l.Runs)
		if err != nil {
			return err
		}
		if _, err := runsStmt.Exec(objectID, path, l.Block, archive.LensBytes(l.Lens), l.SealedSHA256, string(runs)); err != nil {
			return err
		}
	}
	return nil
}

func parseRuns(raw sql.NullString) ([]archive.Run, error) {
	if !raw.Valid {
		return nil, nil
	}
	var runs []archive.Run
	err := json.Unmarshal([]byte(raw.String), &runs)
	return runs, err
}

func layoutOf(m Member, block int, runs []archive.Run, lens []uint32, sealedSHA256 string) archive.Layout {
	return archive.Layout{Path: m.Path, Offset: m.Offset, Packed: m.Packed, Size: m.Size, Mode: m.Mode, Block: block, Runs: runs, Lens: lens, SealedSHA256: sealedSHA256}
}

func rebuildBlocks(tx *sql.Tx) error {
	if _, err := tx.Exec(runsSchema + "DELETE FROM main.member_blocks; DELETE FROM main.member_runs;"); err != nil {
		return err
	}
	objs, err := objectMetas(tx, `SELECT id, meta FROM main.objects WHERE meta LIKE '%"blocks"%'`)
	if err != nil {
		return err
	}
	for _, o := range objs {
		sealed, err := storedBlocks(o.meta)
		if err != nil {
			return err
		}
		if sealed == nil {
			continue
		}
		members, err := membersOf(tx, o.id, 64)
		if err != nil {
			return err
		}
		dropBadVariable(o.id, sealed, members)
		if err := insertBlocks(tx, o.id, sealed, members); err != nil {
			return err
		}
	}
	return nil
}

type objectMeta struct{ id, meta string }

func objectMetas(q querier, query string) ([]objectMeta, error) {
	rows, err := q.Query(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []objectMeta
	for rows.Next() {
		var o objectMeta
		if err := rows.Scan(&o.id, &o.meta); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func copyFileBuffered(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	buf := make([]byte, 4<<20)
	_, err = io.CopyBuffer(out, in, buf)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(dst)
	}
	return err
}

type stateRow struct {
	key   string
	value string
}

func (c *Catalog) ReplaceFromSnapshot(path string) (bool, error) {
	if _, err := c.db.Exec("ATTACH DATABASE ? AS snap", path); err != nil {
		return false, err
	}
	var missing, local, snap int
	err := c.db.QueryRow("SELECT COUNT(*) FROM (SELECT name FROM main.segments EXCEPT SELECT name FROM snap.segments)").Scan(&missing)
	if err == nil {
		err = c.db.QueryRow("SELECT COUNT(*) FROM main.segments").Scan(&local)
	}
	if err == nil {
		err = c.db.QueryRow("SELECT COUNT(*) FROM snap.segments").Scan(&snap)
	}
	var mergeDeletes bool
	if err == nil && missing == 0 && snap > local {
		mergeDeletes, err = c.needsRetentionMerge()
	}
	_, detachErr := c.db.Exec("DETACH DATABASE snap")
	if err != nil {
		return false, err
	}
	if detachErr != nil {
		return false, detachErr
	}
	if missing > 0 || snap <= local {
		return false, nil
	}

	if c.path == "" || mergeDeletes {
		return c.replaceFromSnapshotSQL(path)
	}

	var savedState []stateRow
	rows, err := c.db.Query("SELECT key, value FROM state")
	if err != nil {
		return false, err
	}
	for rows.Next() {
		var sr stateRow
		if err := rows.Scan(&sr.key, &sr.value); err != nil {
			rows.Close()
			return false, err
		}
		savedState = append(savedState, sr)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return false, err
	}
	rows.Close()

	tmp := filepath.Join(filepath.Dir(c.path), filepath.Base(c.path)+".snap-tmp")
	cleanupTmp := func() {
		os.Remove(tmp)
		os.Remove(tmp + "-wal")
		os.Remove(tmp + "-shm")
	}
	cleanupTmp()
	if err := copyFileBuffered(path, tmp); err != nil {
		return false, err
	}

	tmpDB, err := openSQLite(tmp, true)
	if err != nil {
		cleanupTmp()
		return false, err
	}
	if err := ensureSchema(tmpDB, true); err != nil {
		tmpDB.Close()
		cleanupTmp()
		return false, err
	}
	tx, err := tmpDB.Begin()
	if err != nil {
		tmpDB.Close()
		cleanupTmp()
		return false, err
	}
	if _, err := tx.Exec("DELETE FROM state"); err != nil {
		tx.Rollback()
		tmpDB.Close()
		cleanupTmp()
		return false, err
	}
	for _, sr := range savedState {
		if _, err := tx.Exec("INSERT OR REPLACE INTO state VALUES(?, ?)", sr.key, sr.value); err != nil {
			tx.Rollback()
			tmpDB.Close()
			cleanupTmp()
			return false, err
		}
	}
	if err := tx.Commit(); err != nil {
		tmpDB.Close()
		cleanupTmp()
		return false, err
	}
	_, _ = tmpDB.Exec("PRAGMA locking_mode = NORMAL")
	_, _ = tmpDB.Exec("PRAGMA journal_mode = WAL")
	_, _ = tmpDB.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	if err := tmpDB.Close(); err != nil {
		cleanupTmp()
		return false, err
	}
	os.Remove(tmp + "-wal")
	os.Remove(tmp + "-shm")

	if err := c.db.Close(); err != nil {
		cleanupTmp()
		return false, err
	}
	os.Remove(c.path + "-wal")
	os.Remove(c.path + "-shm")
	if err := os.Rename(tmp, c.path); err != nil {
		reopen, _ := openSQLite(c.path, false)
		c.db = reopen
		cleanupTmp()
		return false, err
	}
	newDB, err := openSQLite(c.path, false)
	if err != nil {
		return false, err
	}
	c.db = newDB
	return true, nil
}

func (c *Catalog) replaceFromSnapshotSQL(path string) (bool, error) {
	if _, err := c.db.Exec("ATTACH DATABASE ? AS snap", path); err != nil {
		return false, err
	}
	defer c.db.Exec("DETACH DATABASE snap")
	tx, err := c.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("DROP TRIGGER IF EXISTS members_ai; DROP TRIGGER IF EXISTS members_ad;"); err != nil {
		return false, err
	}
	for _, table := range []string{"tombstones", "tombstone_payloads", "pending_gc", "gc_scope"} {
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM snap.sqlite_master WHERE type='table' AND name=?)", table).Scan(&exists); err != nil {
			return false, err
		}
		if exists {
			if _, err := tx.Exec("INSERT OR IGNORE INTO main." + table + " SELECT * FROM snap." + table); err != nil {
				return false, err
			}
		}
	}
	if err := validateSnapshotObjects(tx); err != nil {
		return false, err
	}
	for _, table := range []string{"objects", "members", "items", "objects_fts", "segments"} {
		if _, err := tx.Exec("DELETE FROM main." + table); err != nil {
			return false, err
		}
		if _, err := tx.Exec("INSERT INTO main." + table + " SELECT * FROM snap." + table); err != nil {
			return false, err
		}
	}
	if err := validateSnapshotObjects(tx); err != nil {
		return false, err
	}
	if _, err := tx.Exec(`DELETE FROM objects WHERE id IN (SELECT object_id FROM tombstones);
		DELETE FROM members WHERE object_id IN (SELECT object_id FROM tombstones);
		DELETE FROM items WHERE object_id IN (SELECT object_id FROM tombstones);
		INSERT INTO members_fts(members_fts) VALUES('rebuild');`); err != nil {
		return false, err
	}
	if err := rebuildBlocks(tx); err != nil {
		return false, err
	}
	if _, err := tx.Exec("PRAGMA main.user_version = 0"); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, ensureSchema(c.db, true)
}

func parseTagsJSON(raw []byte) ([]string, error) {
	n := len(raw)
	if n < 2 || raw[0] != '[' || raw[n-1] != ']' {
		var tags []string
		err := json.Unmarshal(raw, &tags)
		return tags, err
	}
	if n == 2 {
		return []string{}, nil
	}
	if bytes.IndexByte(raw, '\\') >= 0 {
		var tags []string
		err := json.Unmarshal(raw, &tags)
		return tags, err
	}
	out := make([]string, 0, 4)
	i := 1
	for i < n-1 {
		for i < n-1 && (raw[i] == ' ' || raw[i] == '\t' || raw[i] == '\n' || raw[i] == '\r') {
			i++
		}
		if i >= n-1 {
			break
		}
		if raw[i] != '"' {
			var tags []string
			err := json.Unmarshal(raw, &tags)
			return tags, err
		}
		i++
		start := i
		for i < n-1 && raw[i] != '"' {
			i++
		}
		if i >= n-1 {
			var tags []string
			err := json.Unmarshal(raw, &tags)
			return tags, err
		}
		out = append(out, string(raw[start:i]))
		i++
		for i < n-1 && (raw[i] == ' ' || raw[i] == '\t' || raw[i] == '\n' || raw[i] == '\r') {
			i++
		}
		if i < n-1 {
			if raw[i] != ',' {
				var tags []string
				err := json.Unmarshal(raw, &tags)
				return tags, err
			}
			i++
		}
	}
	return out, nil
}

func (c *Catalog) querySQL(q string, args ...any) ([]Object, error) {
	rows, err := c.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Object{}
	var o Object
	var tags, meta []byte
	dest := []any{
		&o.ID, &o.Kind, &o.Namespace, &o.Name, &o.RemotePath, &o.SHA256, &o.ContentSHA256, &o.Packed, &o.Unpacked,
		&o.FileCount, &o.CreatedAt, &o.Host, &o.Owner, &o.Purpose, &o.Citation, &o.ReviewDate, &o.SourcePath, &o.ContentType,
		&tags, &meta, &o.DictID,
	}
	for rows.Next() {
		o = Object{}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		o.Tags, err = parseTagsJSON(tags)
		if err != nil {
			return nil, err
		}
		o.Meta = append(json.RawMessage(nil), meta...)
		out = append(out, o)
	}
	return out, rows.Err()
}

func (c *Catalog) query(where string, args ...any) ([]Object, error) {
	return c.querySQL("SELECT "+objectColumns+" FROM objects o WHERE "+where, args...)
}

func (c *Catalog) first(where string, args ...any) (*Object, error) {
	found, err := c.query(where+" LIMIT 1", args...)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return &found[0], nil
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	return len(s) > 0
}

func (c *Catalog) Object(ref string) (*Object, error) {
	if ref == "" {
		return nil, nil
	}
	found, err := c.querySQL(
		"SELECT "+objectColumns+" FROM (SELECT "+objectColumns+" FROM objects WHERE id=? UNION ALL SELECT "+objectColumns+" FROM objects WHERE remote_path=?) ORDER BY created_at DESC LIMIT 1",
		ref, ref)
	if err != nil {
		return nil, err
	}
	if len(found) > 0 {
		return &found[0], nil
	}
	if i := strings.LastIndex(ref, "/"); i > 0 {
		return c.first("namespace=? AND name=? ORDER BY created_at DESC", ref[:i], ref[i+1:])
	}
	if len(ref) >= 8 && len(ref) <= 64 && isLowerHex(ref) {
		if len(ref) == 64 {
			return c.first("sha256=? ORDER BY created_at DESC", ref)
		}
		hi := ref[:len(ref)-1] + string(ref[len(ref)-1]+1)
		return c.first("sha256>=? AND sha256<? ORDER BY created_at DESC", ref, hi)
	}
	return nil, nil
}

func (c *Catalog) ByName(kind, namespace, name string) ([]Object, error) {
	return c.query("kind=? AND namespace=? AND name=?", kind, namespace, name)
}

func (c *Catalog) ContentMatches(kind, contentSHA256 string) ([]Object, error) {
	return c.query("kind=? AND content_sha256=? ORDER BY created_at", kind, contentSHA256)
}

func (c *Catalog) ByContent(kind, contentSHA256 string) (*Object, error) {
	return c.first("kind=? AND content_sha256=? ORDER BY created_at", kind, contentSHA256)
}

func (c *Catalog) BySHA256(sha string) (*Object, error) {
	found, err := c.querySQL(
		"SELECT "+objectColumns+" FROM (SELECT "+objectColumns+" FROM objects WHERE kind='payload' AND sha256=? UNION ALL SELECT "+objectColumns+" FROM objects WHERE kind='payload' AND content_sha256=?) ORDER BY created_at LIMIT 1",
		sha, sha)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return &found[0], nil
}

func (c *Catalog) Kind(kind string) ([]Object, error) {
	return c.query("kind=? ORDER BY namespace, name", kind)
}

func (c *Catalog) List(namespace string) ([]Object, error) {
	if namespace == "" {
		return c.querySQL("SELECT " + objectColumns + " FROM objects INDEXED BY objects_ns_created_name WHERE kind != 'dict' ORDER BY namespace, created_at, name")
	}
	base := strings.TrimRight(namespace, "/")
	lo, hi := base+"/", base+"0"
	if namespace != base {
		return c.querySQL("SELECT "+objectColumns+" FROM objects INDEXED BY objects_ns_created_name WHERE namespace>=? AND namespace<? AND kind != 'dict' ORDER BY namespace, created_at, name", lo, hi)
	}
	exact, err := c.querySQL("SELECT "+objectColumns+" FROM objects INDEXED BY objects_ns_created_name WHERE namespace=? AND kind != 'dict' ORDER BY created_at, name", namespace)
	if err != nil {
		return nil, err
	}
	children, err := c.querySQL("SELECT "+objectColumns+" FROM objects INDEXED BY objects_ns_created_name WHERE namespace>=? AND namespace<? AND kind != 'dict' ORDER BY namespace, created_at, name", lo, hi)
	if err != nil {
		return nil, err
	}
	if len(exact) == 0 {
		return children, nil
	}
	if len(children) == 0 {
		return exact, nil
	}
	return append(exact, children...), nil
}

func likePrefix(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func ftsQuery(text string) string {
	if strings.ContainsRune(text, 0) {
		return ""
	}
	var terms []string
	for _, t := range strings.Fields(text) {
		terms = append(terms, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
	}
	return strings.Join(terms, " ")
}

func trigramQuery(text string) string {
	r := []rune(text)
	if len(r) < 3 {
		return ""
	}
	total := len(r) - 2
	const maxTrigrams = 16
	seen := make(map[string]struct{}, min(total, maxTrigrams))
	parts := make([]string, 0, min(total, maxTrigrams))
	add := func(i int) {
		tri := string(r[i : i+3])
		if _, ok := seen[tri]; ok {
			return
		}
		seen[tri] = struct{}{}
		parts = append(parts, `"`+strings.ReplaceAll(tri, `"`, `""`)+`"`)
	}
	if total <= maxTrigrams {
		for i := 0; i < total; i++ {
			add(i)
		}
	} else {
		for k := 0; k < maxTrigrams; k++ {
			pos := k * (total - 1) / (maxTrigrams - 1)
			add(pos)
		}
	}
	return strings.Join(parts, " ")
}

func (c *Catalog) Find(text string, limit int) ([]Object, error) {
	if limit == 0 {
		return []Object{}, nil
	}
	q := ftsQuery(text)
	if q == "" {
		return []Object{}, nil
	}
	rows, err := c.db.Query("SELECT rowid FROM objects_fts WHERE objects_fts MATCH ?", q)
	if err != nil {
		return nil, err
	}
	var matched []int64
	var maxID int64
	var rid int64
	for rows.Next() {
		if err := rows.Scan(&rid); err != nil {
			rows.Close()
			return nil, err
		}
		matched = append(matched, rid)
		if rid > maxID {
			maxID = rid
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	if len(matched) == 0 {
		return []Object{}, nil
	}

	if limit < 0 || len(matched) <= 600 {
		if len(matched) <= 600 {
			return c.fetchObjectsByRowIDs(matched, limit)
		}
		return c.query("kind IN ('payload', 'table_part') AND rowid IN (SELECT rowid FROM objects_fts WHERE objects_fts MATCH ?) ORDER BY created_at, name LIMIT ?", q, limit)
	}

	var hasBitset bool
	var bits []uint64
	var set map[int64]struct{}
	if maxID > 0 && maxID <= 4<<20 {
		hasBitset = true
		bits = make([]uint64, maxID/64+1)
		for _, id := range matched {
			if id >= 0 {
				bits[id>>6] |= 1 << uint(id&63)
			}
		}
	} else {
		set = make(map[int64]struct{}, len(matched))
		for _, id := range matched {
			set[id] = struct{}{}
		}
	}

	orows, err := c.db.Query("SELECT rowid FROM objects INDEXED BY objects_find_order WHERE kind IN ('payload', 'table_part') ORDER BY created_at, name")
	if err != nil {
		return nil, err
	}
	picked := make([]int64, 0, min(limit, len(matched)))
	for orows.Next() {
		if err := orows.Scan(&rid); err != nil {
			orows.Close()
			return nil, err
		}
		var hit bool
		if hasBitset {
			if rid >= 0 && rid <= maxID {
				hit = (bits[rid>>6] & (1 << uint(rid&63))) != 0
			}
		} else {
			_, hit = set[rid]
		}
		if hit {
			picked = append(picked, rid)
			if len(picked) >= limit {
				break
			}
		}
	}
	if err := orows.Err(); err != nil {
		orows.Close()
		return nil, err
	}
	orows.Close()
	if len(picked) == 0 {
		return []Object{}, nil
	}
	return c.fetchObjectsByRowIDs(picked, limit)
}

func (c *Catalog) fetchObjectsByRowIDs(rowids []int64, limit int) ([]Object, error) {
	if len(rowids) == 0 {
		return []Object{}, nil
	}
	var sb strings.Builder
	sb.WriteString("SELECT ")
	sb.WriteString(objectColumns)
	sb.WriteString(" FROM objects WHERE rowid IN (")
	for i := range rowids {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteByte('?')
	}
	sb.WriteString(") AND kind IN ('payload', 'table_part') ORDER BY created_at, name")
	args := make([]any, len(rowids), len(rowids)+1)
	for i, rid := range rowids {
		args[i] = rid
	}
	if limit > 0 {
		sb.WriteString(" LIMIT ?")
		args = append(args, limit)
	}
	return c.querySQL(sb.String(), args...)
}

func internMode(s string) string {
	switch s {
	case "sealed":
		return "sealed"
	case "plain":
		return "plain"
	case "sealed-dict":
		return "sealed-dict"
	case "sealed-zstd":
		return "sealed-zstd"
	default:
		return s
	}
}

func scanMemberMatches(rows *sql.Rows) ([]MemberMatch, error) {
	out := []MemberMatch{}
	var oid, ns, name, p, sha, mode string
	var off, pk, sz int64
	dest := []any{&oid, &ns, &name, &p, &off, &pk, &sz, &sha, &mode}
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		out = append(out, MemberMatch{
			ObjectID:  oid,
			Namespace: ns,
			Name:      name,
			Member: Member{
				Path:   p,
				Offset: uint64(off),
				Packed: uint64(pk),
				Size:   uint64(sz),
				SHA256: sha,
				Mode:   internMode(mode),
			},
		})
	}
	return out, rows.Err()
}

func (c *Catalog) MembersByPath(path string, limit int) ([]MemberMatch, error) {
	if path == "" || limit == 0 {
		return []MemberMatch{}, nil
	}
	q := `SELECT m.object_id, o.namespace, o.name, m.path, m.offset, m.packed, m.size, m.sha256, m.mode
		FROM members m INDEXED BY members_path
		JOIN objects o ON o.id = m.object_id
		WHERE m.path = ?
		ORDER BY m.object_id, m.path`
	var rows *sql.Rows
	var err error
	if limit > 0 {
		rows, err = c.db.Query(q+" LIMIT ?", path, limit)
	} else {
		rows, err = c.db.Query(q, path)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemberMatches(rows)
}

func (c *Catalog) FindMembers(query string, limit int) ([]MemberMatch, error) {
	if query == "" || limit == 0 || strings.ContainsRune(query, 0) {
		return []MemberMatch{}, nil
	}
	pat := "%" + likePrefix(query) + "%"
	var rows *sql.Rows
	var err error
	if utf8.RuneCountInString(query) >= 3 {
		expr := trigramQuery(query)
		q := `SELECT m.object_id, o.namespace, o.name, m.path, m.offset, m.packed, m.size, m.sha256, m.mode
			FROM members_fts f
			JOIN members m ON m.rowid = f.rowid
			JOIN objects o ON o.id = m.object_id
			WHERE members_fts MATCH ? AND m.path LIKE ? ESCAPE '\'
			ORDER BY f.rowid`
		if limit > 0 {
			rows, err = c.db.Query(q+" LIMIT ?", expr, pat, limit)
		} else {
			rows, err = c.db.Query(q, expr, pat)
		}
	} else {
		q := `SELECT m.object_id, o.namespace, o.name, m.path, m.offset, m.packed, m.size, m.sha256, m.mode
			FROM members m
			JOIN objects o ON o.id = m.object_id
			WHERE m.path LIKE ? ESCAPE '\'
			ORDER BY m.rowid`
		if limit > 0 {
			rows, err = c.db.Query(q+" LIMIT ?", pat, limit)
		} else {
			rows, err = c.db.Query(q, pat)
		}
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemberMatches(rows)
}

type querier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

func (c *Catalog) Members(objectID string) ([]Member, error) {
	var capHint int
	_ = c.db.QueryRow("SELECT file_count FROM objects WHERE id=?", objectID).Scan(&capHint)
	if capHint < 64 {
		capHint = 64
	}
	if capHint > 1<<20 {
		capHint = 1 << 20
	}
	return membersOf(c.db, objectID, capHint)
}

func membersOf(q querier, objectID string, capHint int) ([]Member, error) {
	rows, err := q.Query("SELECT path, offset, packed, size, sha256, mode FROM members INDEXED BY members_obj_offset WHERE object_id=? ORDER BY offset", objectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Member, 0, capHint)
	var p, sha, mode string
	var off, pk, sz int64
	dest := []any{&p, &off, &pk, &sz, &sha, &mode}
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		out = append(out, Member{
			Path:   p,
			Offset: uint64(off),
			Packed: uint64(pk),
			Size:   uint64(sz),
			SHA256: sha,
			Mode:   internMode(mode),
		})
	}
	return out, rows.Err()
}

func (c *Catalog) Layout(objectID, path string) (archive.Layout, bool, error) {
	var p, sha, mode, sealed string
	var off, pk, sz int64
	var block int
	var raw []byte
	var rawRuns sql.NullString
	err := c.db.QueryRow(`SELECT m.path, m.offset, m.packed, m.size, m.sha256, m.mode,
  coalesce(b.block, r.block), coalesce(b.lens, r.lens), coalesce(b.sealed_sha256, r.sealed_sha256), r.runs
FROM members m LEFT JOIN member_blocks b ON b.object_id = m.object_id AND b.path = m.path
LEFT JOIN member_runs r ON r.object_id = m.object_id AND r.path = m.path
WHERE coalesce(b.path, r.path) IS NOT NULL AND m.object_id=? AND m.path=?`,
		objectID, path).Scan(&p, &off, &pk, &sz, &sha, &mode, &block, &raw, &sealed, &rawRuns)
	if errors.Is(err, sql.ErrNoRows) {
		return archive.Layout{}, false, nil
	}
	if err != nil {
		return archive.Layout{}, false, err
	}
	lens, err := archive.LensFromBytes(raw)
	if err != nil {
		return archive.Layout{}, false, err
	}
	runs, err := parseRuns(rawRuns)
	if err != nil {
		return archive.Layout{}, false, err
	}
	m := Member{Path: p, Offset: uint64(off), Packed: uint64(pk), Size: uint64(sz), SHA256: sha, Mode: internMode(mode)}
	return layoutOf(m, block, runs, lens, sealed), true, nil
}

func (c *Catalog) Layouts(objectID string) (map[string]archive.Layout, error) {
	rows, err := c.db.Query(`SELECT m.path, m.offset, m.packed, m.size, m.sha256, m.mode,
  coalesce(b.block, r.block), coalesce(b.lens, r.lens), coalesce(b.sealed_sha256, r.sealed_sha256), r.runs
FROM members m LEFT JOIN member_blocks b ON b.object_id = m.object_id AND b.path = m.path
LEFT JOIN member_runs r ON r.object_id = m.object_id AND r.path = m.path
WHERE coalesce(b.path, r.path) IS NOT NULL AND m.object_id=?`, objectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]archive.Layout{}
	var p, sha, mode, sealed string
	var off, pk, sz int64
	var block int
	var raw []byte
	var rawRuns sql.NullString
	dest := []any{&p, &off, &pk, &sz, &sha, &mode, &block, &raw, &sealed, &rawRuns}
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		lens, err := archive.LensFromBytes(raw)
		if err != nil {
			return nil, err
		}
		runs, err := parseRuns(rawRuns)
		if err != nil {
			return nil, err
		}
		m := Member{Path: p, Offset: uint64(off), Packed: uint64(pk), Size: uint64(sz), SHA256: sha, Mode: internMode(mode)}
		out[m.Path] = layoutOf(m, block, runs, lens, sealed)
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
	rows, err := c.db.Query("SELECT kind, namespace, objects, packed, unpacked, files FROM namespace_stats WHERE objects > 0 ORDER BY kind, namespace")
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
	if err := items.Err(); err != nil {
		return nil, err
	}
	if err := c.db.QueryRow("SELECT COUNT(*) FROM segments").Scan(&s.SegmentsApplied); err != nil {
		return nil, err
	}
	return s, nil
}
