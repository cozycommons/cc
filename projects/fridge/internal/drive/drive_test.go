package drive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

func testDrive(t *testing.T) (*fakeDrive, *Drive) {
	f := newFakeDrive(t)
	f.add("root", "coldstore", folderMime, nil)
	d := New(Options{API: f.srv.URL, HTTP: f.srv.Client(), Interval: time.Microsecond, RetryBase: time.Microsecond, Retries: 3, ChunkSize: 256 << 10})
	return f, d
}

func payload(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i * 7)
	}
	return b
}

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func TestPutStatOpenList(t *testing.T) {
	f, d := testDrive(t)
	ctx := context.Background()
	big := payload(600 << 10)
	exact := payload(512 << 10)
	cases := []struct {
		rel  string
		data []byte
		size int64
	}{
		{"_catalog/segments/0001.seg", []byte("one"), 3},
		{"_catalog/segments/0002.seg", []byte{}, 0},
		{"_catalog/segments/it's.seg", []byte("quote"), -1},
		{"_sealed/ab/big.cold", big, int64(len(big))},
		{"_sealed/ab/exact.cold", exact, -1},
	}
	for _, c := range cases {
		info, err := d.Put(ctx, c.rel, bytes.NewReader(c.data), c.size)
		if err != nil {
			t.Fatalf("put %s: %v", c.rel, err)
		}
		if info.SHA256 != sum(c.data) || info.Size != int64(len(c.data)) {
			t.Fatalf("put %s info %+v", c.rel, info)
		}
		st, err := d.Stat(ctx, c.rel)
		if err != nil || st.SHA256 != sum(c.data) || st.Size != int64(len(c.data)) {
			t.Fatalf("stat %s: %+v %v", c.rel, st, err)
		}
	}
	folders := 0
	for _, ff := range f.files {
		if ff.mime == folderMime {
			folders++
		}
	}
	if folders != 5 {
		t.Fatalf("folders = %d, want coldstore, _catalog, segments, _sealed, ab", folders)
	}
	obj, err := d.Open(ctx, "_sealed/ab/big.cold")
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Close()
	buf := make([]byte, 10)
	f.ranges = nil
	if n, err := obj.ReadAt(buf, 1000); n != 10 || err != nil || !bytes.Equal(buf, big[1000:1010]) {
		t.Fatalf("readat: %d %v", n, err)
	}
	if f.ranges[0] != "bytes=1000-1009" {
		t.Fatalf("range header %q", f.ranges[0])
	}
	if n, err := obj.ReadAt(buf, int64(len(big)-4)); n != 4 || err != io.EOF {
		t.Fatalf("tail readat: %d %v", n, err)
	}
	all, err := io.ReadAll(io.NewSectionReader(obj, 0, obj.Size()))
	if err != nil || !bytes.Equal(all, big) {
		t.Fatalf("section read: %v", err)
	}
	list, err := d.List(ctx, "_catalog/segments")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, i := range list {
		names = append(names, i.Path)
	}
	if strings.Join(names, ",") != "_catalog/segments/0001.seg,_catalog/segments/0002.seg,_catalog/segments/it's.seg" {
		t.Fatalf("list = %v", names)
	}
	whole, err := d.List(ctx, "_sealed")
	if err != nil || len(whole) != 2 || whole[0].SHA256 != sum(big) {
		t.Fatalf("list _sealed = %+v %v", whole, err)
	}
	if missing, err := d.List(ctx, "_tables"); err != nil || len(missing) != 0 {
		t.Fatalf("missing prefix: %v %v", missing, err)
	}
}

func TestOverwriteUpdatesInPlace(t *testing.T) {
	f, d := testDrive(t)
	ctx := context.Background()
	if _, err := d.Put(ctx, "a/b", strings.NewReader("first"), 5); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Put(ctx, "a/b", strings.NewReader("second"), 6); err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, ff := range f.files {
		if ff.name == "b" {
			count++
			if string(ff.data) != "second" {
				t.Fatalf("data %q", ff.data)
			}
		}
	}
	if count != 1 {
		t.Fatalf("files named b: %d", count)
	}
}

