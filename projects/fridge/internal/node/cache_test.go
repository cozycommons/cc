package node

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

const testItem = "0123456789abcdef0123456789abcdef"

type fakeCache struct {
	mu        sync.Mutex
	data      []byte
	total     int64
	want      string
	ranges    []string
	failNext  int
	state     string
	completed []string
	failed    []string
	beatMu    sync.Mutex
	beats     []string
	tasks     []map[string]any
}

var contentRange = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)

func (c *fakeCache) serve(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/fridge/node/tasks/") && strings.HasSuffix(r.URL.Path, "/heartbeat") {
		body, _ := io.ReadAll(r.Body)
		c.beatMu.Lock()
		c.beats = append(c.beats, string(bytes.TrimSpace(body)))
		c.beatMu.Unlock()
		writeJSON(w, map[string]any{"state": "running"})
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer fnode_cache_token_0000000000" {
		w.WriteHeader(401)
		return
	}
	switch {
	case r.Method == http.MethodPut && r.URL.Path == "/fridge/node/cache/"+testItem:
		c.put(w, r)
	case r.URL.Path == "/fridge/node/tasks/claim":
		if len(c.tasks) == 0 {
			w.WriteHeader(204)
			return
		}
		writeJSON(w, c.tasks[0])
		c.tasks = c.tasks[1:]
	case r.URL.Path == "/fridge/node/heartbeat":
		writeJSON(w, map[string]any{"server_time": time.Now().UTC()})
	case strings.HasSuffix(r.URL.Path, "/complete"):
		body, _ := io.ReadAll(r.Body)
		c.completed = append(c.completed, string(bytes.TrimSpace(body)))
		writeJSON(w, map[string]any{"state": "done"})
	case strings.HasSuffix(r.URL.Path, "/fail"):
		body, _ := io.ReadAll(r.Body)
		c.failed = append(c.failed, string(bytes.TrimSpace(body)))
		writeJSON(w, map[string]any{"state": "queued"})
	default:
		w.WriteHeader(404)
	}
}

func (c *fakeCache) put(w http.ResponseWriter, r *http.Request) {
	cr := r.Header.Get("Content-Range")
	c.ranges = append(c.ranges, cr)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return
	}
	if c.failNext > 0 {
		c.failNext--
		w.WriteHeader(503)
		return
	}
	m := contentRange.FindStringSubmatch(cr)
	if m == nil {
		w.WriteHeader(422)
		return
	}
	start, _ := strconv.ParseInt(m[1], 10, 64)
	end, _ := strconv.ParseInt(m[2], 10, 64)
	if start != int64(len(c.data)) {
		w.WriteHeader(409)
		fmt.Fprintf(w, `{"error":{"code":"conflict","detail":%d}}`, len(c.data))
		return
	}
	if end-start+1 != int64(len(body)) || end-start+1 > MaxChunk {
		w.WriteHeader(422)
		return
	}
	c.data = append(c.data, body...)
	c.state = "filling"
	if int64(len(c.data)) == c.total {
		sum := sha256.Sum256(c.data)
		if hex.EncodeToString(sum[:]) != c.want {
			c.data, c.state = nil, "cold"
			w.WriteHeader(409)
			fmt.Fprint(w, `{"error":{"code":"replica_mismatch"}}`)
			return
		}
		c.state = "hot"
	}
	writeJSON(w, CacheAnswer{BytesReady: int64(len(c.data)), State: c.state})
}

func member(n int) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = byte(i*7 + i/251)
	}
	return out
}

func newCache(t *testing.T, plain []byte) (*fakeCache, *Client) {
	sum := sha256.Sum256(plain)
	fc := &fakeCache{total: int64(len(plain)), want: hex.EncodeToString(sum[:])}
	srv := httptest.NewServer(http.HandlerFunc(fc.serve))
	t.Cleanup(srv.Close)
	return fc, &Client{Server: srv.URL, Token: "fnode_cache_token_0000000000"}
}

func streamOf(plain []byte, reads *int) MemberStream {
	return func(ctx context.Context, w io.Writer) error {
		*reads++
		for off := 0; off < len(plain); off += 300 {
			end := min(off+300, len(plain))
			if _, err := w.Write(plain[off:end]); err != nil {
				return err
			}
		}
		return nil
	}
}

