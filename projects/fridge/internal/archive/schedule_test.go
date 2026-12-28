package archive

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
)

const (
	kib = 1 << 10
	mib = 1 << 20
)

func TestPlansPerProfile(t *testing.T) {
	cases := []struct {
		profile Profile
		path    string
		size    uint64
		block   int
		want    []Run
	}{
		{ProfileAuto, "a/clip.MP4", 100 * mib, MediaBlock, []Run{
			{256 * kib, 2}, {512 * kib, 1}, {mib, 1}, {2 * mib, 1}, {4 * mib, 23}, {2 * mib, 1}, {mib, 1}, {512 * kib, 1}, {256 * kib, 2}}},
		{ProfileAuto, "clip.webm", 3 * mib, MediaBlock, []Run{{256 * kib, 2}, {512 * kib, 1}, {mib, 2}}},
		{ProfileAuto, "song.flac", mib + 5, MediaBlock, []Run{{256 * kib, 2}, {512 * kib, 1}, {5, 1}}},
		{ProfileAuto, "photo.jpg", 512 * kib, MediaBlock, nil},
		{ProfileAuto, "set.wav", 65 * mib, MediaBlock, []Run{
			{256 * kib, 2}, {512 * kib, 1}, {mib, 1}, {2 * mib, 1}, {4 * mib, 14}, {3 * mib, 1}, {mib, 1}, {512 * kib, 1}, {256 * kib, 2}}},
		{ProfileAuto, "notes.txt", mib, DefaultBlock, []Run{{256 * kib, 2}, {512 * kib, 1}}},
		{ProfileAuto, "pack.ff", 256 * mib, DefaultBlock, nil},
		{ProfileAuto, "pack.ff", 256 * mib, MediaBlock, []Run{{8 * mib, 32}}},
		{ProfileAuto, "unknown", 9 * mib, DefaultBlock, nil},
		{ProfileVideo, "pack.ff", mib, DefaultBlock, []Run{{256 * kib, 2}, {512 * kib, 1}}},
		{ProfileSmall, "pack.ff", 2 * mib, DefaultBlock, []Run{{256 * kib, 2}, {512 * kib, 3}}},
		{ProfileArchive, "clip.mp4", 17 * mib, MediaBlock, []Run{{8 * mib, 2}, {mib, 1}}},
		{ProfileFixed, "clip.mp4", 100 * mib, MediaBlock, nil},
		{"", "clip.mp4", 100 * mib, MediaBlock, nil},
		{ProfileAuto, "empty.mp4", 0, MediaBlock, nil},
	}
	for _, c := range cases {
		if got := c.profile.Plan(c.path, c.size, c.block); !slices.Equal(got, c.want) {
			t.Errorf("%s %s %d = %v, want %v", c.profile, c.path, c.size, got, c.want)
		}
	}
}

func TestPlansCoverEverySizeAndMapOffsets(t *testing.T) {
	var sizes []uint64
	for _, edge := range []uint64{1, 256 * kib, 512 * kib, mib, 2 * mib, 4 * mib, 6 * mib, 8 * mib, 10 * mib, 64 * mib, 5 << 30} {
		sizes = append(sizes, edge-1, edge, edge+1)
	}
	for _, profile := range []Profile{ProfileVideo, ProfileSmall, ProfileArchive} {
		for _, size := range sizes {
			runs := profile.Plan("x", size, 64*kib)
			if runs == nil {
				continue
			}
			blocks, err := checkRuns(runs, size)
			if err != nil {
				t.Fatalf("%s %d: %v", profile, size, err)
			}
			l := Layout{Size: size, Runs: runs}
			var next uint64
			for n := range int(blocks) {
				start, length := l.PlainRange(n)
				if start != next || length == 0 || length > MaxBlock {
					t.Fatalf("%s %d: block %d is %d+%d, want start %d", profile, size, n, start, length, next)
				}
				if l.BlockFor(start) != n || l.BlockFor(start+length-1) != n {
					t.Fatalf("%s %d: offsets of block %d map elsewhere", profile, size, n)
				}
				next = start + length
			}
			if start, length := l.PlainRange(int(blocks)); next != size || start != size || length != 0 || l.BlockFor(size+9) != int(blocks)-1 {
				t.Fatalf("%s %d: blocks end at %d", profile, size, next)
			}
		}
	}
}