func TestPartialChunkAcceptance(t *testing.T) {
	f, d := testDrive(t)
	f.accept = 100 << 10
	data := payload(700 << 10)
	info, err := d.Put(context.Background(), "x/y.bin", bytes.NewReader(data), int64(len(data)))
	if err != nil || info.SHA256 != sum(data) {
		t.Fatalf("%+v %v", info, err)
	}
}

func TestShortReaderRejected(t *testing.T) {
	_, d := testDrive(t)
	_, err := d.Put(context.Background(), "x/y.bin", strings.NewReader("abc"), 10)
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("err = %v", err)
	}
}

func TestMissingSHAFallsBack(t *testing.T) {
	f, d := testDrive(t)
	f.noSHA = true
	ctx := context.Background()
	if _, err := d.Put(ctx, "x/old.cold", strings.NewReader("rclone wrote this"), -1); err != nil {
		t.Fatal(err)
	}
	st, err := d.Stat(ctx, "x/old.cold")
	if err != nil || st.SHA256 != sum([]byte("rclone wrote this")) {
		t.Fatalf("%+v %v", st, err)
	}
}

func TestErrors(t *testing.T) {
	ctx := context.Background()
	f, d := testDrive(t)
	if _, err := d.Stat(ctx, "nope/x"); !errors.Is(err, remote.ErrNotFound) {
		t.Fatalf("stat missing: %v", err)
	}
	if _, err := d.Open(ctx, "../x"); !errors.Is(err, remote.ErrBadPath) {
		t.Fatalf("escape: %v", err)
	}
	f.fail = func(r *http.Request) (int, string) {
		if r.Method == http.MethodPut {
			return 403, "uploadLimitExceeded"
		}
		return 0, ""
	}
	if _, err := d.Put(ctx, "a/b", strings.NewReader("x"), 1); !errors.Is(err, remote.ErrUploadLimit) {
		t.Fatalf("upload limit: %v", err)
	}
	f.fail = func(r *http.Request) (int, string) {
		if r.Method == http.MethodPut {
			return 403, "userRateLimitExceeded"
		}
		return 0, ""
	}
	if _, err := d.Put(ctx, "a/b", strings.NewReader("x"), 1); !errors.Is(err, remote.ErrUploadLimit) {
		t.Fatalf("user rate limit: %v", err)
	}
	flaky := 2
	f.fail = func(r *http.Request) (int, string) {
		if flaky > 0 {
			flaky--
			return 503, "backendError"
		}
		return 0, ""
	}
	if _, err := d.Put(ctx, "a/c", strings.NewReader("x"), 1); err != nil {
		t.Fatalf("transient: %v", err)
	}
	f.fail = func(r *http.Request) (int, string) { return 500, "backendError" }
	if _, err := d.Stat(ctx, "a/zzz"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("persistent 500: %v", err)
	}
	f.fail = func(r *http.Request) (int, string) { return 401, "authError" }
	_, err := d.Stat(ctx, "a/zzz")
	if !errors.Is(err, ErrUnauthorized) || strings.Contains(err.Error(), "hostile") {
		t.Fatalf("401: %v", err)
	}
}

func TestMissingRoot(t *testing.T) {
	f := newFakeDrive(t)
	d := New(Options{API: f.srv.URL, HTTP: f.srv.Client(), Interval: time.Microsecond})
	if err := d.Ping(context.Background()); !errors.Is(err, remote.ErrNotFound) {
		t.Fatalf("ping: %v", err)
	}
	folder := f.add("root", "coldstore", folderMime, nil)
	if err := d.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	byID := New(Options{API: f.srv.URL, HTTP: f.srv.Client(), Interval: time.Microsecond, RootFolderID: folder.id})
	if _, err := byID.Put(context.Background(), "k", strings.NewReader("v"), 1); err != nil {
		t.Fatal(err)
	}
	if f.sorted()[1].parent != folder.id {
		t.Fatal("root folder id not used")
	}
}