func TestUploadSendsOrderedChunksAndEndsHot(t *testing.T) {
	plain := member(3500)
	fc, c := newCache(t, plain)
	reads := 0
	ans, err := Upload{Client: c, Item: testItem, Size: int64(len(plain)), Chunk: 1000, Stream: streamOf(plain, &reads)}.Run(context.Background())
	if err != nil || ans.State != "hot" || ans.BytesReady != 3500 {
		t.Fatalf("answer %+v err %v", ans, err)
	}
	want := []string{"bytes 0-999/3500", "bytes 1000-1999/3500", "bytes 2000-2999/3500", "bytes 3000-3499/3500"}
	if strings.Join(fc.ranges, ",") != strings.Join(want, ",") || !bytes.Equal(fc.data, plain) || reads != 1 {
		t.Fatalf("ranges %v reads %d", fc.ranges, reads)
	}
}

func TestUploadResumesFromConflictDetail(t *testing.T) {
	plain := member(3500)
	fc, c := newCache(t, plain)
	fc.data = append([]byte(nil), plain[:1500]...)
	reads := 0
	ans, err := Upload{Client: c, Item: testItem, Size: 3500, Chunk: 1000, Stream: streamOf(plain, &reads)}.Run(context.Background())
	if err != nil || ans.State != "hot" {
		t.Fatalf("answer %+v err %v", ans, err)
	}
	want := []string{"bytes 0-999/3500", "bytes 1500-2499/3500", "bytes 2500-3499/3500"}
	if strings.Join(fc.ranges, ",") != strings.Join(want, ",") || !bytes.Equal(fc.data, plain) || reads != 2 {
		t.Fatalf("ranges %v reads %d", fc.ranges, reads)
	}
}

func TestUploadRetriesUnavailableFromLastAcceptedByte(t *testing.T) {
	plain := member(2500)
	reads := 0
	fc2, c2 := newCache(t, plain)
	fc2.failNext = 1
	reads = 0
	ans, err := Upload{Client: c2, Item: testItem, Size: 2500, Chunk: 1000, Backoff: time.Millisecond, Stream: streamOf(plain, &reads)}.Run(context.Background())
	if err != nil || ans.State != "hot" || !bytes.Equal(fc2.data, plain) {
		t.Fatalf("answer %+v err %v", ans, err)
	}
	if fc2.ranges[0] != "bytes 0-999/2500" || fc2.ranges[1] != "bytes 0-999/2500" || reads != 2 {
		t.Fatalf("ranges %v reads %d", fc2.ranges, reads)
	}
}

func TestUploadReportsMismatchAndShortMembers(t *testing.T) {
	plain := member(1200)
	fc, c := newCache(t, plain)
	fc.want = strings.Repeat("0", 64)
	reads := 0
	if _, err := (Upload{Client: c, Item: testItem, Size: 1200, Chunk: 1000, Stream: streamOf(plain, &reads)}).Run(context.Background()); !errors.Is(err, ErrReplicaMismatch) {
		t.Fatalf("got %v", err)
	}
	_, c2 := newCache(t, plain)
	long := append(append([]byte(nil), plain...), 'x')
	if _, err := (Upload{Client: c2, Item: testItem, Size: 1200, Chunk: 1000, Stream: streamOf(long, &reads)}).Run(context.Background()); !errors.Is(err, ErrSizeMismatch) {
		t.Fatalf("got %v", err)
	}
	_, c3 := newCache(t, plain)
	broken := errors.New("block failed")
	stream := func(ctx context.Context, w io.Writer) error {
		w.Write(plain[:500])
		return broken
	}
	if _, err := (Upload{Client: c3, Item: testItem, Size: 1200, Chunk: 1000, Stream: stream}).Run(context.Background()); !errors.Is(err, broken) {
		t.Fatalf("got %v", err)
	}
}

type fakeMembers struct {
	plain []byte
	sha   string
	path  string
}

func (f fakeMembers) StreamMember(ctx context.Context, sha, path string, w io.Writer) error {
	if sha != f.sha || path != f.path {
		return errors.New("wrong member")
	}
	_, err := w.Write(f.plain)
	return err
}

