package archive

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
	"golang.org/x/crypto/chacha20poly1305"

	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

const fixtures = "../../testdata/cold"

func writeTree(t *testing.T, root string) {
	t.Helper()
	files := map[string][]byte{
		"saves/slot1.sav": bytes.Repeat([]byte("fixture save line "), 40000),
		"empty.bin":       {},
		"tiny.txt":        []byte("x"),
	}
	for rel, data := range files {
		path := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func assertSameTree(t *testing.T, want, got string) {
	t.Helper()
	err := filepath.WalkDir(want, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(want, path)
		a, _ := os.ReadFile(path)
		b, err := os.ReadFile(filepath.Join(got, rel))
		if err != nil {
			t.Errorf("missing %s", rel)
			return nil
		}
		if !bytes.Equal(a, b) {
			t.Errorf("%s differs", rel)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func testKeys(t *testing.T) *keys.Keyring {
	t.Helper()
	k, err := keys.Load(filepath.Join(fixtures, "TEST-ONLY-identity.txt"), filepath.Join(t.TempDir(), "none"))
	if err != nil || k == nil {
		t.Fatalf("load test identity: %v", err)
	}
	return k
}

func TestReadsArchivesWrittenByCold(t *testing.T) {
	k := testKeys(t)
	for _, name := range []string{"plain.cold", "sealed.cold"} {
		dest := t.TempDir()
		members, err := Unpack(filepath.Join(fixtures, name), dest, k, nil)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if len(members) != 3 {
			t.Fatalf("%s: %d members", name, len(members))
		}
		assertSameTree(t, filepath.Join(fixtures, "tree"), dest)
	}
}

func TestRoundTripPlainAndSealed(t *testing.T) {
	src := t.TempDir()
	writeTree(t, src)
	for _, k := range []*keys.Keyring{nil, testKeys(t)} {
		dir := t.TempDir()
		path := filepath.Join(dir, "a.cold")
		res, err := Pack(src, path, Options{Block: 64 << 10, Keys: k})
		if err != nil {
			t.Fatal(err)
		}
		if res.Sealed != (k != nil) || res.Packed >= res.Unpacked/20 {
			t.Fatalf("sealed=%v packed=%d unpacked=%d", res.Sealed, res.Packed, res.Unpacked)
		}
		got, _ := SHA256File(path)
		if got != res.SHA256 {
			t.Fatal("archive sha256 mismatch")
		}
		raw, _ := os.ReadFile(path)
		if k != nil && bytes.Contains(raw, []byte("fixture save line")) {
			t.Fatal("plaintext visible in sealed archive")
		}
		dest := filepath.Join(dir, "out")
		if _, err := Unpack(path, dest, k, nil); err != nil {
			t.Fatal(err)
		}
		assertSameTree(t, src, dest)
		if _, err := Unpack(path, dest, k, nil); !errors.Is(err, ErrExists) {
			t.Fatalf("second unpack: %v", err)
		}
	}
}

func sealedFixture(t *testing.T) (string, *Archive, Member, *keys.Keyring) {
	t.Helper()
	src := t.TempDir()
	writeTree(t, src)
	k := testKeys(t)
	path := filepath.Join(t.TempDir(), "s.cold")
	if _, err := Pack(src, path, Options{Block: 64 << 10, Keys: k}); err != nil {
		t.Fatal(err)
	}
	f, _ := os.Open(path)
	t.Cleanup(func() { f.Close() })
	info, _ := f.Stat()
	a, err := Open(f, info.Size(), k)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range a.Members {
		if m.Path == "saves/slot1.sav" {
			return path, a, m, k
		}
	}
	t.Fatal("no multi-block member")
	return "", nil, Member{}, nil
}

func blockSpans(t *testing.T, raw []byte, m Member) [][2]int {
	t.Helper()
	var spans [][2]int
	for pos := int(m.Offset); pos < int(m.Offset+m.Packed); {
		n := int(uint32(raw[pos]) | uint32(raw[pos+1])<<8 | uint32(raw[pos+2])<<16 | uint32(raw[pos+3])<<24)
		spans = append(spans, [2]int{pos, pos + 4 + n})
		pos += 4 + n
	}
	if len(spans) < 3 {
		t.Fatalf("want a multi-block member, got %d blocks", len(spans))
	}
	return spans
}

func decodeBytes(t *testing.T, raw []byte, k *keys.Keyring, m Member) error {
	t.Helper()
	a, err := Open(bytes.NewReader(raw), int64(len(raw)), k)
	if err != nil {
		return err
	}
	var sink bytes.Buffer
	return a.Decode(m, &sink, nil)
}

func TestTamperReorderAndTruncationFail(t *testing.T) {
	path, _, m, k := sealedFixture(t)
	orig, _ := os.ReadFile(path)
	spans := blockSpans(t, orig, m)

	flipped := bytes.Clone(orig)
	flipped[spans[1][0]+10] ^= 1
	if err := decodeBytes(t, flipped, k, m); !errors.Is(err, ErrAuth) {
		t.Fatalf("flipped byte: %v", err)
	}

	a, b := spans[0], spans[1]
	if a[1]-a[0] == b[1]-b[0] {
		swapped := bytes.Clone(orig)
		copy(swapped[a[0]:a[1]], orig[b[0]:b[1]])
		copy(swapped[b[0]:b[1]], orig[a[0]:a[1]])
		if err := decodeBytes(t, swapped, k, m); !errors.Is(err, ErrAuth) {
			t.Fatalf("swapped blocks: %v", err)
		}
	}

	shortened := m
	shortened.Packed = uint64(spans[len(spans)-1][0]) - m.Offset
	if err := decodeBytes(t, orig, k, shortened); !errors.Is(err, ErrAuth) {
		t.Fatalf("dropped final block: %v", err)
	}
}

func TestSealedArchiveNeedsTheIdentity(t *testing.T) {
	path, _, _, _ := sealedFixture(t)
	raw, _ := os.ReadFile(path)
	if _, err := Open(bytes.NewReader(raw), int64(len(raw)), nil); !errors.Is(err, ErrNeedsKey) {
		t.Fatalf("no identity: %v", err)
	}
	other := filepath.Join(t.TempDir(), "id.txt")
	if _, err := keys.Init(other); err != nil {
		t.Fatal(err)
	}
	stranger, _ := keys.Load(other, filepath.Join(t.TempDir(), "none"))
	if _, err := Open(bytes.NewReader(raw), int64(len(raw)), stranger); !errors.Is(err, keys.ErrNotRecipient) {
		t.Fatalf("stranger: %v", err)
	}
}

func TestSafeTargetRejectsEscapes(t *testing.T) {
	dest := t.TempDir()
	for _, rel := range []string{"../x", "a/../../x", "../../etc/passwd"} {
		if _, err := SafeTarget(dest, rel); !errors.Is(err, ErrPathEscape) {
			t.Errorf("%s: %v", rel, err)
		}
	}
	if got, err := SafeTarget(dest, "a/b.txt"); err != nil || !strings.HasPrefix(got, dest) {
		t.Errorf("a/b.txt: %v %s", err, got)
	}
}

func packSealedReference(t *testing.T, src string, blockSize int, level zstd.EncoderLevel, dataKey, wrapped []byte) []byte {
	t.Helper()
	files, err := sourceFiles(src)
	if err != nil {
		t.Fatal(err)
	}
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(level), zstd.WithEncoderCRC(true))
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	aead, err := chacha20poly1305.New(dataKey)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	w := &countingWriter{w: &out, hash: sha256.New()}
	header := make([]byte, keyHeaderLen, keyHeaderLen+len(wrapped))
	copy(header, keyMagic)
	binary.LittleEndian.PutUint32(header[8:], uint32(len(wrapped)))
	if _, err := w.Write(append(header, wrapped...)); err != nil {
		t.Fatal(err)
	}
	members := make([]Member, 0, len(files))
	for _, f := range files {
		data, err := os.ReadFile(f.path)
		if err != nil {
			t.Fatal(err)
		}
		size := uint64(len(data))
		start := w.count
		sum := sha256.Sum256(data)
		blocks := (size + uint64(blockSize) - 1) / uint64(blockSize)
		if blocks == 0 {
			blocks = 1
		}
		var pos uint64
		for b := uint64(0); b < blocks; b++ {
			end := pos + uint64(blockSize)
			if end > size {
				end = size
			}
			sealed := aead.Seal(nil, nonce(start, uint32(b)), enc.EncodeAll(data[pos:end], nil), aad(b == blocks-1))
			pos = end
			var length [4]byte
			binary.LittleEndian.PutUint32(length[:], uint32(len(sealed)))
			if _, err := w.Write(length[:]); err != nil {
				t.Fatal(err)
			}
			if _, err := w.Write(sealed); err != nil {
				t.Fatal(err)
			}
		}
		members = append(members, Member{Path: f.rel, Offset: start, Packed: w.count - start, Size: size, SHA256: hex.EncodeToString(sum[:]), Mode: sealedPrefix + "zstd"})
	}
	raw, err := json.Marshal(index{Block: blockSize, Format: 2, Members: members})
	if err != nil {
		t.Fatal(err)
	}
	frame := enc.EncodeAll(raw, nil)
	indexOffset := w.count
	frame = aead.Seal(nil, nonce(indexOffset, 0), frame, aad(true))
	if _, err := w.Write(frame); err != nil {
		t.Fatal(err)
	}
	footer := make([]byte, footerSize)
	copy(footer, MagicSealed)
	binary.LittleEndian.PutUint64(footer[8:], indexOffset)
	binary.LittleEndian.PutUint64(footer[16:], uint64(len(frame)))
	if _, err := w.Write(footer); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func writeMixedTree(t *testing.T, root string) {
	t.Helper()
	rng := rand.New(rand.NewPCG(11, 29))
	mixed := make([]byte, 16*(64<<10)+137)
	for off := 0; off < len(mixed); off += 64 << 10 {
		end := off + (64 << 10)
		if end > len(mixed) {
			end = len(mixed)
		}
		if (off/(64<<10))%2 == 0 {
			copy(mixed[off:end], bytes.Repeat([]byte("compressible block payload line\n"), (end-off)/32+1))
		} else {
			for i := off; i+8 <= end; i += 8 {
				binary.LittleEndian.PutUint64(mixed[i:], rng.Uint64())
			}
		}
	}
	exact := bytes.Repeat([]byte("exact-multiple-block-data-012345"), (128<<10)/32)
	files := map[string][]byte{
		"mixed.bin": mixed,
		"exact.bin": exact,
		"empty.bin": {},
		"tiny.txt":  []byte("z"),
	}
	for rel, data := range files {
		path := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSealedWorkersParityAndByteIdentical(t *testing.T) {
	src := t.TempDir()
	writeMixedTree(t, src)
	k := testKeys(t)

	dataKey := make([]byte, chacha20poly1305.KeySize)
	for i := range dataKey {
		dataKey[i] = byte(i + 1)
	}
	wrapped, err := k.Seal(dataKey)
	if err != nil {
		t.Fatal(err)
	}

	blockSize := 64 << 10
	ref := packSealedReference(t, src, blockSize, zstd.SpeedBestCompression, dataKey, wrapped)

	dst1 := filepath.Join(t.TempDir(), "w1.cold")
	res1, err := pack(src, dst1, Options{Block: blockSize, Keys: k, Workers: 1}, dataKey, wrapped)
	if err != nil {
		t.Fatal(err)
	}
	raw1, err := os.ReadFile(dst1)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(raw1, ref) {
		t.Fatalf("Workers=1 output differs from sequential reference (%d vs %d bytes)", len(raw1), len(ref))
	}

	dst4 := filepath.Join(t.TempDir(), "w4.cold")
	res4, err := pack(src, dst4, Options{Block: blockSize, Keys: k, Workers: 4}, dataKey, wrapped)
	if err != nil {
		t.Fatal(err)
	}
	raw4, err := os.ReadFile(dst4)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(raw1, raw4) {
		t.Fatalf("Workers=4 output differs from Workers=1 (%d vs %d bytes)", len(raw4), len(raw1))
	}
	if res1.SHA256 != res4.SHA256 {
		t.Fatalf("sha256 mismatch: %s vs %s", res1.SHA256, res4.SHA256)
	}

	for _, path := range []string{dst1, dst4} {
		out := t.TempDir()
		if _, err := Unpack(path, out, k, nil); err != nil {
			t.Fatal(err)
		}
		assertSameTree(t, src, out)
	}

	a, err := Open(bytes.NewReader(raw4), int64(len(raw4)), k)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range a.Members {
		var b1, b4 bytes.Buffer
		if err := decodeMember(io.NewSectionReader(bytes.NewReader(raw4), int64(m.Offset), int64(m.Packed)), &b1, m, a.aead, nil, 1); err != nil {
			t.Fatalf("%s workers=1: %v", m.Path, err)
		}
		if err := decodeMember(io.NewSectionReader(bytes.NewReader(raw4), int64(m.Offset), int64(m.Packed)), &b4, m, a.aead, nil, 4); err != nil {
			t.Fatalf("%s workers=4: %v", m.Path, err)
		}
		if !bytes.Equal(b1.Bytes(), b4.Bytes()) {
			t.Fatalf("%s decoded bytes differ between workers=1 and workers=4", m.Path)
		}
	}
}

func TestPlainParallelRoundTrip(t *testing.T) {
	src := t.TempDir()
	writeMixedTree(t, src)
	zstdMagic := []byte{0x28, 0xb5, 0x2f, 0xfd}

	for _, workers := range []int{1, 4} {
		path := filepath.Join(t.TempDir(), "plain.cold")
		res, err := Pack(src, path, Options{Workers: workers})
		if err != nil {
			t.Fatalf("workers=%d pack: %v", workers, err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range res.Members {
			if m.Packed > 0 && !bytes.HasPrefix(raw[m.Offset:m.Offset+m.Packed], zstdMagic) {
				t.Fatalf("workers=%d %s missing zstd frame magic", workers, m.Path)
			}
		}
		dest := t.TempDir()
		if _, err := Unpack(path, dest, nil, nil); err != nil {
			t.Fatalf("workers=%d unpack: %v", workers, err)
		}
		assertSameTree(t, src, dest)
	}
}

type failAfterWriter struct {
	limit int
	wrote int
	err   error
}

func (f *failAfterWriter) Write(p []byte) (int, error) {
	if f.wrote >= f.limit {
		return 0, f.err
	}
	f.wrote += len(p)
	return len(p), nil
}

func TestParallelDecodeErrorsAndOrder(t *testing.T) {
	src := t.TempDir()
	writeMixedTree(t, src)
	k := testKeys(t)
	path := filepath.Join(t.TempDir(), "s.cold")
	if _, err := Pack(src, path, Options{Block: 64 << 10, Keys: k, Workers: 4}); err != nil {
		t.Fatal(err)
	}
	orig, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	a, err := Open(bytes.NewReader(orig), int64(len(orig)), k)
	if err != nil {
		t.Fatal(err)
	}
	var m Member
	for _, cand := range a.Members {
		if cand.Path == "mixed.bin" {
			m = cand
			break
		}
	}
	spans := blockSpans(t, orig, m)
	if len(spans) < 12 {
		t.Fatalf("expected >= 12 blocks, got %d", len(spans))
	}

	for _, workers := range []int{1, 4} {
		decodeWith := func(raw []byte, mem Member, dst io.Writer) error {
			arch, err := Open(bytes.NewReader(raw), int64(len(raw)), k)
			if err != nil {
				return err
			}
			return decodeMember(io.NewSectionReader(bytes.NewReader(raw), int64(mem.Offset), int64(mem.Packed)), dst, mem, arch.aead, nil, workers)
		}

		twoBad := bytes.Clone(orig)
		twoBad[spans[2][0]+10] ^= 1
		twoBad[spans[7][0]+10] ^= 1
		if err := decodeWith(twoBad, m, io.Discard); !errors.Is(err, ErrAuth) || !strings.Contains(err.Error(), "block 2 ") {
			t.Fatalf("workers=%d two bad blocks: got %v, want ErrAuth on block 2", workers, err)
		}

		truncated := m
		truncated.Packed = uint64(spans[6][0]+10) - m.Offset
		if err := decodeWith(orig, truncated, io.Discard); !errors.Is(err, ErrTruncated) {
			t.Fatalf("workers=%d mid-block truncation: %v", workers, err)
		}

		badLen := bytes.Clone(orig)
		binary.LittleEndian.PutUint32(badLen[spans[5][0]:spans[5][0]+4], 0xffffffff)
		if err := decodeWith(badLen, m, io.Discard); !errors.Is(err, ErrBadLength) {
			t.Fatalf("workers=%d oversized length prefix: %v", workers, err)
		}

		droppedFinal := m
		droppedFinal.Packed = uint64(spans[len(spans)-1][0]) - m.Offset
		if err := decodeWith(orig, droppedFinal, io.Discard); !errors.Is(err, ErrAuth) {
			t.Fatalf("workers=%d dropped final block: %v", workers, err)
		}

		boom := errors.New("disk full")
		fw := &failAfterWriter{limit: 128 << 10, err: boom}
		if err := decodeWith(orig, m, fw); !errors.Is(err, boom) {
			t.Fatalf("workers=%d write failure: %v", workers, err)
		}
	}
}
