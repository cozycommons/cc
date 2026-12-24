package catalog

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func expiryRecord(r *Record) Record {
	r.Meta = json.RawMessage(`{"fridge":{"class":"cited","expires_at":"2027-01-01T00:00:00Z"}}`)
	return Record{Op: "delete", ID: r.ID, SHA256: r.SHA256, RemotePath: r.RemotePath, Namespace: r.Namespace, Packed: r.Packed, ExpiresAt: "2027-01-01T00:00:00Z", DeletedAt: "2027-01-02T00:00:00Z"}
}

func retentionCatalog(t *testing.T) *Catalog {
	t.Helper()
	c, err := Open(filepath.Join(t.TempDir(), "catalog.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestRejectUnsafeDelete(t *testing.T) {
	for name, edit := range map[string]func(*Record, *Record){
		"permanent": func(o, d *Record) { o.Meta = json.RawMessage(`{"fridge":{"class":"cited"}}`) },
		"class": func(o, d *Record) {
			o.Meta = json.RawMessage(strings.Replace(string(o.Meta), "cited", "irreplaceable", 1))
		},
		"tag":              func(o, d *Record) { o.Tags = []string{"irreplaceable"} },
		"sha":              func(o, d *Record) { d.SHA256 = strings.Repeat("f", 64) },
		"path":             func(o, d *Record) { d.RemotePath = "different" },
		"future":           func(o, d *Record) { d.DeletedAt = o.CreatedAt },
		"wrong expiry":     func(o, d *Record) { d.ExpiresAt = o.CreatedAt },
		"missing metadata": func(o, d *Record) { *d = Record{Op: "delete", ID: o.ID} },
	} {
		t.Run(name, func(t *testing.T) {
			c := retentionCatalog(t)
			o := makeBatchSegmentRecords(88, 1, 1)[0]
			d := expiryRecord(&o)
			edit(&o, &d)
			if err := c.ApplySegment("object", []Record{o}); err != nil {
				t.Fatal(err)
			}
			if err := c.ApplySegment("delete", []Record{d}); !errors.Is(err, ErrBadSegment) {
				t.Fatalf("delete: %v", err)
			}
			if got, err := c.Object(o.ID); err != nil || got == nil {
				t.Fatalf("lost object: %v %v", got, err)
			}
			if pending, err := c.PendingGC(); err != nil || len(pending) != 0 {
				t.Fatalf("queue: %v %v", pending, err)
			}
		})
	}
}

func TestTombstoneBeforeObject(t *testing.T) {
	c := retentionCatalog(t)
	o := makeBatchSegmentRecords(53, 1, 1)[0]
	d := expiryRecord(&o)
	if err := c.ApplySegment("delete", []Record{d}); err != nil {
		t.Fatal(err)
	}
	if q, err := c.PendingGC(); err != nil || len(q) != 0 {
		t.Fatalf("collection before validation: %v %v", q, err)
	}
	if err := c.ApplySegment("late", []Record{o, {Op: "item", ObjectID: o.ID, Kind: "sample"}}); err != nil {
		t.Fatal(err)
	}
	if got, err := c.Object(o.ID); err != nil || got != nil {
		t.Fatalf("resurrected: %v %v", got, err)
	}
	if stats, err := c.Stats(); err != nil || len(stats.Namespaces) != 0 || len(stats.Items) != 0 {
		t.Fatalf("stats: %v %v", stats, err)
	}
	if q, err := c.PendingGC(); err != nil || len(q) != 1 || q[0].ID != o.ID {
		t.Fatalf("queue: %v %v", q, err)
	}
}

func TestNonCanonicalDeleteNeverQueues(t *testing.T) {
	c := retentionCatalog(t)
	o := makeBatchSegmentRecords(1, 1, 1)[0]
	o.RemotePath = "_sealed/zz/" + o.SHA256 + ".cold"
	d := expiryRecord(&o)
	if err := c.ApplySegment("delete", []Record{o, d}); err != nil {
		t.Fatal(err)
	}
	if q, err := c.PendingGC(); err != nil || len(q) != 0 {
		t.Fatalf("queue: %v %v", q, err)
	}
}

func TestRetentionAcrossSnapshots(t *testing.T) {
	for _, version := range []string{"legacy", "v3", "merged"} {
		t.Run(version, func(t *testing.T) {
			local, snap := retentionCatalog(t), retentionCatalog(t)
			recs := makeBatchSegmentRecords(42, 2, 1)
			d := expiryRecord(&recs[0])
			if version != "v3" {
				if err := local.ApplySegment("first", []Record{recs[0], d}); err != nil {
					t.Fatal(err)
				}
				if err := local.FinishGC(d.RemotePath, errors.New("offline")); err != nil {
					t.Fatal(err)
				}
			}
			if version == "legacy" {
				if err := snap.ApplySegment("first", recs); err != nil {
					t.Fatal(err)
				}
				if _, err := snap.db.Exec("DROP TABLE tombstones; DROP TABLE tombstone_payloads; DROP TABLE pending_gc; DROP TABLE gc_scope; PRAGMA user_version=2"); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := snap.ApplySegment("first", []Record{recs[0], d, recs[1]}); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := snap.db.Exec("INSERT INTO segments VALUES('more')"); err != nil {
				t.Fatal(err)
			}
			if err := snap.Close(); err != nil {
				t.Fatal(err)
			}
			if ok, err := local.ReplaceFromSnapshot(snap.path); !ok || err != nil {
				t.Fatalf("replace: %t %v", ok, err)
			}
			if err := local.ApplySegment("late", recs[:1]); err != nil {
				t.Fatal(err)
			}
			if got, err := local.Object(d.ID); err != nil || got != nil {
				t.Fatalf("resurrected: %v %v", got, err)
			}
			if q, err := local.PendingGC(); err != nil || len(q) != 1 || q[0].RemotePath != d.RemotePath || version != "v3" && q[0].LastError != "offline" {
				t.Fatalf("queue: %v %v", q, err)
			}
			if got, err := local.Object(recs[1].ID); err != nil || got == nil {
				t.Fatalf("survivor: %v %v", got, err)
			}
		})
	}
}

func TestRejectUnsafeLateObject(t *testing.T) {
	for name, edit := range map[string]func(*Record){
		"permanent": func(o *Record) { o.Meta = json.RawMessage(`{"fridge":{"class":"cited"}}`) },
		"class": func(o *Record) {
			o.Meta = json.RawMessage(strings.Replace(string(o.Meta), "cited", "irreplaceable", 1))
		},
		"tag":    func(o *Record) { o.Tags = []string{"irreplaceable"} },
		"kind":   func(o *Record) { o.Kind = "dict" },
		"expiry": func(o *Record) { o.Meta = json.RawMessage(strings.Replace(string(o.Meta), "2027", "2028", 1)) },
		"sha":    func(o *Record) { o.SHA256 = strings.Repeat("f", 64) },
		"path":   func(o *Record) { o.RemotePath = "changed" },
		"packed": func(o *Record) { o.Packed++ },
	} {
		t.Run(name, func(t *testing.T) {
			c := retentionCatalog(t)
			o := makeBatchSegmentRecords(86, 1, 1)[0]
			d := expiryRecord(&o)
			if err := c.ApplySegment("first", []Record{d}); err != nil {
				t.Fatal(err)
			}
			edit(&o)
			if err := c.ApplySegment("late", []Record{o}); !errors.Is(err, ErrBadSegment) {
				t.Fatalf("unsafe late object accepted: %v", err)
			}
			if seen, err := c.AppliedSegments(); err != nil || seen["late"] {
				t.Fatalf("segment committed: %v %v", seen, err)
			}
			if q, err := c.PendingGC(); err != nil || len(q) != 0 {
				t.Fatalf("queued before validation: %v %v", q, err)
			}
		})
	}
}

func TestTombstoneChecksSizeAfterGC(t *testing.T) {
	c := retentionCatalog(t)
	o := makeBatchSegmentRecords(88, 1, 1)[0]
	d := expiryRecord(&o)
	if err := c.ApplySegment("first", []Record{o, d}); err != nil {
		t.Fatal(err)
	}
	if err := c.FinishGC(o.RemotePath, nil); err != nil {
		t.Fatal(err)
	}
	o.Packed++
	if err := c.ApplySegment("late", []Record{o}); !errors.Is(err, ErrBadSegment) {
		t.Fatalf("wrong packed size: %v", err)
	}
}

func TestSnapshotRejectsProtectedTombstone(t *testing.T) {
	for _, source := range []string{"snapshot", "local"} {
		t.Run(source, func(t *testing.T) {
			local, snap := retentionCatalog(t), retentionCatalog(t)
			o := makeBatchSegmentRecords(70, 1, 1)[0]
			d := expiryRecord(&o)
			o.Tags = []string{"irreplaceable"}
			localRecord, snapRecord := d, o
			if source == "local" {
				localRecord, snapRecord = o, d
			}
			if err := local.ApplySegment("first", []Record{localRecord}); err != nil {
				t.Fatal(err)
			}
			if err := snap.ApplySegment("first", []Record{snapRecord}); err != nil {
				t.Fatal(err)
			}
			if err := snap.ApplySegment("more", nil); err != nil {
				t.Fatal(err)
			}
			if err := snap.Close(); err != nil {
				t.Fatal(err)
			}
			if replaced, err := local.ReplaceFromSnapshot(snap.path); replaced || !errors.Is(err, ErrBadSegment) {
				t.Fatalf("replace = %t, %v", replaced, err)
			}
			if got, err := local.Object(o.ID); err != nil || (got != nil) != (source == "local") {
				t.Fatalf("rolled back object: %v %v", got, err)
			}
			if seen, err := local.AppliedSegments(); err != nil || seen["more"] {
				t.Fatalf("snapshot committed: %v %v", seen, err)
			}
			if q, err := local.PendingGC(); err != nil || len(q) != 0 {
				t.Fatalf("pending after rollback: %v %v", q, err)
			}
		})
	}
}

func TestDeferredTombstoneMatchesSnapshot(t *testing.T) {
	local, snap := retentionCatalog(t), retentionCatalog(t)
	o := makeBatchSegmentRecords(99, 1, 1)[0]
	d := expiryRecord(&o)
	d.EligibleAt = "2027-01-10T00:00:00Z"
	if err := local.ApplySegment("first", []Record{d}); err != nil {
		t.Fatal(err)
	}
	if err := snap.ApplySegment("first", []Record{o}); err != nil {
		t.Fatal(err)
	}
	if err := snap.ApplySegment("more", nil); err != nil {
		t.Fatal(err)
	}
	if err := snap.Close(); err != nil {
		t.Fatal(err)
	}
	if ok, err := local.ReplaceFromSnapshot(snap.path); !ok || err != nil {
		t.Fatalf("replace = %v, %v", ok, err)
	}
	if q, err := local.PendingGC(); err != nil || len(q) != 1 || q[0].EligibleAt != d.EligibleAt {
		t.Fatalf("pending: %v %v", q, err)
	}
	if got, err := local.Object(o.ID); err != nil || got != nil {
		t.Fatalf("resurrected: %v %v", got, err)
	}
}