func TestServeThawsAClaimedTaskAndCompletes(t *testing.T) {
	plain := member(2048)
	fc, c := newCache(t, plain)
	object := strings.Repeat("a", 64)
	params, _ := json.Marshal(ThawParams{ItemID: testItem, Path: "clips/a.mp4", Size: 2048})
	fc.tasks = []map[string]any{{"task_id": "task-1", "kind": "thaw", "sha256": object, "params": json.RawMessage(params)}}
	home := t.TempDir()
	paths := config.Paths{Home: home, Identity: filepath.Join(home, "identity.txt"), Drive: filepath.Join(home, "drive.json"), Node: filepath.Join(home, "node.json")}
	state, _ := json.Marshal(State{Server: c.Server, NodeID: "node-1", NodeToken: c.Token, Name: "box"})
	os.WriteFile(paths.Node, state, 0o600)
	if _, err := keys.Init(paths.Identity); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	var log bytes.Buffer
	var syncs atomic.Int32
	syncCatalog := func(ctx context.Context) (int, error) {
		if syncs.Add(1) == 1 {
			return 0, ErrUnavailable
		}
		<-ctx.Done()
		return 0, ctx.Err()
	}
	go func() {
		done <- Serve(ctx, Env{Paths: paths, Log: &log}, ServeOptions{
			Members: fakeMembers{plain, object, "clips/a.mp4"}, Idle: 5 * time.Millisecond, Chunk: 1000,
			Sync: syncCatalog, SyncBeat: time.Millisecond,
		})
	}()
	for {
		fc.mu.Lock()
		n := len(fc.completed)
		fc.mu.Unlock()
		if (n > 0 && syncs.Load() > 1) || ctx.Err() != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	if syncs.Load() != 2 {
		t.Fatalf("catalog syncs = %d, want a retry after the failure and none while one runs", syncs.Load())
	}
	if len(fc.completed) != 1 || fc.completed[0] != `{"result":{"bytes":2048}}` || !bytes.Equal(fc.data, plain) {
		t.Fatalf("completed %v failed %v log %s", fc.completed, fc.failed, log.String())
	}
}

type slowMembers struct{ beaten func() bool }

func (m slowMembers) StreamMember(ctx context.Context, _, _ string, w io.Writer) error {
	for !m.beaten() {
		if err := wait(ctx, time.Millisecond); err != nil {
			return err
		}
	}
	_, err := w.Write([]byte("done"))
	return err
}

func TestThawHoldsAShortLeaseWhileItWorks(t *testing.T) {
	fc, c := newCache(t, []byte("done"))
	params, _ := json.Marshal(ThawParams{ItemID: testItem, Path: "a.mp4", Size: 4})
	beats := func() []string {
		fc.beatMu.Lock()
		defer fc.beatMu.Unlock()
		return append([]string(nil), fc.beats...)
	}
	o := ServeOptions{Members: slowMembers{func() bool { return len(beats()) >= 3 }}, TaskBeat: time.Millisecond}
	o.defaults()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := runThaw(ctx, c, Task{ID: "task-3", Kind: "thaw", SHA256: strings.Repeat("a", 64), Params: params}, o); err != nil {
		t.Fatal(err)
	}
	for _, b := range beats() {
		if b != `{"lease_seconds":30}` {
			t.Fatalf("beat %s", b)
		}
	}
}

func TestServeFailsBadThawParams(t *testing.T) {
	_, c := newCache(t, nil)
	fc := &fakeCache{}
	srv := httptest.NewServer(http.HandlerFunc(fc.serve))
	t.Cleanup(srv.Close)
	c.Server = srv.URL
	task := Task{ID: "task-2", Kind: "thaw", SHA256: "nothex", Params: json.RawMessage(`{"item_id":"../x","path":"a","size":1}`)}
	if err := runThaw(context.Background(), c, task, ServeOptions{Code: func(error) string { return "x" }}); !errors.Is(err, ErrBadTask) {
		t.Fatalf("got %v", err)
	}
	if len(fc.failed) != 1 || fc.failed[0] != `{"code":"bad_task"}` {
		t.Fatalf("failed %v", fc.failed)
	}
}

func TestUploadStartsWithASmallPieceAndGrows(t *testing.T) {
	plain := member(5<<20 + 10)
	fc, c := newCache(t, plain)
	reads := 0
	if _, err := (Upload{Client: c, Item: testItem, Size: int64(len(plain)), Stream: streamOf(plain, &reads)}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	want := "bytes 0-262143/5242890,bytes 262144-524287/5242890,bytes 524288-1048575/5242890,bytes 1048576-2097151/5242890,bytes 2097152-4194303/5242890,bytes 4194304-5242889/5242890"
	if got := strings.Join(fc.ranges, ","); got != want {
		t.Fatalf("ranges %s", got)
	}
}

func TestClaimAsksTheServerToHoldTheRequest(t *testing.T) {
	asked := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked <- r.URL.RequestURI()
		w.WriteHeader(204)
	}))
	defer srv.Close()
	c := &Client{Server: srv.URL, Token: "t"}
	if task, err := c.Claim(context.Background(), 5*time.Second, "thaw"); task != nil || err != nil {
		t.Fatalf("%v %v", task, err)
	}
	if got := <-asked; got != "/fridge/node/tasks/claim?wait_seconds=5" {
		t.Fatalf("asked %s", got)
	}
}