func TestBadRunsAreRejected(t *testing.T) {
	for _, runs := range [][]Run{
		{}, {{0, 1}}, {{100, 0}}, {{MaxBlock + 1, 1}}, {{50, 1}}, {{100, 2}},
		{{MaxBlock, 1<<32 - 1}, {MaxBlock, 1<<32 - 1}}, {{100, 1}, {1, 1}},
	} {
		if _, err := checkRuns(runs, 100); !errors.Is(err, ErrLayout) {
			t.Errorf("%v: %v", runs, err)
		}
	}
}

type countingAt struct {
	r     io.ReaderAt
	reads int
	bytes int64
}

func (c *countingAt) ReadAt(p []byte, off int64) (int, error) {
	n, err := c.r.ReadAt(p, off)
	c.reads++
	c.bytes += int64(n)
	return n, err
}

func TestVariableBlocksRoundTrip(t *testing.T) {
	files := map[string][]byte{
		"clip.mp4":  noise(1, 9*mib+77),
		"empty.mp4": {},
		"game.ff":   noise(2, 3*mib),
		"log.json":  bytes.Repeat([]byte(`{"cozy":"fridge"}`), 90000),
		"tiny.srt":  []byte("1"),
	}
	src := t.TempDir()
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(src, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	key, wrapped := fixedDataKey(t, 4)
	var first []byte
	for _, workers := range []int{1, 4} {
		path := filepath.Join(t.TempDir(), "a.cold")
		res, err := pack(src, path, Options{Block: MediaBlock, Profile: ProfileAuto, Level: 1, Keys: testKeys(t), Workers: workers}, key, wrapped)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if first == nil {
			first = raw
		} else if !bytes.Equal(first, raw) {
			t.Fatal("archives differ between worker counts")
		}
		a, err := Open(bytes.NewReader(raw), int64(len(raw)), testKeys(t))
		if err != nil {
			t.Fatal(err)
		}
		rng := rand.New(rand.NewSource(1))
		for i, m := range a.Members {
			want := files[m.Path]
			if !slices.Equal(m.Runs, res.Members[i].Runs) {
				t.Fatalf("%s: index runs %v, packed %v", m.Path, m.Runs, res.Members[i].Runs)
			}
			if variable := m.Runs != nil; variable != (len(want) > 512*kib) {
				t.Fatalf("%s: runs %v", m.Path, m.Runs)
			}
			for _, w := range []int{1, 4} {
				var out bytes.Buffer
				section := io.NewSectionReader(bytes.NewReader(raw), int64(m.Offset), int64(m.Packed))
				if err := decodeMember(section, &out, m, a.aead, nil, w); err != nil || !bytes.Equal(out.Bytes(), want) {
					t.Fatalf("%s with %d workers: %v", m.Path, w, err)
				}
			}
			l := res.Members[i].Layout(res.Block)
			derived, err := a.Layout(m)
			if err != nil || !slices.Equal(derived.Lens, l.Lens) || !slices.Equal(derived.Runs, l.Runs) {
				t.Fatalf("%s derived layout: %v", m.Path, err)
			}
			for range 12 {
				off := rng.Uint64() % uint64(len(want)+1)
				length := rng.Uint64() % (3 * mib)
				in := &countingAt{r: bytes.NewReader(raw)}
				got, err := ReadRange(in, key, l, off, length)
				if err != nil || !bytes.Equal(got, want[off:min(off+length, uint64(len(want)))]) || in.reads > 1 {
					t.Fatalf("%s range %d+%d: %d bytes in %d reads, %v", m.Path, off, length, len(got), in.reads, err)
				}
			}
		}
	}
}

func TestFixedArchivesKeepTheLegacyIndex(t *testing.T) {
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "clip.mp4"), noise(5, 3*mib), 0o600); err != nil {
		t.Fatal(err)
	}
	key, wrapped := fixedDataKey(t, 5)
	pack1 := func(profile Profile) (*Archive, []byte) {
		path := filepath.Join(t.TempDir(), "a.cold")
		if _, err := pack(src, path, Options{Block: mib, Profile: profile, Level: 1, Keys: testKeys(t)}, key, wrapped); err != nil {
			t.Fatal(err)
		}
		raw, _ := os.ReadFile(path)
		a, err := Open(bytes.NewReader(raw), int64(len(raw)), testKeys(t))
		if err != nil {
			t.Fatal(err)
		}
		return a, raw
	}
	legacy, legacyRaw := pack1("")
	fixed, fixedRaw := pack1(ProfileFixed)
	if !bytes.Equal(legacyRaw, fixedRaw) || legacy.Members[0].Runs != nil || fixed.Members[0].Runs != nil {
		t.Fatal("fixed profile changed the archive")
	}
	if adaptive, _ := pack1(ProfileAuto); adaptive.Members[0].Runs == nil {
		t.Fatal("auto profile recorded no block sizes")
	}
}

