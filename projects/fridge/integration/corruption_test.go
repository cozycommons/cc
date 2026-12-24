package integration

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

type fixture struct {
	root   string
	k      *keys.Keyring
	alpha  *freezer.Freezer
	beta   *freezer.Freezer
	files  tree
	id     string
	fr     frozen
	good   []byte
	remote string
}

func corruptionFiles(seed uint64) tree {
	return tree{
		"big.bin":   random(seed, 5*block+100),
		"small.txt": text(seed+1, 100),
		"zero":      {},
	}
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fx := &fixture{root: t.TempDir(), k: identity(t), files: corruptionFiles(40)}
	fx.alpha = machine(t, fx.root, fx.k, "alpha")
	fx.beta = machine(t, fx.root, fx.k, "beta")
	src := filepath.Join(t.TempDir(), "src")
	writeTree(t, src, fx.files)
	sum, err := fx.alpha.Freeze(ctx, src, freezer.FreezeOptions{Namespace: "it", Name: "victim", Class: "irreplaceable", Block: block})
	if err != nil {
		t.Fatal(err)
	}
	fx.id = sum.ID
	if _, err := fx.beta.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	fx.fr = load(t, fx.beta, fx.id)
	fx.remote = filepath.Join(fx.root, filepath.FromSlash(fx.fr.o.RemotePath))
	if fx.good, err = os.ReadFile(fx.remote); err != nil {
		t.Fatal(err)
	}
	return fx
}

