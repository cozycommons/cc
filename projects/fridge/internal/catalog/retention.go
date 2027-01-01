package catalog

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
)

// A non-null deadline holds collection until the matching object has been validated.
const payloadSchema = `
CREATE TABLE IF NOT EXISTS tombstone_payloads(
 object_id TEXT PRIMARY KEY,
 packed INTEGER NOT NULL,
 deferred_until TEXT
);
`

const retentionSchema = payloadSchema + `
CREATE INDEX IF NOT EXISTS objects_expiring ON objects(namespace,created_at,name)
 WHERE kind='payload' AND instr(meta,'"expires_at"')>0;
CREATE TABLE IF NOT EXISTS tombstones(
 object_id TEXT PRIMARY KEY,
 object_sha256 TEXT NOT NULL,
 remote_path TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 deleted_at TEXT NOT NULL,
 segment TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tombstones_path ON tombstones(remote_path);
CREATE TABLE IF NOT EXISTS pending_gc(
 remote_path TEXT PRIMARY KEY,
 sha256 TEXT NOT NULL,
 packed INTEGER NOT NULL,
 eligible_at TEXT NOT NULL,
 last_error TEXT
);
CREATE TABLE IF NOT EXISTS gc_scope(
 remote_path TEXT PRIMARY KEY,
 object_id TEXT NOT NULL,
 namespace TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS clear_gc_scope AFTER DELETE ON pending_gc BEGIN
 DELETE FROM gc_scope WHERE remote_path=old.remote_path;
END;
`

func (c *Catalog) needsRetentionMerge() (bool, error) {
	var pending, deleted bool
	if err := c.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM main.pending_gc),
  EXISTS(SELECT 1 FROM main.tombstones)`).Scan(&pending, &deleted); err != nil {
		return false, err
	}
	if pending {
		return true, nil
	}
	var modern bool
	if err := c.db.QueryRow("SELECT EXISTS(SELECT 1 FROM snap.sqlite_master WHERE type='table' AND name='tombstones')").Scan(&modern); err != nil {
		return false, err
	}
	if !modern {
		return deleted, nil
	}
	var missing bool
	err := c.db.QueryRow(`SELECT EXISTS(
   SELECT 1 FROM main.tombstones t WHERE NOT EXISTS(
    SELECT 1 FROM snap.tombstones s WHERE s.object_id=t.object_id AND s.object_sha256=t.object_sha256))
  OR EXISTS(SELECT 1 FROM snap.tombstones t JOIN main.objects o ON o.id=t.object_id)
  OR EXISTS(SELECT 1 FROM snap.tombstones t JOIN snap.objects o ON o.id=t.object_id)`).Scan(&missing)
	return missing, err
}

func LibraryKey(id string) string { return "library:" + id }

func (o Object) Retention() (class, expiresAt string) {
	var env struct {
		Fridge struct {
			Class     string `json:"class"`
			ExpiresAt string `json:"expires_at"`
		} `json:"fridge"`
	}
	if json.Unmarshal(o.Meta, &env) != nil {
		return "", ""
	}
	if slices.Contains(o.Tags, "irreplaceable") {
		return "irreplaceable", env.Fridge.ExpiresAt
	}
	return env.Fridge.Class, env.Fridge.ExpiresAt
}

func (o Object) ExpiredAt(at time.Time) (string, bool) {
	class, expiry := o.Retention()
	exp, err := time.Parse(time.RFC3339Nano, expiry)
	return expiry, o.Kind == "payload" && (class == "cited" || class == "regenerable") && err == nil && !exp.After(at)
}

func SealedPayload(rel, sha string) bool {
	return len(sha) == 64 && isLowerHex(sha) && rel == "_sealed/"+sha[:2]+"/"+sha+".cold"
}

func validateDeleteTarget(d Record, o Object) error {
	deleted, err := time.Parse(time.RFC3339Nano, d.DeletedAt)
	expiry, expired := o.ExpiredAt(deleted)
	if err != nil || !expired || expiry != d.ExpiresAt || o.SHA256 != d.SHA256 ||
		o.RemotePath != d.RemotePath || (d.Packed != 0 && d.Packed != o.Packed) {
		return fmt.Errorf("%w: delete does not match an expired payload", ErrBadSegment)
	}
	return nil
}

func matchTombstone(tx *sql.Tx, o Object) (bool, error) {
	d := Record{ID: o.ID, Namespace: o.Namespace}
	var deferred sql.NullString
	err := tx.QueryRow(`SELECT t.object_sha256,t.remote_path,t.expires_at,t.deleted_at,
  coalesce(p.packed,g.packed,0),p.deferred_until
  FROM tombstones t LEFT JOIN tombstone_payloads p USING(object_id)
  LEFT JOIN pending_gc g ON g.remote_path=t.remote_path WHERE t.object_id=?`, o.ID).
		Scan(&d.SHA256, &d.RemotePath, &d.ExpiresAt, &d.DeletedAt, &d.Packed, &deferred)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := validateDeleteTarget(d, o); err != nil {
		return false, err
	}
	if deferred.Valid {
		d.Packed, d.EligibleAt = o.Packed, deferred.String
		if _, err := tx.Exec("UPDATE tombstone_payloads SET packed=?,deferred_until=NULL WHERE object_id=?", o.Packed, o.ID); err != nil {
			return false, err
		}
		if err := queuePayload(tx, d); err != nil {
			return false, err
		}
	}
	return true, nil
}

func validateSnapshotObjects(tx *sql.Tx) error {
	rows, err := tx.Query(`SELECT o.id,o.kind,o.namespace,o.sha256,o.remote_path,o.packed,o.tags,o.meta
  FROM tombstones t JOIN objects o ON o.id=t.object_id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var o Object
		var tags, meta []byte
		if err := rows.Scan(&o.ID, &o.Kind, &o.Namespace, &o.SHA256, &o.RemotePath, &o.Packed, &tags, &meta); err != nil {
			return err
		}
		o.Meta = meta
		if err := json.Unmarshal(tags, &o.Tags); err != nil {
			return ErrBadSegment
		}
		if _, err := matchTombstone(tx, o); err != nil {
			return err
		}
	}
	return rows.Err()
}