func TestLimiterSpacesRequests(t *testing.T) {
	f := newFakeDrive(t)
	f.add("root", "coldstore", folderMime, nil)
	d := New(Options{API: f.srv.URL, HTTP: f.srv.Client(), Interval: 20 * time.Millisecond})
	start := time.Now()
	for i := 0; i < 4; i++ {
		d.Stat(context.Background(), "missing")
	}
	if time.Since(start) < 60*time.Millisecond {
		t.Fatalf("requests not spaced: %v for %d", time.Since(start), f.requests)
	}
}

func TestStreamReadsOneRangeAndResumesWhenTheConnectionDrops(t *testing.T) {
	f, d := testDrive(t)
	ctx := context.Background()
	big := payload(600 << 10)
	if _, err := d.Put(ctx, "a/big", bytes.NewReader(big), int64(len(big))); err != nil {
		t.Fatal(err)
	}
	obj, err := d.Open(ctx, "a/big")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		cut    int
		ranges int
	}{{0, 1}, {200 << 10, 3}} {
		f.cutAfter, f.ranges = c.cut, nil
		s := obj.(remote.Streamer).Stream(ctx, 1000, 500<<10)
		got, err := io.ReadAll(s)
		s.Close()
		if err != nil || !bytes.Equal(got, big[1000:1000+500<<10]) || len(f.ranges) != c.ranges {
			t.Fatalf("cut %d: %d bytes, ranges %v, err %v", c.cut, len(got), f.ranges, err)
		}
	}
}

func TestAnExhaustedDownloadQuotaIsNotABadLogin(t *testing.T) {
	f, d := testDrive(t)
	f.fail = func(*http.Request) (int, string) { return 403, "downloadQuotaExceeded" }
	if _, err := d.Open(context.Background(), "a/b"); !errors.Is(err, ErrQuota) || errors.Is(err, ErrUnauthorized) {
		t.Fatalf("got %v", err)
	}
}

func TestLocatorStreamsDirectlyByIDWithoutMetadataLookups(t *testing.T) {
	f, d := testDrive(t)
	ctx := context.Background()
	want := payload(300 << 10)
	if _, err := d.Put(ctx, "a/clip.cold", bytes.NewReader(want), int64(len(want))); err != nil {
		t.Fatal(err)
	}
	obj, err := d.Open(ctx, "a/clip.cold")
	if err != nil {
		t.Fatal(err)
	}
	id := d.ObjectID(obj)
	if id == "" || d.Scope() == "" {
		t.Fatalf("id=%q scope=%q", id, d.Scope())
	}
	f.ranges = nil
	queries := 0
	f.fail = func(r *http.Request) (int, string) {
		if r.URL.Path == "/drive/v3/files" {
			queries++
		}
		return 0, ""
	}
	direct := d.OpenID(ctx, id, obj.Size())
	s := direct.(remote.Streamer).Stream(ctx, 4096, 128<<10)
	got, err := io.ReadAll(s)
	s.Close()
	if err != nil || !bytes.Equal(got, want[4096:4096+128<<10]) {
		t.Fatalf("got %d bytes, err %v", len(got), err)
	}
	if queries != 0 || len(f.ranges) != 1 {
		t.Fatalf("queries=%d ranges=%v", queries, f.ranges)
	}
}