func (fx *fixture) put(t *testing.T, data []byte) {
	t.Helper()
	if err := os.WriteFile(fx.remote, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

type region struct {
	name  string
	start int
	end   int
}

func (fx *fixture) regions() []region {
	wrapped := int(binary.LittleEndian.Uint32(fx.good[8:12]))
	size := len(fx.good)
	indexOffset := int(binary.LittleEndian.Uint64(fx.good[size-16:]))
	out := []region{
		{"key-magic", 0, 8},
		{"key-length", 8, 12},
		{"key-wrapped", 12, 12 + wrapped},
	}
	for _, m := range fx.fr.members {
		l := fx.fr.layouts[m.Path]
		offs := l.Offsets()
		for n := range l.Lens {
			out = append(out,
				region{fmt.Sprintf("%s-prefix-%d", m.Path, n), int(offs[n]), int(offs[n]) + 4},
				region{fmt.Sprintf("%s-block-%d", m.Path, n), int(offs[n]) + 4, int(offs[n+1])})
		}
	}
	return append(out,
		region{"index", indexOffset, size - 24},
		region{"footer-magic", size - 24, size - 16},
		region{"footer-offset", size - 16, size - 8},
		region{"footer-length", size - 8, size})
}

func overlaps(a region, start, end int) bool {
	return a.start < end && start < a.end
}

var integrity = []error{
	archive.ErrAuth, archive.ErrTruncated, archive.ErrBadLength, archive.ErrChecksum,
	archive.ErrKeyHeader, archive.ErrIndex, archive.ErrNotArchive, archive.ErrLayout, freezer.ErrMismatch,
}

func expectMember(r region) []error {
	switch {
	case strings.HasPrefix(r.name, "key-"):
		return []error{archive.ErrKeyHeader}
	case r.name == "index":
		return []error{archive.ErrIndex}
	case strings.HasPrefix(r.name, "footer-"):
		return []error{archive.ErrNotArchive}
	case strings.Contains(r.name, "-prefix-"):
		return []error{archive.ErrAuth, archive.ErrBadLength, archive.ErrTruncated}
	default:
		return []error{archive.ErrAuth}
	}
}

func expectUnpack(r region) []error {
	if strings.HasPrefix(r.name, "key-") {
		return []error{archive.ErrKeyHeader, keys.ErrNotRecipient}
	}
	return expectMember(r)
}

func expectBlock(r region) []error {
	if strings.Contains(r.name, "-prefix-") {
		return []error{archive.ErrBadLength}
	}
	return []error{archive.ErrAuth}
}

func (fx *fixture) memberRegion(m catalog.Member) region {
	return region{m.Path, int(m.Offset), int(m.Offset + m.Packed)}
}

func (fx *fixture) checkDamaged(t *testing.T, r region) {
	t.Helper()
	global := !strings.Contains(r.name, "-prefix-") && !strings.Contains(r.name, "-block-")

	dest := filepath.Join(t.TempDir(), "thaw")
	_, err := fx.beta.Thaw(ctx, fx.id, dest)
	wantErr(t, "full thaw", err, freezer.ErrMismatch)
	if got := readTree(t, dest); len(got) != 0 {
		t.Fatalf("full thaw wrote %v", names(got))
	}

	local := filepath.Join(t.TempDir(), "copy.cold")
	copyFile(t, fx.remote, local)
	unpacked := filepath.Join(t.TempDir(), "unpacked")
	_, err = archive.Unpack(local, unpacked, fx.k, nil)
	wantErr(t, "unpack without the catalog", err, expectUnpack(r)...)
	subsetOf(t, readTree(t, unpacked), fx.files)

	for _, m := range fx.fr.members {
		got, _, err := thawMember(t, fx.beta, fx.id, m.Path)
		hit := global || overlaps(fx.memberRegion(m), r.start, r.end)
		if hit {
			wantErr(t, "thaw member "+m.Path, err, expectMember(r)...)
			if !strings.Contains(err.Error(), fx.fr.o.RemotePath) {
				t.Fatalf("error does not name the archive: %v", err)
			}
			if !global && !strings.Contains(err.Error(), m.Path) {
				t.Fatalf("error does not name the member: %v", err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("thaw member %s outside the damage: %v", m.Path, err)
		}
		if !bytes.Equal(got, fx.files[m.Path]) {
			t.Fatalf("thaw member %s returned wrong bytes", m.Path)
		}
	}

	for _, m := range fx.fr.members {
		l := fx.fr.layouts[m.Path]
		offs := l.Offsets()
		plains, errs := readBlocks(t, fx.beta, fx.fr, l)
		for n := range l.Lens {
			what := fmt.Sprintf("read block %d of %s", n, m.Path)
			if overlaps(r, int(offs[n]), int(offs[n+1])) {
				wantErr(t, what, errs[n], expectBlock(r)...)
				if !strings.Contains(errs[n].Error(), fmt.Sprintf("block %d of %s", n, m.Path)) {
					t.Fatalf("%s: error does not name the block: %v", what, errs[n])
				}
				continue
			}
			if errs[n] != nil {
				t.Fatalf("%s outside the damage: %v", what, errs[n])
			}
			start, length := l.PlainRange(n)
			if !bytes.Equal(plains[n], fx.files[m.Path][start:start+length]) {
				t.Fatalf("%s returned wrong bytes", what)
			}
		}
	}
}

func TestBitFlipInEveryRegion(t *testing.T) {
	fx := newFixture(t)
	for _, r := range fx.regions() {
		positions := []int{r.start, (r.start + r.end) / 2, r.end - 1}
		for _, pos := range positions {
			for _, bit := range []byte{0x01, 0x80} {
				t.Run(fmt.Sprintf("%s@%d^%02x", r.name, pos, bit), func(t *testing.T) {
					bad := bytes.Clone(fx.good)
					bad[pos] ^= bit
					fx.put(t, bad)
					defer fx.put(t, fx.good)
					fx.checkDamaged(t, region{r.name, pos, pos + 1})
				})
			}
		}
	}
}

func TestSwappedBlocksFail(t *testing.T) {
	fx := newFixture(t)
	l := fx.fr.layouts["big.bin"]
	offs := l.Offsets()
	if l.Lens[1] != l.Lens[2] {
		t.Fatalf("blocks 1 and 2 differ in length: %v", l.Lens)
	}
	bad := bytes.Clone(fx.good)
	b1 := bytes.Clone(fx.good[offs[1]:offs[2]])
	copy(bad[offs[1]:offs[2]], fx.good[offs[2]:offs[3]])
	copy(bad[offs[2]:offs[3]], b1)
	fx.put(t, bad)
	fx.checkDamaged(t, region{"big.bin-block-1", int(offs[1]) + 4, int(offs[3])})
}

func TestMemberSwappedFromAnotherArchiveFails(t *testing.T) {
	fx := newFixture(t)
	other := corruptionFiles(90)
	src := filepath.Join(t.TempDir(), "other")
	writeTree(t, src, other)
	sum, err := fx.alpha.Freeze(ctx, src, freezer.FreezeOptions{Namespace: "it", Name: "donor", Class: "cited", Block: block})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fx.beta.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	donor := load(t, fx.beta, sum.ID)
	mine, theirs := fx.fr.layouts["big.bin"], donor.layouts["big.bin"]
	if mine.Offset != theirs.Offset || mine.Packed != theirs.Packed {
		t.Fatalf("donor member is not aligned: %+v vs %+v", mine, theirs)
	}
	donorBytes, err := os.ReadFile(filepath.Join(fx.root, filepath.FromSlash(donor.o.RemotePath)))
	if err != nil {
		t.Fatal(err)
	}
	bad := bytes.Clone(fx.good)
	copy(bad[mine.Offset:mine.Offset+mine.Packed], donorBytes[theirs.Offset:theirs.Offset+theirs.Packed])
	fx.put(t, bad)
	fx.checkDamaged(t, region{"big.bin-block-0", int(mine.Offset) + 4, int(mine.Offset + mine.Packed)})
	obj, err := fx.beta.Remote.Open(ctx, fx.fr.o.RemotePath)
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Close()
	wantErr(t, "sealed sha of the swapped member", archive.CheckSealed(obj, mine), archive.ErrChecksum)
}

func TestTruncationAtEveryBlockBoundary(t *testing.T) {
	fx := newFixture(t)
	cuts := map[int]bool{0: true, 12: true, len(fx.good) - 24: true, len(fx.good) - 1: true}
	for _, l := range fx.fr.layouts {
		for _, off := range l.Offsets() {
			cuts[int(off)] = true
			cuts[int(off)+4] = true
		}
	}
	for cut := range cuts {
		t.Run(fmt.Sprint(cut), func(t *testing.T) {
			fx.put(t, fx.good[:cut])
			defer fx.put(t, fx.good)
			dest := filepath.Join(t.TempDir(), "thaw")
			_, err := fx.beta.Thaw(ctx, fx.id, dest)
			wantErr(t, "full thaw", err, freezer.ErrMismatch)
			if got := readTree(t, dest); len(got) != 0 {
				t.Fatalf("full thaw wrote %v", names(got))
			}
			local := filepath.Join(t.TempDir(), "copy.cold")
			copyFile(t, fx.remote, local)
			_, err = archive.Unpack(local, filepath.Join(t.TempDir(), "u"), fx.k, nil)
			wantErr(t, "unpack truncated", err, archive.ErrNotArchive, archive.ErrKeyHeader, archive.ErrIndex)
			for _, m := range fx.fr.members {
				_, _, err := thawMember(t, fx.beta, fx.id, m.Path)
				wantErr(t, "thaw member "+m.Path, err, freezer.ErrMismatch)
				l := fx.fr.layouts[m.Path]
				offs := l.Offsets()
				plains, errs := readBlocks(t, fx.beta, fx.fr, l)
				for n := range l.Lens {
					if int(offs[n+1]) > cut {
						wantErr(t, fmt.Sprintf("block %d of %s", n, m.Path), errs[n], archive.ErrTruncated)
						continue
					}
					start, length := l.PlainRange(n)
					if errs[n] != nil || !bytes.Equal(plains[n], fx.files[m.Path][start:start+length]) {
						t.Fatalf("block %d of %s before the cut: %v", n, m.Path, errs[n])
					}
				}
			}
		})
	}
}

func TestDroppedFinalBlockFailsOnRandomAccess(t *testing.T) {
	fx := newFixture(t)
	l := fx.fr.layouts["big.bin"]
	short := l
	short.Lens = l.Lens[:len(l.Lens)-1]
	short.Size = uint64(len(short.Lens) * block)
	short.Packed = short.Offsets()[len(short.Lens)] - short.Offset
	obj, err := fx.beta.Remote.Open(ctx, fx.fr.o.RemotePath)
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Close()
	_, err = archive.ReadBlock(obj, fx.fr.key, short, len(short.Lens)-1)
	wantErr(t, "block read as final when it is not", err, archive.ErrAuth)
}

func TestWrongIdentity(t *testing.T) {
	fx := newFixture(t)
	stranger := machine(t, fx.root, identity(t), "stranger")
	_, err := stranger.Sync(ctx)
	wantErr(t, "sync with a stranger's identity", err, keys.ErrNotRecipient)
	if found, _ := stranger.Catalog.Find("victim", 10); len(found) != 0 {
		t.Fatalf("stranger catalog holds %v", found)
	}

	fx.beta.Keys = identity(t)
	dest := filepath.Join(t.TempDir(), "thaw")
	_, err = fx.beta.Thaw(ctx, fx.id, dest)
	wantErr(t, "thaw with the wrong identity", err, keys.ErrNotRecipient)
	if got := readTree(t, dest); len(got) != 0 {
		t.Fatalf("thaw wrote %v", names(got))
	}
	for _, m := range fx.fr.members {
		_, _, err := thawMember(t, fx.beta, fx.id, m.Path)
		wantErr(t, "thaw member with the wrong identity", err, keys.ErrNotRecipient)
	}
	_, err = fx.beta.DataKey(ctx, fx.fr.o)
	wantErr(t, "data key with the wrong identity", err, keys.ErrNotRecipient)
	fx.beta.Keys = nil
	_, _, err = thawMember(t, fx.beta, fx.id, "small.txt")
	wantErr(t, "thaw member without an identity", err, archive.ErrNeedsKey)
}

func TestExistingOutputIsNeverReplaced(t *testing.T) {
	fx := newFixture(t)
	target := filepath.Join(t.TempDir(), "keep.bin")
	if _, err := fx.beta.ThawMember(ctx, fx.id, "big.bin", target); err != nil {
		t.Fatal(err)
	}
	bad := bytes.Clone(fx.good)
	bad[fx.fr.layouts["big.bin"].Offset+40] ^= 1
	fx.put(t, bad)
	_, err := fx.beta.ThawMember(ctx, fx.id, "big.bin", target)
	wantErr(t, "thaw over an existing file", err, archive.ErrExists)
	if got, _ := os.ReadFile(target); !bytes.Equal(got, fx.files["big.bin"]) {
		t.Fatal("existing good output was changed")
	}
	dest := filepath.Join(t.TempDir(), "dest")
	writeTree(t, dest, tree{"small.txt": []byte("mine")})
	fx.put(t, fx.good)
	_, err = fx.beta.Thaw(ctx, fx.id, dest)
	wantErr(t, "thaw over an existing tree", err, archive.ErrExists)
	sameTree(t, readTree(t, dest), tree{"small.txt": []byte("mine")})
}

func segmentNames(t *testing.T, fx *fixture) []string {
	t.Helper()
	infos, err := fx.alpha.Remote.List(ctx, freezer.Segments)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, i := range infos {
		out = append(out, i.Path)
	}
	return out
}

func TestCatalogSegmentBitFlips(t *testing.T) {
	fx := newFixture(t)
	segs := segmentNames(t, fx)
	if len(segs) != 1 {
		t.Fatalf("segments = %v", segs)
	}
	path := filepath.Join(fx.root, filepath.FromSlash(segs[0]))
	good, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	headerEnd := bytes.Index(good, []byte("\n--- ")) + 1
	macEnd := headerEnd + bytes.IndexByte(good[headerEnd:], '\n') + 1
	cases := []struct {
		name string
		pos  int
		want []error
	}{
		{"age-magic", 0, []error{catalog.ErrBadSegment}},
		{"stanza", headerEnd / 2, []error{catalog.ErrBadSegment, keys.ErrNotRecipient}},
		{"header-mac", headerEnd + 6, []error{catalog.ErrBadSegment}},
		{"payload-nonce", macEnd + 2, []error{catalog.ErrBadSegment}},
		{"payload", (macEnd + len(good)) / 2, []error{catalog.ErrBadSegment}},
		{"payload-tag", len(good) - 1, []error{catalog.ErrBadSegment}},
	}
	fresh := machine(t, fx.root, fx.k, "fresh")
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			bad := bytes.Clone(good)
			bad[c.pos] ^= 0x04
			if err := os.WriteFile(path, bad, 0o644); err != nil {
				t.Fatal(err)
			}
			defer os.WriteFile(path, good, 0o644)
			_, err := fresh.Sync(ctx)
			wantErr(t, "sync", err, c.want...)
			if !strings.Contains(err.Error(), filepath.Base(segs[0])) {
				t.Fatalf("error does not name the segment: %v", err)
			}
			if objs, _ := fresh.Catalog.List(""); len(objs) != 0 {
				t.Fatalf("damaged segment applied %d objects", len(objs))
			}
		})
	}
	if res, err := fresh.Sync(ctx); err != nil || res.SegmentsApplied != 1 {
		t.Fatalf("sync after repair = %+v, %v", res, err)
	}
}

func reseal(t *testing.T, fx *fixture, name string, edit func([]catalog.Record) []catalog.Record) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(fx.root, filepath.FromSlash(segmentNames(t, fx)[0])))
	if err != nil {
		t.Fatal(err)
	}
	body, err := fx.k.Open(raw)
	if err != nil {
		t.Fatal(err)
	}
	records, err := catalog.ParseSegment(body)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := catalog.EncodeSegment(edit(records))
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := fx.k.Seal(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fx.root, filepath.FromSlash(freezer.Segments), name), sealed, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestReplayedSegments(t *testing.T) {
	fx := newFixture(t)
	first := segmentNames(t, fx)[0]
	copyFile(t, filepath.Join(fx.root, filepath.FromSlash(first)), filepath.Join(fx.root, filepath.FromSlash(freezer.Segments), "29991231T000000000000Z-replay-00000000.jsonl"))
	res, err := fx.beta.Sync(ctx)
	if err != nil || res.SegmentsApplied != 1 {
		t.Fatalf("identical replay = %+v, %v", res, err)
	}
	objs, err := fx.beta.Catalog.List("")
	if err != nil || len(objs) != 1 {
		t.Fatalf("objects after replay = %d, %v", len(objs), err)
	}
	dest := filepath.Join(t.TempDir(), "thaw")
	if _, err := fx.beta.Thaw(ctx, fx.id, dest); err != nil {
		t.Fatal(err)
	}
	sameTree(t, readTree(t, dest), fx.files)

	reseal(t, fx, "29991231T000000000001Z-forged-00000000.jsonl", func(rs []catalog.Record) []catalog.Record {
		rs[0].SHA256 = strings.Repeat("0", 64)
		return rs
	})
	_, err = fx.beta.Sync(ctx)
	wantErr(t, "replay that redefines an object", err, catalog.ErrBadSegment)
	fresh := machine(t, fx.root, fx.k, "fresh")
	_, err = fresh.Sync(ctx)
	wantErr(t, "fresh sync of a redefinition", err, catalog.ErrBadSegment)
	os.Remove(filepath.Join(fx.root, filepath.FromSlash(freezer.Segments), "29991231T000000000001Z-forged-00000000.jsonl"))

	reseal(t, fx, "29991231T000000000002Z-badlens-00000000.jsonl", func(rs []catalog.Record) []catalog.Record {
		rs[0].ID = "feedfacefeedface"
		var meta map[string]map[string]any
		if err := json.Unmarshal(rs[0].Meta, &meta); err != nil {
			t.Fatal(err)
		}
		blocks := meta["fridge"]["blocks"].(map[string]any)
		members := blocks["members"].(map[string]any)
		big := members["big.bin"].(map[string]any)
		big["lens"] = archive.EncodeLens([]uint32{1, 2, 3})
		raw, err := json.Marshal(meta)
		if err != nil {
			t.Fatal(err)
		}
		rs[0].Meta = raw
		return rs
	})
	_, err = fx.beta.Sync(ctx)
	wantErr(t, "segment with inconsistent block lengths", err, catalog.ErrBadSegment)
	if o, _ := fx.beta.Catalog.Object("feedfacefeedface"); o != nil {
		t.Fatal("inconsistent segment was applied")
	}
}

