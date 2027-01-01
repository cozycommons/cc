package freezer

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

var ctx = context.Background()

func testKeys(t *testing.T) *keys.Keyring {
	t.Helper()
	k, err := keys.Load(filepath.Join("..", "..", "testdata", "cold", "TEST-ONLY-identity.txt"), filepath.Join(t.TempDir(), "none"))
	if err != nil || k == nil {
		t.Fatalf("load test identity: %v", err)
	}
	return k
}

func open(t *testing.T, root string, k *keys.Keyring) *Freezer {
	t.Helper()
	f, err := Open(remote.Local{Root: root}, k, t.TempDir(), "Test Host/1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

func write(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestReadsFreezerWrittenByCold(t *testing.T) {
	f := open(t, filepath.Join("..", "..", "testdata", "coldfreezer"), testKeys(t))
	res, err := f.Sync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if res.SnapshotLoaded == nil || res.SegmentsListed != 5 || res.SegmentsApplied != 1 {
		t.Fatalf("sync = %+v", res)
	}
	objs, err := f.Catalog.List("games")
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]catalog.Object{}
	for _, o := range objs {
		names[o.Namespace+"/"+o.Name] = o
	}
	for _, want := range []string{"games/old/plain-run", "games/new/sealed-run", "games/new/late"} {
		if _, ok := names[want]; !ok {
			t.Fatalf("missing %s in %v", want, names)
		}
	}
	if !strings.HasPrefix(names["games/new/sealed-run"].RemotePath, "_sealed/") || !strings.HasPrefix(names["games/old/plain-run"].RemotePath, "games/old/") {
		t.Fatal("unexpected remote paths")
	}
	members, err := f.Catalog.Members(names["games/new/sealed-run"].ID)
	if err != nil {
		t.Fatal(err)
	}
	modes := map[string]bool{}
	for _, m := range members {
		modes[m.Mode] = true
	}
	if !modes["sealed-dict"] {
		t.Fatalf("fixture should hold dictionary members, got %v", modes)
	}

	plainDest := filepath.Join(t.TempDir(), "plain")
	if _, err := f.Thaw(ctx, "games/old/plain-run", plainDest); err != nil {
		t.Fatal(err)
	}
	if got := string(read(t, filepath.Join(plainDest, "logs", "a.txt"))); got != strings.Repeat("plain era log\n", 50) {
		t.Fatalf("plain member = %q", got)
	}

	sealedDest := filepath.Join(t.TempDir(), "sealed")
	if _, err := f.Thaw(ctx, "games/new/sealed-run", sealedDest); err != nil {
		t.Fatal(err)
	}
	var round map[string]any
	if err := json.Unmarshal(read(t, filepath.Join(sealedDest, "rounds", "r2.json")), &round); err != nil || round["weapon"] != "awp" {
		t.Fatalf("sealed dict member = %v %v", round, err)
	}
	if len(read(t, filepath.Join(sealedDest, "big.bin"))) != 256*512 {
		t.Fatal("big.bin size")
	}

	memberDir := t.TempDir()
	got, err := f.ThawMember(ctx, names["games/new/sealed-run"].ID, "rounds/r1.json", memberDir)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(read(t, filepath.Join(memberDir, "r1.json")), []byte(`"round": 1`)) || !got.SHA256Verified {
		t.Fatal("member thaw content")
	}

	found, err := f.Catalog.Find("inferno", 10)
	if err != nil || len(found) != 1 || found[0].Name != "sealed-run" {
		t.Fatalf("find inferno = %v %v", found, err)
	}
}

func TestColdFreezerNeedsIdentityForSealedSegments(t *testing.T) {
	f := open(t, filepath.Join("..", "..", "testdata", "coldfreezer"), nil)
	if _, err := f.Sync(ctx); !errors.Is(err, keys.ErrNoIdentity) {
		t.Fatalf("sync without identity = %v", err)
	}
}

func TestFreezeThawRoundTripAndDedupe(t *testing.T) {
	root := t.TempDir()
	k := testKeys(t)
	f := open(t, root, k)
	src := filepath.Join(t.TempDir(), "run")
	write(t, filepath.Join(src, "a.txt"), []byte("alpha"))
	write(t, filepath.Join(src, "nested", "b.bin"), bytes.Repeat([]byte{1, 2, 3}, 1000))

	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "run-1", Class: "cited"})
	if err != nil {
		t.Fatal(err)
	}
	if s.Status != "stored" || s.RemotePath != SealedPath(s.SHA256) {
		t.Fatalf("freeze = %+v", s)
	}
	info, err := remote.Local{Root: root}.Stat(ctx, s.RemotePath)
	if err != nil || info.SHA256 != s.SHA256 || info.Size != s.Packed {
		t.Fatalf("remote object %+v %v", info, err)
	}
	segs, _ := remote.Local{Root: root}.List(ctx, Segments)
	if len(segs) != 1 || !keys.IsSealed(read(t, filepath.Join(root, filepath.FromSlash(segs[0].Path)))) {
		t.Fatalf("segment not sealed: %v", segs)
	}
	if !strings.Contains(segs[0].Path, "-test-host-1-") {
		t.Fatalf("host not sanitized in %s", segs[0].Path)
	}

	again, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "run-1", Class: "cited"})
	if err != nil || again.Status != "exists" || again.ID != s.ID {
		t.Fatalf("refreeze = %+v %v", again, err)
	}
	dup, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/other", Name: "copy", Class: "cited"})
	if err != nil || dup.Status != "deduplicated" || dup.ID != s.ID {
		t.Fatalf("dedupe = %+v %v", dup, err)
	}
	write(t, filepath.Join(src, "a.txt"), []byte("changed"))
	if _, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "run-1", Class: "cited"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("conflict = %v", err)
	}

	other := open(t, root, k)
	if _, err := other.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "out")
	res, err := other.Thaw(ctx, "games/test/run-1", dest)
	if err != nil || res.Files != 2 {
		t.Fatalf("thaw = %+v %v", res, err)
	}
	if string(read(t, filepath.Join(dest, "a.txt"))) != "alpha" || len(read(t, filepath.Join(dest, "nested", "b.bin"))) != 3000 {
		t.Fatal("thawed content differs")
	}
	if _, err := other.Thaw(ctx, s.ID, dest); err == nil {
		t.Fatal("thaw over existing files should fail")
	}
	o, _ := other.Catalog.Object(s.ID)
	var meta struct {
		Fridge struct {
			Class      string `json:"class"`
			WrappedKey string `json:"wrapped_key"`
		} `json:"fridge"`
	}
	if err := json.Unmarshal(o.Meta, &meta); err != nil || meta.Fridge.Class != "cited" || meta.Fridge.WrappedKey == "" {
		t.Fatalf("meta = %s", o.Meta)
	}
}

