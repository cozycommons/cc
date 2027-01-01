package freezer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

func TestParseTTL(t *testing.T) {
	cases := []struct {
		in   string
		want time.Duration
	}{
		{"1d", 24 * time.Hour},
		{"14d", 14 * 24 * time.Hour},
		{"72h", 72 * time.Hour},
		{"30m", 30 * time.Minute},
	}
	for _, tc := range cases {
		got, err := ParseTTL(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("ParseTTL(%q) = %v, %v; want %v", tc.in, got, err, tc.want)
		}
	}
	for _, bad := range []string{"", "0d", "-7d", "0s", "-1h", "abc", "14w"} {
		if _, err := ParseTTL(bad); !errors.Is(err, ErrBadTTL) {
			t.Fatalf("ParseTTL(%q) err = %v; want ErrBadTTL", bad, err)
		}
	}
}

func TestFreezeTTLAndPruneLifecycle(t *testing.T) {
	ctx := context.Background()
	kr := testKeys(t)
	rem := remote.Local{Root: filepath.Join(t.TempDir(), "freezer")}
	f, err := Open(rem, kr, filepath.Join(t.TempDir(), "home-a"), "mini")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	now := base
	f.Now = func() time.Time { return now }

	writeFile := func(name, content string) string {
		p := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// Irreplaceable objects must reject --ttl.
	if _, err := f.Freeze(ctx, writeFile("a.txt", "precious"), FreezeOptions{
		Namespace: "backups", Name: "precious", Class: "irreplaceable", TTL: 7 * 24 * time.Hour,
	}); !errors.Is(err, ErrIrreplaceableTTL) {
		t.Fatalf("irreplaceable with ttl: got %v, want ErrIrreplaceableTTL", err)
	}

	// Freeze 1: cited with 7d TTL (will expire at day 8).
	s1, err := f.Freeze(ctx, writeFile("day1.bin", "backup-day-1"), FreezeOptions{
		Namespace: "app/backups", Name: "b-day1", Class: "cited", TTL: 7 * 24 * time.Hour,
	})
	if err != nil || s1.ExpiresAt == "" {
		t.Fatalf("freeze s1: %+v %v", s1, err)
	}

	// Freeze 2: regenerable with 30d TTL (not expired at day 8).
	s2, err := f.Freeze(ctx, writeFile("day1-long.bin", "backup-day-1-long"), FreezeOptions{
		Namespace: "app/backups", Name: "b-day1-long", Class: "regenerable", TTL: 30 * 24 * time.Hour,
	})
	if err != nil || s2.ExpiresAt == "" {
		t.Fatalf("freeze s2: %+v %v", s2, err)
	}

	// Freeze 3: permanent cited object (no TTL, never pruned).
	s3, err := f.Freeze(ctx, writeFile("perm.bin", "permanent-archive"), FreezeOptions{
		Namespace: "app/backups", Name: "b-perm", Class: "cited",
	})
	if err != nil || s3.ExpiresAt != "" {
		t.Fatalf("freeze s3: %+v %v", s3, err)
	}

	// Freeze 4: another namespace expired at day 8 (tests namespace filter).
	s4, err := f.Freeze(ctx, writeFile("other.bin", "other-ns-expired"), FreezeOptions{
		Namespace: "other/backups", Name: "o-day1", Class: "regenerable", TTL: 5 * 24 * time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Advance clock 8 days: s1 and s4 are expired; s2 and s3 are not.
	now = base.Add(8 * 24 * time.Hour)

	// Dry run scoped to app/backups sees only s1 and changes nothing.
	dry, err := f.Prune(ctx, PruneOptions{Namespace: "app/backups", Apply: false})
	if err != nil || dry.Applied || dry.Count != 1 || dry.Objects[0].ID != s1.ID {
		t.Fatalf("dry prune: %+v %v", dry, err)
	}
	if _, err := rem.Stat(ctx, s1.RemotePath); err != nil {
		t.Fatalf("dry prune removed remote file: %v", err)
	}

	// Apply prune on app/backups deletes s1 remote blob + tombstones catalog, leaving s2, s3, s4 intact.
	applied, err := f.Prune(ctx, PruneOptions{Namespace: "app/backups", Apply: true})
	if err != nil || !applied.Applied || applied.Count != 1 || applied.Objects[0].ID != s1.ID || applied.Segment == "" {
		t.Fatalf("apply prune: %+v %v", applied, err)
	}
	if _, err := rem.Stat(ctx, s1.RemotePath); !errors.Is(err, remote.ErrNotFound) {
		t.Fatalf("s1 remote still exists: %v", err)
	}
	if _, err := rem.Stat(ctx, s2.RemotePath); err != nil {
		t.Fatalf("s2 remote missing: %v", err)
	}
	if _, err := rem.Stat(ctx, s4.RemotePath); err != nil {
		t.Fatalf("s4 remote missing: %v", err)
	}
	remaining, err := f.Catalog.List("app/backups")
	if err != nil || len(remaining) != 2 {
		t.Fatalf("remaining app/backups = %d %v", len(remaining), err)
	}

	// A second peer machine syncing the catalog receives the delete tombstone cleanly.
	peer, err := Open(rem, kr, filepath.Join(t.TempDir(), "home-b"), "air")
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	if _, err := peer.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	peerObjs, err := peer.Catalog.List("app/backups")
	if err != nil || len(peerObjs) != 2 {
		t.Fatalf("peer remaining = %d %v", len(peerObjs), err)
	}
	if got, err := peer.Catalog.Object(s1.ID); err != nil || got != nil {
		t.Fatalf("peer still sees pruned object %s: %+v %v", s1.ID, got, err)
	}
	stats, err := peer.Catalog.Stats()
	if err != nil {
		t.Fatal(err)
	}
	for _, ns := range stats.Namespaces {
		if ns.Namespace == "app/backups" && ns.Objects != 2 {
			t.Fatalf("peer namespace_stats objects = %d, want 2", ns.Objects)
		}
	}

	// Re-using the pruned name succeeds cleanly.
	reused, err := f.Freeze(ctx, writeFile("day9.bin", "backup-day-9-fresh"), FreezeOptions{
		Namespace: "app/backups", Name: "b-day1", Class: "cited", TTL: 7 * 24 * time.Hour,
	})
	if err != nil || reused.Status != "stored" {
		t.Fatalf("re-freeze pruned name: %+v %v", reused, err)
	}
}

func TestRetentionDedupe(t *testing.T) {
	f := open(t, t.TempDir(), testKeys(t))
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	f.Now = func() time.Time { return now }
	src := filepath.Join(t.TempDir(), "data")
	write(t, src, []byte("duplicate"))
	freeze := func(name, class string, ttl time.Duration) (*Summary, error) {
		return f.Freeze(ctx, src, FreezeOptions{Namespace: "samples", Name: name, Class: class, TTL: ttl})
	}
	short, err := freeze("short", "cited", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		class string
		ttl   time.Duration
	}{{"cited", 0}, {"cited", 2 * time.Hour}, {"regenerable", time.Hour}, {"irreplaceable", 0}} {
		if _, err := freeze("short", tc.class, tc.ttl); !errors.Is(err, ErrConflict) {
			t.Fatalf("name conflict %+v: %v", tc, err)
		}
	}
	now = now.Add(30 * time.Minute)
	long, err := freeze("long", "cited", time.Hour)
	if err != nil || long.Status != "stored" || long.ID == short.ID {
		t.Fatalf("remaining ttl: %+v %v", long, err)
	}
	if dup, err := freeze("copy", "cited", 45*time.Minute); err != nil || dup.ID != long.ID || dup.Status != "deduplicated" {
		t.Fatalf("compatible match: %+v %v", dup, err)
	}
	for _, class := range []string{"cited", "irreplaceable"} {
		perm, err := freeze(class, class, 0)
		if err != nil || perm.Status != "stored" || perm.ExpiresAt != "" {
			t.Fatalf("permanent: %+v %v", perm, err)
		}
		if dup, err := freeze(class+"-copy", class, 0); err != nil || dup.ID != perm.ID {
			t.Fatalf("duplicate: %+v %v", dup, err)
		}
	}
}

type pruneRemote struct {
	remote.Local
	failVerify bool
	failDelete bool
	cancel     context.CancelFunc
	calls      int
}

func (r *pruneRemote) Stat(ctx context.Context, rel string) (remote.Info, error) {
	info, err := r.Local.Stat(ctx, rel)
	if err == nil && r.failVerify && strings.HasPrefix(rel, Segments+"/") {
		info.SHA256 = ""
	}
	return info, err
}

func (r *pruneRemote) DeleteVerified(ctx context.Context, rel string, size int64, sha string) (bool, error) {
	r.calls++
	if r.failDelete {
		return false, errors.New("transient failure")
	}
	removed, err := r.Local.DeleteVerified(ctx, rel, size, sha)
	if r.cancel != nil {
		r.cancel()
	}
	return removed, err
}

func TestTombstoneFirstAndRetryAfterRestart(t *testing.T) {
	root := t.TempDir()
	f := open(t, root, testKeys(t))
	r := &pruneRemote{Local: remote.Local{Root: root}}
	f.Remote = r
	now := time.Now()
	f.Now = func() time.Time { return now }
	src := filepath.Join(t.TempDir(), "data")
	write(t, src, []byte("retry"))
	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "samples/daily", Name: "one", Class: "cited", TTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Hour)
	opts := PruneOptions{Apply: true, Namespace: "samples"}
	r.failVerify = true
	if _, err := f.Prune(ctx, opts); !errors.Is(err, ErrMismatch) || r.calls != 0 {
		t.Fatalf("unverified tombstone: %v deletes=%d", err, r.calls)
	}
	if got, err := f.Catalog.Object(s.ID); got == nil || err != nil {
		t.Fatalf("local object: %v %v", got, err)
	}
	segs, err := r.List(ctx, Segments)
	if err != nil || len(segs) != 2 {
		t.Fatalf("segments: %v %v", segs, err)
	}
	for _, seg := range segs {
		if !keys.IsSealed(read(t, filepath.Join(root, seg.Path))) {
			t.Fatal("unsealed segment")
		}
	}
	r.failVerify = false
	r.failDelete = true
	res, err := f.Prune(ctx, opts)
	if err == nil || r.calls != 1 || res.PendingBytes != s.Packed || res.ReclaimedBytes != 0 || len(res.Errors) != 1 || res.Errors[0].ID != s.ID {
		t.Fatalf("failed deletion: %+v %v", res, err)
	}
	if got, err := f.Catalog.Object(s.ID); got != nil || err != nil {
		t.Fatalf("still live: %v %v", got, err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(r, f.Keys, f.Home, f.Host)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	reopened.Now = f.Now
	if q, err := reopened.Catalog.PendingGC(); err != nil || len(q) != 1 || q[0].LastError != "transient failure" {
		t.Fatalf("pending: %v %v", q, err)
	}
	r.failDelete = false
	for _, other := range []PruneOptions{{Apply: true, Namespace: "other"}, {Namespace: "samples"}} {
		if _, err := reopened.Prune(ctx, other); err != nil || r.calls != 1 {
			t.Fatalf("unexpected retry: %v %d", err, r.calls)
		}
	}
	res, err = reopened.Prune(ctx, opts)
	if err != nil || r.calls != 2 || res.Count != 0 || res.ReclaimedBytes != s.Packed || res.PendingBytes != 0 || res.Segment != "" {
		t.Fatalf("retry: %+v %v", res, err)
	}
	if _, err := r.Stat(ctx, s.RemotePath); !errors.Is(err, remote.ErrNotFound) {
		t.Fatalf("remote remains: %v", err)
	}
	if q, err := reopened.Catalog.PendingGC(); err != nil || len(q) != 0 {
		t.Fatalf("queue remains: %v %v", q, err)
	}
}

func TestPruneProtectionAndGrace(t *testing.T) {
	f := open(t, t.TempDir(), testKeys(t))
	now := time.Now()
	f.Now = func() time.Time { return now }
	freeze := func(name string) *Summary {
		src := filepath.Join(t.TempDir(), "data")
		write(t, src, []byte(name))
		s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "samples", Name: name, Class: "cited", TTL: time.Hour})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	published, shared, delayed, late := freeze("published"), freeze("shared"), freeze("delayed"), freeze("late")
	if err := f.Catalog.SetState(catalog.LibraryKey(published.ID), "lib"); err != nil {
		t.Fatal(err)
	}
	addDict := func(s *Summary) {
		_, err := f.WriteSegment(ctx, []catalog.Record{{Op: "object", Kind: "dict", ID: "dict-" + s.ID, Namespace: "dict", Name: s.Name, RemotePath: s.RemotePath, SHA256: s.SHA256, Packed: s.Packed}})
		if err != nil {
			t.Fatal(err)
		}
	}
	addDict(shared)
	now = now.Add(time.Hour)
	res, err := f.Prune(ctx, PruneOptions{Apply: true, GCGrace: time.Hour})
	if err != nil || res.Count != 3 || res.ExpiredBytes != shared.Packed+delayed.Packed+late.Packed || res.PendingBytes != delayed.Packed+late.Packed || res.ReclaimedBytes != 0 {
		t.Fatalf("grace: %+v %v", res, err)
	}
	addDict(late)
	if res, err := f.Prune(ctx, PruneOptions{Apply: true}); err != nil || res.ReclaimedBytes != 0 {
		t.Fatalf("grace lost: %+v %v", res, err)
	}
	now = now.Add(time.Hour)
	if res, err := f.Prune(ctx, PruneOptions{Apply: true}); err != nil || res.ReclaimedBytes != delayed.Packed {
		t.Fatalf("delayed: %+v %v", res, err)
	}
	if got, err := f.Catalog.Object(published.ID); err != nil || got == nil {
		t.Fatalf("publication lost: %v %v", got, err)
	}
	for _, s := range []*Summary{published, shared, late} {
		if _, err := f.Remote.Stat(ctx, s.RemotePath); err != nil {
			t.Fatalf("lost %s: %v", s.Name, err)
		}
	}
}

func TestRejectUnsealedDelete(t *testing.T) {
	f := open(t, t.TempDir(), testKeys(t))
	raw, err := catalog.EncodeSegment([]catalog.Record{{
		Op: "delete", ID: "one", SHA256: strings.Repeat("a", 64), RemotePath: SealedPath(strings.Repeat("a", 64)),
		Packed: 10, ExpiresAt: "2027-01-01T00:00:00Z", DeletedAt: "2027-01-02T00:00:00Z",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.applySealedSegment("unsafe.jsonl", raw); !errors.Is(err, catalog.ErrBadSegment) {
		t.Fatalf("unsealed delete: %v", err)
	}
}

func TestPruneCancellationLeavesRemainingQueue(t *testing.T) {
	root := t.TempDir()
	f := open(t, root, testKeys(t))
	now := time.Now()
	f.Now = func() time.Time { return now }
	for _, name := range []string{"one", "two"} {
		src := filepath.Join(t.TempDir(), "file")
		write(t, src, []byte(name))
		if _, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "samples", Name: name, Class: "cited", TTL: time.Hour}); err != nil {
			t.Fatal(err)
		}
	}
	now = now.Add(time.Hour)
	run, cancel := context.WithCancel(ctx)
	defer cancel()
	r := &pruneRemote{Local: remote.Local{Root: root}, cancel: cancel}
	f.Remote = r
	res, err := f.Prune(run, PruneOptions{Apply: true})
	if !errors.Is(err, context.Canceled) || r.calls != 1 {
		t.Fatalf("cancel: %v calls=%d", err, r.calls)
	}
	if q, err := f.Catalog.PendingGC(); err != nil || len(q) != 1 || res.PendingBytes != q[0].Packed || q[0].LastError != "" {
		t.Fatalf("queue: %v %v report: %+v", q, err, res)
	}
}
