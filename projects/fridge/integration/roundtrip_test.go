package integration

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
)

type shape struct {
	name   string
	single bool
	files  tree
}

func shapes() []shape {
	many := tree{}
	for i := 0; i < 400; i++ {
		many[fmt.Sprintf("d%02d/e%d/f%03d.txt", i%23, i%5, i)] = text(uint64(i), (i*37)%3001)
	}
	hostile := tree{
		"日本語/ファイル.txt":                     text(1, 2000),
		"émoji 😀 name.bin":                 random(2, block+3),
		"space name/with  two.txt":         text(3, 10),
		"-leading-dash":                    text(4, 11),
		"#hash %pct &amp; 'q' (p) [b] {c}": text(5, 12),
		"a":                                text(6, 13),
		"a.part":                           text(7, 14),
		".hidden/.also":                    text(8, 15),
		"nfd-é.txt":                       text(10, 17),
		"deep/" + string(bytes.Repeat([]byte("n/"), 30)) + "leaf": text(11, 18),
		string(bytes.Repeat([]byte("L"), 180)) + ".txt":           text(12, 19),
	}
	return []shape{
		{"empty-file", true, tree{"empty.bin": {}}},
		{"empty-directory", false, tree{}},
		{"zero-byte-members", false, tree{"a/zero": {}, "b": text(13, 500), "c/zero2": {}, "d": {}}},
		{"exact-multiple", true, tree{"exact.bin": random(14, 3*block)}},
		{"one-over", true, tree{"over.bin": random(15, 3*block+1)}},
		{"one-under", true, tree{"under.bin": random(16, 3*block-1)}},
		{"exact-one-block", true, tree{"one.bin": random(17, block)}},
		{"compressible-multi", false, tree{"log.txt": text(18, 5*block+77), "x.bin": random(19, 2*block)}},
		{"many-small", false, many},
		{"unicode-and-hostile", false, hostile},
	}
}

func TestRoundTripAcrossMachines(t *testing.T) {
	for _, s := range shapes() {
		t.Run(s.name, func(t *testing.T) {
			roundTrip(t, s)
		})
	}
}