type countingRemote struct {
	remote.Remote
	read *int64
}

type countingObject struct {
	remote.Object
	read *int64
}

func (c countingObject) ReadAt(p []byte, off int64) (int, error) {
	n, err := c.Object.ReadAt(p, off)
	*c.read += int64(n)
	return n, err
}

func (c countingRemote) Open(ctx context.Context, rel string) (remote.Object, error) {
	o, err := c.Remote.Open(ctx, rel)
	if err != nil {
		return nil, err
	}
	return countingObject{o, c.read}, nil
}

func TestThawMemberUsesRangedReads(t *testing.T) {
	root := t.TempDir()
	f := open(t, root, testKeys(t))
	src := filepath.Join(t.TempDir(), "run")
	noise := make([]byte, 3<<20)
	rand.Read(noise)
	write(t, filepath.Join(src, "big.bin"), noise)
	write(t, filepath.Join(src, "small.txt"), []byte("small member"))
	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "ranged", Class: "regenerable"})
	if err != nil {
		t.Fatal(err)
	}
	var fetched int64
	f.Remote = countingRemote{f.Remote, &fetched}
	dest := filepath.Join(t.TempDir(), "small.txt")
	res, err := f.ThawMember(ctx, s.ID, "small.txt", dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(read(t, dest)) != "small member" {
		t.Fatal("member content")
	}
	if fetched > s.Packed/10 || res.BytesRead != fetched {
		t.Fatalf("read %d of %d bytes (reported %d)", fetched, s.Packed, res.BytesRead)
	}
	if _, err := f.ThawMember(ctx, s.ID, "missing.txt", t.TempDir()); !errors.Is(err, ErrNoMember) {
		t.Fatalf("missing member = %v", err)
	}
}