func TestOtherArchiveAtTheObjectPath(t *testing.T) {
	fx := newFixture(t)
	for seed := uint64(100); seed < 140; seed++ {
		src := filepath.Join(t.TempDir(), "donor")
		writeTree(t, src, tree{"big.bin": random(seed, 5*block+100), "small.txt": fx.files["small.txt"], "zero": {}})
		sum, err := fx.alpha.Freeze(ctx, src, freezer.FreezeOptions{Namespace: "it", Name: fmt.Sprintf("donor-%d", seed), Class: "cited", Block: block})
		if err != nil {
			t.Fatal(err)
		}
		if sum.Packed != int64(len(fx.good)) {
			continue
		}
		donor, err := os.ReadFile(filepath.Join(fx.root, filepath.FromSlash(sum.RemotePath)))
		if err != nil {
			t.Fatal(err)
		}
		fx.put(t, donor)
		dest := filepath.Join(t.TempDir(), "thaw")
		_, err = fx.beta.Thaw(ctx, fx.id, dest)
		wantErr(t, "full thaw", err, freezer.ErrMismatch)
		for _, m := range fx.fr.members {
			_, _, err := thawMember(t, fx.beta, fx.id, m.Path)
			wantErr(t, "thaw member "+m.Path, err, archive.ErrKeyHeader, archive.ErrIndex)
		}
		return
	}
	t.Fatal("no same-size donor archive in 40 seeds")
}
