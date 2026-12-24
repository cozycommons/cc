package freezer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

func machine(t *testing.T, root, host string, now *time.Time) *Freezer {
	t.Helper()
	f, err := Open(remote.Local{Root: root}, testKeys(t), t.TempDir(), host)
	if err != nil {
		t.Fatal(err)
	}
	f.Now = func() time.Time { return *now }
	t.Cleanup(func() { f.Close() })
	return f
}

func mustSync(t *testing.T, f *Freezer) *SyncResult {
	t.Helper()
	res, err := f.Sync(ctx)
	if err != nil || res.AccessLogError != "" {
		t.Fatalf("sync = %+v, %v", res, err)
	}
	return res
}

func usage(t *testing.T, f *Freezer, unusedDays int) map[string]Usage {
	t.Helper()
	report, err := f.Usage("runs", unusedDays)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]Usage{}
	for _, u := range report.Objects {
		out[u.Name] = u
	}
	return out
}

func TestRetrievalsReachEveryMachineAndMarkUnusedObjects(t *testing.T) {
	t.Setenv(threadEnv, "thread-a")
	root, now := t.TempDir(), time.Date(2026, 1, 10, 9, 30, 0, 0, time.UTC)
	a, b := machine(t, root, "box-a", &now), machine(t, root, "box-b", &now)
	src := t.TempDir()
	for _, name := range []string{"read", "unread"} {
		write(t, filepath.Join(src, name, "clip.txt"), []byte("member of "+name))
		if _, err := a.Freeze(ctx, filepath.Join(src, name), FreezeOptions{Namespace: "runs", Name: name, Class: "cited"}); err != nil {
			t.Fatal(err)
		}
	}
	mustSync(t, b)
	now = now.AddDate(0, 0, 40)
	if _, err := a.ThawMember(ctx, "runs/read", "clip.txt", filepath.Join(t.TempDir(), "clip.txt")); err != nil {
		t.Fatal(err)
	}
	mustSync(t, a)
	mustSync(t, b)
	if got := usage(t, b, 0)["read"].Accesses; got != 0 {
		t.Fatalf("an open hour was shared: %d accesses", got)
	}
	if got := usage(t, a, 0)["read"].Accesses; got != 1 {
		t.Fatalf("own retrieval is not visible locally: %d", got)
	}

	now = now.Add(2 * time.Hour)
	mustSync(t, a)
	mustSync(t, a)
	mustSync(t, b)
	for host, f := range map[string]*Freezer{"box-a": a, "box-b": b} {
		u := usage(t, f, 0)["read"]
		if u.Accesses != 1 || u.LastBy != "thread-a" || len(u.Hosts) != 1 || u.Hosts[0] != "box-a" || u.BytesRead == 0 {
			t.Fatalf("%s sees %+v", host, u)
		}
		unused := usage(t, f, 30)
		if _, listed := unused["read"]; listed || len(unused) != 1 {
			t.Fatalf("%s lists as unused: %+v", host, unused)
		}
	}

	shared, err := filepath.Glob(filepath.Join(root, filepath.FromSlash(AccessDir), "*.jsonl"))
	if err != nil || len(shared) != 1 {
		t.Fatalf("shared logs = %v, %v", shared, err)
	}
	if strings.Contains(string(read(t, shared[0])), "clip.txt") {
		t.Fatal("the shared access log is not sealed")
	}
}

func TestInterruptedAccessUploadIsNotRepeated(t *testing.T) {
	root, now := t.TempDir(), time.Date(2026, 1, 10, 9, 30, 0, 0, time.UTC)
	f := machine(t, root, "box-a", &now)
	f.NoteAccess(Access{Via: ViaThaw, Object: "o"})
	pending := f.accessPath("pending", "20260110T09-box-a.jsonl")
	body := read(t, pending)
	now = now.Add(2 * time.Hour)
	mustSync(t, f)
	write(t, pending, body)
	mustSync(t, f)
	if events, err := f.accesses(); err != nil || len(events) != 1 {
		t.Fatalf("events = %v, %v", events, err)
	}
}

func TestUnwritableAccessLogDoesNotFailARetrieval(t *testing.T) {
	root, now := t.TempDir(), time.Date(2026, 1, 10, 9, 30, 0, 0, time.UTC)
	f := machine(t, root, "box-a", &now)
	src := filepath.Join(t.TempDir(), "clip.txt")
	write(t, src, []byte("clip"))
	if _, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "runs", Name: "one", Class: "cited"}); err != nil {
		t.Fatal(err)
	}
	write(t, f.accessPath(), []byte("a file where the log directory belongs"))
	if _, err := f.Thaw(ctx, "runs/one", t.TempDir()); err != nil {
		t.Fatal(err)
	}
}

type slowRemote struct {
	remote.Remote
	open, peak atomic.Int32
	failOn     string
	secondOnce sync.Once
	second     chan struct{}
}

func (s *slowRemote) Open(ctx context.Context, rel string) (remote.Object, error) {
	n := s.open.Add(1)
	defer s.open.Add(-1)
	for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
	}
	if s.second != nil {
		if n >= 2 {
			s.secondOnce.Do(func() { close(s.second) })
		} else {
			select {
			case <-s.second:
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(2 * time.Second):
			}
		}
	}
	if strings.HasSuffix(rel, s.failOn) && s.failOn != "" {
		return nil, os.ErrDeadlineExceeded
	}
	return s.Remote.Open(ctx, rel)
}

func TestSyncFetchesSegmentsConcurrentlyAndResumesAfterAFailure(t *testing.T) {
	root, now := t.TempDir(), time.Date(2026, 1, 10, 9, 30, 0, 0, time.UTC)
	a := machine(t, root, "box-a", &now)
	src := filepath.Join(t.TempDir(), "f")
	last := ""
	for i := range 20 {
		now = now.Add(time.Second)
		write(t, src, []byte{byte(i)})
		s, err := a.Freeze(ctx, src, FreezeOptions{Namespace: "runs", Name: "r" + string(rune('a'+i)), Class: "cited"})
		if err != nil {
			t.Fatal(err)
		}
		last = s.Segment
	}
	b := machine(t, root, "box-b", &now)
	slow := &slowRemote{Remote: b.Remote, failOn: last, second: make(chan struct{})}
	b.Remote = slow
	if _, err := b.Sync(ctx); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("sync error = %v", err)
	}
	if got := len(usage(t, b, 0)); got != 19 {
		t.Fatalf("applied before the failure = %d", got)
	}
	if peak := slow.peak.Load(); peak < 2 || peak > syncFetches+1 {
		t.Fatalf("concurrent fetches = %d", peak)
	}
	slow.failOn = ""
	if res := mustSync(t, b); res.SegmentsApplied != 1 || len(usage(t, b, 0)) != 20 {
		t.Fatalf("resume = %+v", res)
	}
}