func TestThawMatchingRestoresOnlyMatchingFiles(t *testing.T) {
	f := open(t, t.TempDir(), testKeys(t))
	src := filepath.Join(t.TempDir(), "run")
	noise := make([]byte, 3<<20)
	rand.Read(noise)
	write(t, filepath.Join(src, "a/video.mp4"), noise)
	for i := range 20 {
		write(t, filepath.Join(src, fmt.Sprintf("game-%02d/out/result.json", i)), fmt.Appendf(nil, "game %d", i))
	}
	write(t, filepath.Join(src, "result.json"), []byte("top"))
	write(t, filepath.Join(src, "a/not-result.json"), []byte("no"))
	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "many", Class: "regenerable"})
	if err != nil {
		t.Fatal(err)
	}
	for glob, files := range map[string]int{"result.json": 21, "game-0?/*.json": 10, "*result.json": 22} {
		dest := t.TempDir()
		res, err := f.ThawMatching(ctx, s.ID, glob, dest)
		if err != nil || res.Files != files || res.BytesRead > s.Packed/10 {
			t.Fatalf("%s: %+v %v", glob, res, err)
		}
		if got := string(read(t, filepath.Join(dest, "game-07/out/result.json"))); got != "game 7" {
			t.Fatalf("%s: %q", glob, got)
		}
		if _, err := os.Stat(filepath.Join(dest, "a/video.mp4")); err == nil {
			t.Fatalf("%s fetched the video", glob)
		}
	}
	if _, err := f.ThawMatching(ctx, s.ID, "*.wav", t.TempDir()); !errors.Is(err, ErrNoMember) {
		t.Fatalf("no match = %v", err)
	}
}

func TestHostileNamesStayInsideTheFreezer(t *testing.T) {
	root := filepath.Join(t.TempDir(), "freezer")
	k := testKeys(t)
	f := open(t, root, k)
	src := filepath.Join(t.TempDir(), "x.txt")
	write(t, src, []byte("x"))
	for _, o := range []FreezeOptions{
		{Namespace: "../up", Name: "n", Class: "cited"},
		{Namespace: "ok", Name: "../../etc", Class: "cited"},
		{Namespace: "ok/../..", Name: "n", Class: "cited"},
		{Namespace: "ok", Name: "a/b", Class: "cited"},
		{Namespace: "ok", Name: "n", Class: "forever"},
	} {
		if _, err := f.Freeze(ctx, src, o); !errors.Is(err, ErrBadName) {
			t.Fatalf("%+v: %v", o, err)
		}
	}

	evil := catalog.Record{Op: "object", ID: "evil0000evil0000", Kind: PayloadKind, Namespace: "games", Name: "evil",
		RemotePath: "../../outside.cold", SHA256: strings.Repeat("ab", 32), Packed: 10, Members: []catalog.Member{{Path: "../../escape.txt", Size: 1}}}
	body, _ := catalog.EncodeSegment([]catalog.Record{evil})
	sealed, _ := k.Seal(body)
	write(t, filepath.Join(root, "_catalog", "segments", "20260101T000000000000Z-evil-00000000.jsonl"), sealed)
	if _, err := f.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "dest")
	if _, err := f.Thaw(ctx, "evil0000evil0000", dest); !errors.Is(err, remote.ErrBadPath) {
		t.Fatalf("thaw hostile remote_path = %v", err)
	}
	if _, err := f.ThawMember(ctx, "evil0000evil0000", "../../escape.txt", dest); !errors.Is(err, remote.ErrBadPath) {
		t.Fatalf("member thaw hostile remote_path = %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(root), "outside.cold")); err == nil {
		t.Fatal("wrote outside the freezer")
	}

	if _, err := f.Catalog.Find(`") OR 1=1; DROP TABLE objects; --`, 10); err != nil {
		t.Fatalf("hostile find query = %v", err)
	}
	if objs, err := f.Catalog.List("gam%"); err != nil || len(objs) != 0 {
		t.Fatalf("LIKE wildcard leaked: %v %v", objs, err)
	}
}

func TestParseBlock(t *testing.T) {
	for in, want := range map[string]int{"2MiB": 2 << 20, "2M": 2 << 20, "64KiB": 64 << 10, "65536": 65536, "8m": 8 << 20} {
		if got, err := ParseBlock(in); err != nil || got != want {
			t.Fatalf("ParseBlock(%q) = %d, %v", in, got, err)
		}
	}
	for _, in := range []string{"", "3MiB", "16MiB", "1K", "-2M", "2 MiB", "2GiB", "99999999999999999999"} {
		if _, err := ParseBlock(in); !errors.Is(err, ErrBlockSize) {
			t.Fatalf("ParseBlock(%q) = %v", in, err)
		}
	}
}