func roundTrip(t *testing.T, s shape) {
	root := t.TempDir()
	k := identity(t)
	alpha := machine(t, root, k, "alpha")
	beta := machine(t, root, k, "beta")

	srcDir := filepath.Join(t.TempDir(), "src")
	writeTree(t, srcDir, s.files)
	src := srcDir
	if s.single {
		src = filepath.Join(srcDir, names(s.files)[0])
	}
	name := "roundtrip-" + s.name
	sum, err := alpha.Freeze(ctx, src, freezer.FreezeOptions{Namespace: "it", Name: name, Class: "cited", Purpose: "integration " + s.name, Block: block})
	if err != nil {
		t.Fatal(err)
	}
	if sum.Status != "stored" || sum.FileCount != int64(len(s.files)) {
		t.Fatalf("freeze = %+v", sum)
	}
	if res, err := beta.Sync(ctx); err != nil || res.SegmentsApplied != 1 {
		t.Fatalf("sync = %+v, %v", res, err)
	}
	found, err := beta.Catalog.Find(name, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(found) != 1 || found[0].ID != sum.ID {
		t.Fatalf("find %q = %+v", name, found)
	}

	dest := filepath.Join(t.TempDir(), "thawed")
	res, err := beta.Thaw(ctx, sum.ID, dest)
	if err != nil {
		t.Fatal(err)
	}
	if res.Files != len(s.files) {
		t.Fatalf("thaw = %+v", res)
	}
	sameTree(t, readTree(t, dest), s.files)
	if _, err := beta.Thaw(ctx, sum.ID, dest); len(s.files) > 0 {
		wantErr(t, "second thaw into the same place", err, archive.ErrExists)
	}
	sameTree(t, readTree(t, dest), s.files)

	fr := load(t, beta, sum.ID)
	if len(fr.layouts) != len(s.files) || len(fr.members) != len(s.files) {
		t.Fatalf("%d layouts and %d members for %d files", len(fr.layouts), len(fr.members), len(s.files))
	}
	obj, err := beta.Remote.Open(ctx, fr.o.RemotePath)
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Close()
	checked := 0
	for _, m := range fr.members {
		want := s.files[m.Path]
		l, ok := fr.layouts[m.Path]
		if !ok {
			t.Fatalf("no layout for %q", m.Path)
		}
		if l.Block != block || l.Offset != m.Offset || l.Packed != m.Packed || l.Size != uint64(len(want)) {
			t.Fatalf("layout %q = %+v, member %+v", m.Path, l, m)
		}
		if err := l.Check(); err != nil {
			t.Fatal(err)
		}
		if err := archive.CheckSealed(obj, l); err != nil {
			t.Fatal(err)
		}
		am := archive.Member{Path: m.Path, Offset: m.Offset, Packed: m.Packed, Size: m.Size, SHA256: m.SHA256, Mode: m.Mode}
		derived, err := archive.DeriveLayout(obj, block, am, fr.key)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(derived.Lens, l.Lens) || derived.SealedSHA256 != l.SealedSHA256 {
			t.Fatalf("derived layout for %q differs from the frozen one", m.Path)
		}
		var joined []byte
		for n := range l.Lens {
			p, err := archive.ReadBlock(obj, fr.key, l, n)
			if err != nil {
				t.Fatalf("%s block %d: %v", m.Path, n, err)
			}
			start, length := l.PlainRange(n)
			if !bytes.Equal(p, want[start:start+length]) {
				t.Fatalf("%s block %d differs from the source", m.Path, n)
			}
			joined = append(joined, p...)
		}
		if !bytes.Equal(joined, want) {
			t.Fatalf("%s: blocks joined differ from the source", m.Path)
		}
		if checked < 25 {
			got, _, err := thawMember(t, beta, sum.ID, m.Path)
			if err != nil {
				t.Fatalf("thaw member %q: %v", m.Path, err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("thaw member %q differs", m.Path)
			}
			checked++
		}
	}
}

func TestAutoBlockSizeForMedia(t *testing.T) {
	root := t.TempDir()
	k := identity(t)
	alpha := machine(t, root, k, "alpha")
	beta := machine(t, root, k, "beta")
	cases := []struct {
		name  string
		files tree
		want  int
	}{
		{"video", tree{"clip.MP4": random(30, 5<<20), "notes.txt": text(31, 100)}, archive.MediaBlock},
		{"documents", tree{"a.txt": text(32, 3<<20), "clip.mp3": random(33, 1<<20)}, archive.DefaultBlock},
	}
	for _, c := range cases {
		src := filepath.Join(t.TempDir(), c.name)
		writeTree(t, src, c.files)
		sum, err := alpha.Freeze(ctx, src, freezer.FreezeOptions{Namespace: "it", Name: c.name, Class: "cited"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := beta.Sync(ctx); err != nil {
			t.Fatal(err)
		}
		fr := load(t, beta, sum.ID)
		for path, l := range fr.layouts {
			if l.Block != c.want {
				t.Fatalf("%s/%s block = %d, want %d", c.name, path, l.Block, c.want)
			}
			plains, errs := readBlocks(t, beta, fr, l)
			var joined []byte
			for n := range plains {
				if errs[n] != nil {
					t.Fatal(errs[n])
				}
				joined = append(joined, plains[n]...)
			}
			if !bytes.Equal(joined, c.files[path]) {
				t.Fatalf("%s/%s blocks differ", c.name, path)
			}
		}
		dest := filepath.Join(t.TempDir(), "out")
		if _, err := beta.Thaw(ctx, sum.ID, dest); err != nil {
			t.Fatal(err)
		}
		sameTree(t, readTree(t, dest), c.files)
	}
	if _, err := alpha.Freeze(ctx, t.TempDir(), freezer.FreezeOptions{Namespace: "it", Name: "odd", Class: "cited", Block: 3 << 20}); err == nil {
		t.Fatal("3 MiB blocks accepted")
	}
}

func TestChunkProfiles(t *testing.T) {
	root := t.TempDir()
	k := identity(t)
	alpha := machine(t, root, k, "alpha")
	beta := machine(t, root, k, "beta")
	files := tree{"clip.mp4": random(40, 11<<20), "game.ff": random(41, 9<<20), "cover.jpg": random(42, 700<<10), "a.srt": text(43, 90)}
	src := filepath.Join(t.TempDir(), "mix")
	writeTree(t, src, files)
	for _, c := range []struct {
		name     string
		opts     freezer.FreezeOptions
		variable []string
	}{
		{"auto", freezer.FreezeOptions{}, []string{"clip.mp4", "cover.jpg", "game.ff"}},
		{"video", freezer.FreezeOptions{Profile: archive.ProfileVideo}, []string{"clip.mp4", "cover.jpg", "game.ff"}},
		{"archive", freezer.FreezeOptions{Profile: archive.ProfileArchive}, []string{"clip.mp4", "game.ff"}},
		{"fixed", freezer.FreezeOptions{Profile: archive.ProfileFixed}, nil},
		{"size", freezer.FreezeOptions{Block: 1 << 20}, nil},
	} {
		// New content each time, or the freeze reuses the last archive.
		files["a.srt"] = []byte("subtitles for " + c.name)
		writeTree(t, src, files)
		c.opts.Namespace, c.opts.Name, c.opts.Class, c.opts.Compression = "it", c.name, "cited", zstd.SpeedFastest
		sum, err := alpha.Freeze(ctx, src, c.opts)
		if err != nil {
			t.Fatal(err)
		}
		if sum.Status != "stored" {
			t.Fatalf("%s: %s", c.name, sum.Status)
		}
		if _, err := beta.Sync(ctx); err != nil {
			t.Fatal(err)
		}
		fr := load(t, beta, sum.ID)
		obj, err := beta.Remote.Open(ctx, fr.o.RemotePath)
		if err != nil {
			t.Fatal(err)
		}
		defer obj.Close()
		var variable []string
		for path, l := range fr.layouts {
			if l.Runs != nil {
				variable = append(variable, path)
			}
			want := files[path]
			off := uint64(len(want) / 3)
			got, err := archive.ReadRange(obj, fr.key, l, off, 300<<10)
			if err != nil || !bytes.Equal(got, want[off:min(int(off)+300<<10, len(want))]) {
				t.Fatalf("%s/%s range: %d bytes, %v", c.name, path, len(got), err)
			}
		}
		slices.Sort(variable)
		if !slices.Equal(variable, c.variable) {
			t.Fatalf("%s: variable blocks in %v, want %v", c.name, variable, c.variable)
		}
		if rep, err := beta.Verify(ctx, freezer.VerifyOptions{Ref: sum.ID, Full: true}); err != nil || rep.Failed != 0 {
			t.Fatalf("%s verify = %+v, %v", c.name, rep, err)
		}
		dest := filepath.Join(t.TempDir(), "out")
		if _, err := beta.Thaw(ctx, sum.ID, dest); err != nil {
			t.Fatal(err)
		}
		sameTree(t, readTree(t, dest), files)
	}
	for _, opts := range []freezer.FreezeOptions{{Profile: "tiny"}, {Profile: archive.ProfileVideo, Block: 1 << 20}} {
		opts.Namespace, opts.Name, opts.Class = "it", "bad", "cited"
		if _, err := alpha.Freeze(ctx, src, opts); !errors.Is(err, archive.ErrProfile) {
			t.Fatalf("%+v: %v", opts, err)
		}
	}
}

func TestSparseMultiGigabyte(t *testing.T) {
	if os.Getenv("FRIDGE_BIG") == "" {
		t.Skip("set FRIDGE_BIG=1 to freeze and thaw a 4 GiB sparse file")
	}
	root := t.TempDir()
	k := identity(t)
	alpha := machine(t, root, k, "alpha")
	beta := machine(t, root, k, "beta")
	src := filepath.Join(t.TempDir(), "sparse.img")
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	size := int64(4<<30) + 1
	if _, err := f.WriteAt([]byte("head"), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("x"), size-1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	wantSum := fileSHA(t, src)
	sum, err := alpha.Freeze(ctx, src, freezer.FreezeOptions{Namespace: "it", Name: "sparse", Class: "regenerable"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := beta.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "out.img")
	if _, err := beta.ThawMember(ctx, sum.ID, "sparse.img", dest); err != nil {
		t.Fatal(err)
	}
	if got := fileSHA(t, dest); got != wantSum {
		t.Fatalf("sparse thaw sha %s, want %s", got, wantSum)
	}
	fr := load(t, beta, sum.ID)
	l := fr.layouts["sparse.img"]
	if l.Block != archive.DefaultBlock || len(l.Lens) != 513 {
		t.Fatalf("layout block %d with %d blocks", l.Block, len(l.Lens))
	}
	obj, err := beta.Remote.Open(ctx, fr.o.RemotePath)
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Close()
	last, err := archive.ReadBlock(obj, fr.key, l, len(l.Lens)-1)
	if err != nil || !bytes.Equal(last, []byte("x")) {
		t.Fatalf("last block = %q, %v", last, err)
	}
}

func fileSHA(t *testing.T, path string) string {
	t.Helper()
	in, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	h := sha256.New()
	if _, err := io.Copy(h, in); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(h.Sum(nil))
}