// Reports how many sealed bytes a reader needs before it can hand over the first 256 KiB.
func TestStartupCost(t *testing.T) {
	path := filepath.Join(t.TempDir(), "film.mp4")
	if err := os.WriteFile(path, noise(6, 24*mib), 0o600); err != nil {
		t.Fatal(err)
	}
	key, wrapped := fixedDataKey(t, 6)
	need := map[string]int64{}
	for name, o := range map[string]Options{
		"fixed-8MiB": {Block: DefaultBlock}, "fixed-2MiB": {Block: MediaBlock}, "auto": {Block: MediaBlock, Profile: ProfileAuto},
	} {
		o.Keys, o.Level = testKeys(t), 1
		dst := filepath.Join(t.TempDir(), "a.cold")
		res, err := pack(path, dst, o, key, wrapped)
		if err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(dst)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		l := res.Members[0].Layout(res.Block)
		head, tail, middle := &countingAt{r: f}, &countingAt{r: f}, &countingAt{r: f}
		for _, read := range []struct {
			in  *countingAt
			off uint64
		}{{head, 0}, {tail, 24*mib - 256*kib}, {middle, 12 * mib}} {
			if _, err := ReadRange(read.in, key, l, read.off, 256*kib); err != nil {
				t.Fatal(err)
			}
		}
		need[name] = head.bytes
		t.Logf("%-10s blocks=%-3d head=%-8d tail=%-8d middle=%d", name, len(l.Lens), head.bytes, tail.bytes, middle.bytes)
	}
	if need["auto"] > 257*kib || need["fixed-2MiB"] < 2*mib {
		t.Fatalf("first 256 KiB cost %v", need)
	}
}

func TestRunTotalsCannotWrap(t *testing.T) {
	const size = uint64(math.MaxUint64)
	longest := Run{MaxBlock, math.MaxUint32}
	bytesPer := uint64(longest[0]) * uint64(longest[1])
	var runs []Run
	var wrapped uint64
	for range 513 {
		runs = append(runs, longest)
		wrapped += bytesPer
	}
	if wrapped >= 512*bytesPer {
		t.Fatal("513 runs no longer pass 2^64")
	}
	if _, err := checkRuns(runs, size); !errors.Is(err, ErrLayout) {
		t.Fatalf("513 runs: %v", err)
	}
	// Going around once and stopping exactly at size is what an unchecked sum accepts.
	for ; size-wrapped >= bytesPer; wrapped += bytesPer {
		runs = append(runs, longest)
	}
	left := size - wrapped
	runs = append(runs, Run{MaxBlock, uint32(left / MaxBlock)}, Run{uint32(left % MaxBlock), 1})
	if _, err := checkRuns(runs, size); !errors.Is(err, ErrLayout) {
		t.Fatalf("%d runs that wrap to the member size: %v", len(runs), err)
	}
}

func TestEmptySchedulesAreRejected(t *testing.T) {
	enc, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	openIndex := func(schedules string) (*Archive, error) {
		raw := `{"block":1024,"dict_id":null,"format":1,"members":[{"path":"p","offset":0,"packed":0,"size":0,"sha256":"","mode":"zstd"}]` + schedules + `}`
		file := enc.EncodeAll([]byte(raw), nil)
		footer := make([]byte, footerSize)
		copy(footer, MagicPlain)
		binary.LittleEndian.PutUint64(footer[16:], uint64(len(file)))
		file = append(file, footer...)
		return Open(bytes.NewReader(file), int64(len(file)), nil)
	}
	for _, schedules := range []string{``, `,"schedules":{}`, `,"schedules":{"other":[]}`} {
		if a, err := openIndex(schedules); err != nil || a.Members[0].Runs != nil {
			t.Fatalf("%q: %v", schedules, err)
		}
	}
	for _, schedules := range []string{`,"schedules":{"p":[]}`, `,"schedules":{"p":null}`} {
		if _, err := openIndex(schedules); !errors.Is(err, ErrLayout) {
			t.Errorf("%q: %v", schedules, err)
		}
	}
	if err := (Layout{Path: "p", Mode: "sealed-zstd", Block: 1024, Runs: []Run{}, SealedSHA256: strings.Repeat("a", 64)}).Check(); !errors.Is(err, ErrLayout) {
		t.Errorf("empty runs in a layout: %v", err)
	}
}