func TestFilesInSameNamedFoldersAreAllFound(t *testing.T) {
	f := newFakeDrive(t)
	root := f.add("root", "coldstore", folderMime, nil)
	for _, host := range []string{"a", "b"} {
		logs := f.add(root.id, "access", folderMime, nil)
		hour := f.add(logs.id, "hour", folderMime, nil)
		f.add(hour.id, host+".jsonl", "application/octet-stream", []byte(host))
	}
	ctx := context.Background()
	d := New(Options{API: f.srv.URL, HTTP: f.srv.Client(), Root: "coldstore", Interval: time.Microsecond})
	listed, err := d.List(ctx, "access")
	if err != nil || len(listed) != 2 {
		t.Fatalf("list = %+v %v", listed, err)
	}
	for _, info := range listed {
		obj, err := d.Open(ctx, info.Path)
		if err != nil {
			t.Fatalf("%s is listed but does not open: %v", info.Path, err)
		}
		obj.Close()
	}
	before := len(f.files)
	if _, err := d.Put(ctx, "access/hour/b.jsonl", strings.NewReader("bb"), 2); err != nil {
		t.Fatal(err)
	}
	if st, err := d.Stat(ctx, "access/hour/b.jsonl"); err != nil || st.Size != 2 || len(f.files) != before {
		t.Fatalf("stat %+v %v, files %d -> %d", st, err, before, len(f.files))
	}
}

func TestDriveDeleteAndIdempotency(t *testing.T) {
	f := newFakeDrive(t)
	f.add("root", "coldstore", folderMime, nil)
	ctx := context.Background()
	d := New(Options{API: f.srv.URL, HTTP: f.srv.Client(), Root: "coldstore", Interval: time.Microsecond})
	if _, err := d.Put(ctx, "_sealed/ab/test.cold", strings.NewReader("payload"), 7); err != nil {
		t.Fatal(err)
	}
	if removed, err := d.DeleteVerified(ctx, "_sealed/ab/test.cold", 7, strings.ToUpper(sum([]byte("payload")))); !removed || err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := d.Stat(ctx, "_sealed/ab/test.cold"); !errors.Is(err, remote.ErrNotFound) {
		t.Fatalf("stat after delete: %v", err)
	}
	if removed, err := d.DeleteVerified(ctx, "_sealed/ab/test.cold", 7, sum([]byte("payload"))); removed || err != nil {
		t.Fatalf("idempotent delete: %v", err)
	}
}

func TestDeleteVerifiedRefusesAmbiguousAndMismatchedFiles(t *testing.T) {
	f, d := testDrive(t)
	ctx := context.Background()
	data := []byte("original")
	folders, err := d.folder(ctx, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	original := f.add(folders[0], "sealed.cold", "application/octet-stream", data)
	check := func(size int64, sha string, want error) {
		t.Helper()
		if removed, err := d.DeleteVerified(ctx, "sealed.cold", size, sha); removed || !errors.Is(err, want) {
			t.Fatalf("delete = %v %v, want %v", removed, err, want)
		}
		if f.files[original.id] == nil {
			t.Fatal("deleted original")
		}
	}
	check(7, sum(data), ErrIntegrity)
	check(8, sum([]byte("modified")), ErrIntegrity)
	f.noSHA = true
	check(8, sum(data), ErrIntegrity)
	f.noSHA = false
	other := f.add(folders[0], "sealed.cold", "application/octet-stream", data)
	check(8, sum(data), ErrAmbiguous)
	if f.files[other.id] == nil {
		t.Fatal("deleted duplicate")
	}
}

func TestRetryAfter(t *testing.T) {
	now := time.Date(2027, 1, 1, 1, 0, 0, 0, time.UTC)
	for raw, want := range map[string]time.Duration{
		" 12 ": 12 * time.Second, now.Add(time.Minute).Format(http.TimeFormat): time.Minute,
		"4294967295": 2 * time.Minute, strings.Repeat("9", 50): 2 * time.Minute,
		" Fri, 31 Dec 9999 23:59:59 GMT ": 2 * time.Minute,
		"-1":                              0, "bad": 0,
	} {
		if got := retryAfter(raw, now); got != want {
			t.Fatalf("retry after %q = %v, want %v", raw, got, want)
		}
	}
}