type streamingRemote struct {
	remote.Remote
	opens *int
}

type streamingObject struct{ remote.Object }

func (r streamingRemote) Open(ctx context.Context, rel string) (remote.Object, error) {
	*r.opens++
	o, err := r.Remote.Open(ctx, rel)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.NewSectionReader(o, 0, o.Size()))
	o.Close()
	return streamingObject{memoryObject{bytes.NewReader(data)}}, err
}

type memoryObject struct{ *bytes.Reader }

func (m memoryObject) Close() error { return nil }

func (s streamingObject) Stream(_ context.Context, off, length int64) io.ReadCloser {
	return io.NopCloser(io.NewSectionReader(s.Object, off, length))
}

func TestStreamingMembersOfOneObjectOpensItOnce(t *testing.T) {
	root := t.TempDir()
	f := open(t, root, testKeys(t))
	src := filepath.Join(t.TempDir(), "course")
	write(t, filepath.Join(src, "one.mp4"), []byte("first lesson"))
	write(t, filepath.Join(src, "two.mp4"), []byte("second lesson"))
	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "course", Class: "regenerable"})
	if err != nil {
		t.Fatal(err)
	}
	o, err := f.Resolve(s.ID)
	if err != nil {
		t.Fatal(err)
	}
	opens := 0
	f.Remote = streamingRemote{f.Remote, &opens}
	for member, want := range map[string]string{"one.mp4": "first lesson", "two.mp4": "second lesson"} {
		var out bytes.Buffer
		if _, err := f.StreamMember(ctx, o, member, &out); err != nil || out.String() != want {
			t.Fatalf("%s = %q, %v", member, out.String(), err)
		}
	}
	if opens != 1 {
		t.Fatalf("opened %d times", opens)
	}
	if _, err := f.StreamMember(ctx, o, "three.mp4", io.Discard); !errors.Is(err, ErrNoMember) {
		t.Fatalf("missing member = %v", err)
	}
	if _, err := f.StreamMember(ctx, o, "one.mp4", io.Discard); err != nil || opens > 2 {
		t.Fatalf("reopen: %d opens, %v", opens, err)
	}
}

type locatorRemote struct {
	remote.Remote
	scope   string
	idByRel map[string]string
	byID    map[string][]byte
	opens   int
	readAts int
	streams int
}

type locatorObject struct {
	r    *locatorRemote
	id   string
	size int64
}

func (o *locatorObject) Size() int64  { return o.size }
func (o *locatorObject) Close() error { return nil }

func (o *locatorObject) ReadAt(p []byte, off int64) (int, error) {
	o.r.readAts++
	data, ok := o.r.byID[o.id]
	if !ok {
		return 0, remote.ErrNotFound
	}
	return bytes.NewReader(data).ReadAt(p, off)
}

type errReadCloser struct{ err error }

func (e errReadCloser) Read([]byte) (int, error) { return 0, e.err }
func (e errReadCloser) Close() error             { return nil }

func (o *locatorObject) Stream(_ context.Context, off, length int64) io.ReadCloser {
	o.r.streams++
	data, ok := o.r.byID[o.id]
	if !ok {
		return errReadCloser{remote.ErrNotFound}
	}
	return io.NopCloser(io.NewSectionReader(bytes.NewReader(data), off, length))
}

func (r *locatorRemote) Open(ctx context.Context, rel string) (remote.Object, error) {
	r.opens++
	o, err := r.Remote.Open(ctx, rel)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.NewSectionReader(o, 0, o.Size()))
	o.Close()
	if err != nil {
		return nil, err
	}
	id := r.idByRel[rel]
	if id == "" {
		id = fmt.Sprintf("id-%d", r.opens)
		r.idByRel[rel] = id
	}
	r.byID[id] = data
	return &locatorObject{r: r, id: id, size: int64(len(data))}, nil
}

func (r *locatorRemote) Scope() string { return r.scope }

func (r *locatorRemote) ObjectID(obj remote.Object) string {
	if o, ok := obj.(*locatorObject); ok {
		return o.id
	}
	return ""
}