func (b *applyBatcher) applyDelete(segment string, r Record) error {
	if r.DeletedAt == "" {
		r.DeletedAt = r.CreatedAt
	}
	deleted, err := time.Parse(time.RFC3339Nano, r.DeletedAt)
	exp, expErr := time.Parse(time.RFC3339Nano, r.ExpiresAt)
	if r.ID == "" || r.SHA256 == "" || r.RemotePath == "" || err != nil || expErr != nil || deleted.Before(exp) || r.Packed < 0 {
		return fmt.Errorf("%w: invalid delete metadata", ErrBadSegment)
	}
	if r.EligibleAt == "" {
		r.EligibleAt = r.DeletedAt
	}
	eligible, err := time.Parse(time.RFC3339Nano, r.EligibleAt)
	if err != nil || eligible.Before(deleted) {
		return fmt.Errorf("%w: invalid GC deadline", ErrBadSegment)
	}

	var o Object
	var rowid int64
	var tags, meta []byte
	tx := b.tx
	err = tx.QueryRow("SELECT rowid, kind, namespace, packed, unpacked, file_count, sha256, remote_path, tags, meta FROM objects WHERE id=?", r.ID).
		Scan(&rowid, &o.Kind, &o.Namespace, &o.Packed, &o.Unpacked, &o.FileCount, &o.SHA256, &o.RemotePath, &tags, &meta)
	present := err == nil
	if present {
		o.Meta = meta
		if err := json.Unmarshal(tags, &o.Tags); err != nil {
			return ErrBadSegment
		}
		if err := validateDeleteTarget(r, o); err != nil {
			return err
		}
		r.Packed, r.Namespace = o.Packed, o.Namespace
		for _, q := range []string{
			"DELETE FROM objects WHERE id=?",
			"DELETE FROM members WHERE object_id=?",
			"DELETE FROM member_blocks WHERE object_id=?",
			"DELETE FROM member_runs WHERE object_id=?",
			"DELETE FROM items WHERE object_id=?",
		} {
			if _, err := tx.Exec(q, r.ID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec("DELETE FROM objects_fts WHERE rowid=?", rowid); err != nil {
			return err
		}
		key := statsKey{kind: o.Kind, namespace: o.Namespace}
		d := b.stats[key]
		d.objects--
		d.packed -= o.Packed
		d.unpacked -= o.Unpacked
		d.files -= o.FileCount
		b.stats[key] = d
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	result, err := tx.Exec("INSERT OR IGNORE INTO tombstones VALUES(?,?,?,?,?,?)", r.ID, r.SHA256, r.RemotePath, r.ExpiresAt, r.DeletedAt, segment)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return nil
	}
	var deferred any
	if !present {
		deferred = r.EligibleAt
	}
	if _, err := tx.Exec("INSERT INTO tombstone_payloads VALUES(?,?,?)", r.ID, r.Packed, deferred); err != nil {
		return err
	}
	if !present {
		return nil
	}
	return queuePayload(tx, r)
}

func queuePayload(tx *sql.Tx, r Record) error {
	if !SealedPayload(r.RemotePath, r.SHA256) || r.Packed == 0 {
		return nil
	}
	result, err := tx.Exec(`INSERT OR IGNORE INTO pending_gc(remote_path,sha256,packed,eligible_at)
 SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM objects WHERE remote_path=? AND id<>?)`, r.RemotePath, r.SHA256, r.Packed, r.EligibleAt, r.RemotePath, r.ID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return nil
	}
	_, err = tx.Exec("INSERT OR REPLACE INTO gc_scope VALUES(?,?,?)", r.RemotePath, r.ID, r.Namespace)
	return err
}

type Garbage struct {
	RemotePath, SHA256, EligibleAt, ID, Namespace, LastError string
	Packed                                                   int64
}

func (c *Catalog) PendingGC() ([]Garbage, error) {
	rows, err := c.db.Query(`SELECT p.remote_path, p.sha256, p.packed, p.eligible_at, coalesce(p.last_error,''),
   coalesce(s.object_id,''), coalesce(s.namespace,'')
  FROM pending_gc p LEFT JOIN gc_scope s USING(remote_path)
  WHERE EXISTS (SELECT 1 FROM tombstones t JOIN segments ON segments.name=t.segment
   WHERE t.remote_path=p.remote_path AND t.object_sha256=p.sha256)
  ORDER BY p.remote_path`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []Garbage
	for rows.Next() {
		var g Garbage
		if err := rows.Scan(&g.RemotePath, &g.SHA256, &g.Packed, &g.EligibleAt, &g.LastError, &g.ID, &g.Namespace); err != nil {
			return nil, err
		}
		result = append(result, g)
	}
	return result, rows.Err()
}

func (c *Catalog) CountRemotePath(rel string) (int, error) {
	var n int
	err := c.db.QueryRow("SELECT count(*) FROM objects INDEXED BY objects_remote_path WHERE remote_path=?", rel).Scan(&n)
	return n, err
}

func (c *Catalog) PublishedPath(rel string) (bool, error) {
	var published bool
	err := c.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM tombstones t JOIN state s ON s.key=?||t.object_id WHERE t.remote_path=?)`, LibraryKey(""), rel).Scan(&published)
	return published, err
}

func (c *Catalog) FinishGC(rel string, failure error) error {
	if failure != nil {
		_, err := c.db.Exec("UPDATE pending_gc SET last_error=? WHERE remote_path=?", failure.Error(), rel)
		return err
	}
	_, err := c.db.Exec("DELETE FROM pending_gc WHERE remote_path=?", rel)
	return err
}

func (c *Catalog) Expiring(namespace string) ([]Object, error) {
	where := `kind='payload' AND instr(meta,'"expires_at"')>0 AND NOT EXISTS(SELECT 1 FROM state WHERE key=?||o.id)`
	args := []any{LibraryKey("")}
	if namespace != "" {
		where += " AND (namespace=? OR (namespace>=? AND namespace<?))"
		args = append(args, namespace, namespace+"/", namespace+"0")
	}
	return c.query(where+" ORDER BY namespace,created_at,name", args...)
}