func (r *locatorRemote) OpenID(_ context.Context, id string, size int64) remote.Object {
	return &locatorObject{r: r, id: id, size: size}
}

func TestStreamMemberUsesDirectCatalogRangeAndCachesRemoteID(t *testing.T) {
	root := t.TempDir()
	home := t.TempDir()
	k := testKeys(t)
	f, err := Open(remote.Local{Root: root}, k, home, "test")
	if err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(t.TempDir(), "course")
	write(t, filepath.Join(src, "one.mp4"), []byte("first lesson payload"))
	write(t, filepath.Join(src, "two.mp4"), []byte("second lesson payload"))
	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "course", Class: "regenerable"})
	if err != nil {
		t.Fatal(err)
	}
	o, err := f.Resolve(s.ID)
	if err != nil {
		t.Fatal(err)
	}
	lr := &locatorRemote{
		Remote:  remote.Local{Root: root},
		scope:   "drive:test",
		idByRel: map[string]string{},
		byID:    map[string][]byte{},
	}
	f.Remote = lr

	var out bytes.Buffer
	if _, err := f.StreamMember(ctx, o, "one.mp4", &out); err != nil || out.String() != "first lesson payload" {
		t.Fatalf("first stream = %q, %v", out.String(), err)
	}
	if lr.opens != 1 || lr.readAts != 0 || lr.streams != 1 {
		t.Fatalf("first stream: opens=%d readAts=%d streams=%d", lr.opens, lr.readAts, lr.streams)
	}
	f.Close()

	// Fresh Freezer simulates a daemon restart: cached Drive ID avoids Open and ReadAt completely.
	f2, err := Open(lr, k, home, "test")
	if err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if _, err := f2.StreamMember(ctx, o, "two.mp4", &out); err != nil || out.String() != "second lesson payload" {
		t.Fatalf("restarted stream = %q, %v", out.String(), err)
	}
	if lr.opens != 1 || lr.readAts != 0 || lr.streams != 2 {
		t.Fatalf("restarted stream: opens=%d readAts=%d streams=%d", lr.opens, lr.readAts, lr.streams)
	}
	f2.Close()

	// Stale cached ID falls back to Open and refreshes the stored ID.
	staleID := lr.idByRel[o.RemotePath]
	delete(lr.byID, staleID)
	lr.idByRel[o.RemotePath] = "id-refreshed"
	f3, err := Open(lr, k, home, "test")
	if err != nil {
		t.Fatal(err)
	}
	defer f3.Close()
	out.Reset()
	if _, err := f3.StreamMember(ctx, o, "one.mp4", &out); err != nil || out.String() != "first lesson payload" {
		t.Fatalf("stale fallback = %q, %v", out.String(), err)
	}
	if lr.opens != 2 || lr.readAts != 0 {
		t.Fatalf("stale fallback: opens=%d readAts=%d", lr.opens, lr.readAts)
	}
}

func TestDownloadUsesContinuousStreamInsteadOfReadAtLoop(t *testing.T) {
	root := t.TempDir()
	home := t.TempDir()
	k := testKeys(t)
	f, err := Open(remote.Local{Root: root}, k, home, "test")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	src := filepath.Join(t.TempDir(), "payload.bin")
	payload := bytes.Repeat([]byte("fridge-continuous-stream-"), 1024)
	write(t, src, payload)
	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "stream-dl", Class: "regenerable"})
	if err != nil {
		t.Fatal(err)
	}
	o, err := f.Resolve(s.ID)
	if err != nil {
		t.Fatal(err)
	}

	lr := &locatorRemote{
		Remote:  remote.Local{Root: root},
		scope:   "drive:test",
		idByRel: map[string]string{},
		byID:    map[string][]byte{},
	}
	f.Remote = lr

	dst := filepath.Join(t.TempDir(), "downloaded.cold")
	if err := f.Download(ctx, o.RemotePath, dst, o.Packed, o.SHA256); err != nil {
		t.Fatalf("Download: %v", err)
	}
	if lr.streams != 1 || lr.readAts != 0 {
		t.Fatalf("expected 1 continuous stream and 0 ReadAt calls, got streams=%d readAts=%d", lr.streams, lr.readAts)
	}
	st, err := os.Stat(dst)
	if err != nil || st.Size() != o.Packed {
		t.Fatalf("downloaded size = %v, %v", st, err)
	}
}
