package archive

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/klauspost/compress/zstd"
	"golang.org/x/crypto/chacha20poly1305"
)

func fixedDataKey(t *testing.T, seed byte) ([]byte, []byte) {
	t.Helper()
	key := make([]byte, chacha20poly1305.KeySize)
	for i := range key {
		key[i] = seed + byte(i)
	}
	wrapped, err := testKeys(t).Seal(key)
	if err != nil {
		t.Fatal(err)
	}
	return key, wrapped
}

func packTree(t *testing.T, files map[string][]byte, block, workers int, key, wrapped []byte) (string, *Result) {
	t.Helper()
	src := t.TempDir()
	for rel, data := range files {
		p := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dst := filepath.Join(t.TempDir(), "a.cold")
	res, err := pack(src, dst, Options{Block: block, Keys: testKeys(t), Workers: workers}, key, wrapped)
	if err != nil {
		t.Fatal(err)
	}
	return dst, res
}

func noise(seed byte, n int) []byte {
	out := make([]byte, n)
	h := sha256.Sum256([]byte{seed})
	for i := 0; i < n; i += len(h) {
		copy(out[i:], h[:])
		h = sha256.Sum256(h[:])
	}
	return out
}

func TestPackRecordsTheBlockLayout(t *testing.T) {
	const block = 64 << 10
	files := map[string][]byte{
		"empty":    {},
		"exact":    noise(1, 2*block),
		"over":     noise(2, 2*block+1),
		"text.txt": bytes.Repeat([]byte("fridge "), 40000),
	}
	key, wrapped := fixedDataKey(t, 1)
	var first map[string][]uint32
	for _, workers := range []int{1, 4} {
		path, res := packTree(t, files, block, workers, key, wrapped)
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		a, err := Open(bytes.NewReader(raw), int64(len(raw)), testKeys(t))
		if err != nil {
			t.Fatal(err)
		}
		if a.Block != block || res.Block != block || !bytes.Equal(a.DataKey(), key) || !bytes.Equal(a.Wrapped, wrapped) {
			t.Fatalf("block %d/%d key/wrapped mismatch", a.Block, res.Block)
		}
		lens := map[string][]uint32{}
		for _, m := range res.Members {
			l := m.Layout(res.Block)
			if err := l.Check(); err != nil {
				t.Fatal(err)
			}
			sum := sha256.Sum256(raw[m.Offset : m.Offset+m.Packed])
			if l.SealedSHA256 != hex.EncodeToString(sum[:]) {
				t.Fatalf("%s sealed sha mismatch", m.Path)
			}
			derived, err := a.Layout(m)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(derived.Lens, l.Lens) || derived.SealedSHA256 != l.SealedSHA256 {
				t.Fatalf("%s derived layout differs", m.Path)
			}
			var joined []byte
			for n := range l.Lens {
				p, err := ReadBlock(bytes.NewReader(raw), key, l, n)
				if err != nil {
					t.Fatal(err)
				}
				joined = append(joined, p...)
			}
			if !bytes.Equal(joined, files[m.Path]) {
				t.Fatalf("%s blocks differ", m.Path)
			}
			decoded, err := DecodeLens(EncodeLens(l.Lens))
			if err != nil || !slices.Equal(decoded, l.Lens) {
				t.Fatalf("lens round trip: %v", err)
			}
			lens[m.Path] = l.Lens
		}
		if first == nil {
			first = lens
		} else {
			for p := range first {
				if !slices.Equal(first[p], lens[p]) {
					t.Fatalf("%s lens differ between worker counts", p)
				}
			}
		}
	}
}

func TestOpenBlockRejectsMismatchedInput(t *testing.T) {
	key, wrapped := fixedDataKey(t, 2)
	path, res := packTree(t, map[string][]byte{"f": noise(3, 3000)}, 1024, 1, key, wrapped)
	raw, _ := os.ReadFile(path)
	l := res.Members[0].Layout(res.Block)
	start, length := l.BlockRange(1)
	framed := raw[start : start+length]
	if _, err := OpenBlock(key, l, 1, framed[:len(framed)-1]); !errors.Is(err, ErrBadLength) {
		t.Fatalf("short framed block: %v", err)
	}
	if _, err := OpenBlock(key, l, 0, framed); !errors.Is(err, ErrAuth) && !errors.Is(err, ErrBadLength) {
		t.Fatalf("block 1 opened as block 0: %v", err)
	}
	wrongKey, _ := fixedDataKey(t, 9)
	if _, err := OpenBlock(wrongKey, l, 1, framed); !errors.Is(err, ErrAuth) {
		t.Fatalf("wrong data key: %v", err)
	}
	if _, err := OpenBlock(key, l, 3, framed); !errors.Is(err, ErrLayout) {
		t.Fatalf("block past the end: %v", err)
	}
	dict := l
	dict.Mode = "sealed-dict"
	if _, err := OpenBlock(key, dict, 1, framed); !errors.Is(err, ErrNeedsDict) {
		t.Fatalf("dict member: %v", err)
	}
	bad := l
	bad.Lens = append([]uint32{}, l.Lens...)
	bad.Lens[0]++
	if err := bad.Check(); !errors.Is(err, ErrLayout) {
		t.Fatalf("inconsistent lens: %v", err)
	}
}

func TestDamagedLengthsDoNotAllocate(t *testing.T) {
	key, wrapped := fixedDataKey(t, 3)
	path, _ := packTree(t, map[string][]byte{"f": noise(4, 5000)}, 1024, 1, key, wrapped)
	raw, _ := os.ReadFile(path)
	k := testKeys(t)
	header := bytes.Clone(raw)
	binary.LittleEndian.PutUint32(header[8:12], 0xfffffff0)
	if _, err := Open(bytes.NewReader(header), int64(len(header)), k); !errors.Is(err, ErrKeyHeader) {
		t.Fatalf("huge key header length: %v", err)
	}
	for _, field := range []int{8, 16} {
		footer := bytes.Clone(raw)
		at := len(footer) - footerSize + field
		binary.LittleEndian.PutUint64(footer[at:], binary.LittleEndian.Uint64(footer[at:])^(1<<40))
		if _, err := Open(bytes.NewReader(footer), int64(len(footer)), k); !errors.Is(err, ErrNotArchive) {
			t.Fatalf("footer field %d: %v", field, err)
		}
	}
}

func rewriteIndex(t *testing.T, raw, key []byte, edit func([]Member) []Member) []byte {
	t.Helper()
	aead, err := chacha20poly1305.New(key)
	if err != nil {
		t.Fatal(err)
	}
	size := len(raw)
	offset := binary.LittleEndian.Uint64(raw[size-16:])
	frame, err := aead.Open(nil, nonce(offset, 0), raw[offset:size-footerSize], aad(true))
	if err != nil {
		t.Fatal(err)
	}
	dec, _ := zstd.NewReader(nil)
	defer dec.Close()
	plain, err := dec.DecodeAll(frame, nil)
	if err != nil {
		t.Fatal(err)
	}
	var idx index
	if err := json.Unmarshal(plain, &idx); err != nil {
		t.Fatal(err)
	}
	idx.Members = edit(idx.Members)
	plain, _ = json.Marshal(idx)
	enc, _ := zstd.NewWriter(nil)
	sealed := aead.Seal(nil, nonce(offset, 0), enc.EncodeAll(plain, nil), aad(true))
	out := append(bytes.Clone(raw[:offset]), sealed...)
	footer := make([]byte, footerSize)
	copy(footer, MagicSealed)
	binary.LittleEndian.PutUint64(footer[8:], offset)
	binary.LittleEndian.PutUint64(footer[16:], uint64(len(sealed)))
	return append(out, footer...)
}

func TestHostileIndexPaths(t *testing.T) {
	key, wrapped := fixedDataKey(t, 4)
	files := map[string][]byte{"one": []byte("first member"), "two": []byte("second member")}
	path, _ := packTree(t, files, 1024, 1, key, wrapped)
	raw, _ := os.ReadFile(path)
	k := testKeys(t)
	unpack := func(t *testing.T, edit func([]Member) []Member) (string, error) {
		archivePath := filepath.Join(t.TempDir(), "edited.cold")
		if err := os.WriteFile(archivePath, rewriteIndex(t, raw, key, edit), 0o600); err != nil {
			t.Fatal(err)
		}
		dest := filepath.Join(t.TempDir(), "nested", "dest")
		_, err := Unpack(archivePath, dest, k, nil)
		return dest, err
	}
	t.Run("duplicate", func(t *testing.T) {
		_, err := unpack(t, func(ms []Member) []Member { ms[1].Path = ms[0].Path; return ms })
		if !errors.Is(err, ErrNotArchive) {
			t.Fatalf("duplicate paths: %v", err)
		}
	})
	t.Run("escape", func(t *testing.T) {
		dest, err := unpack(t, func(ms []Member) []Member { ms[1].Path = "../../escaped"; return ms })
		if !errors.Is(err, ErrPathEscape) {
			t.Fatalf("escape: %v", err)
		}
		if _, err := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(dest)), "escaped")); err == nil {
			t.Fatal("escaped file written")
		}
		if entries, _ := os.ReadDir(dest); len(entries) != 0 {
			t.Fatalf("wrote %d entries before refusing", len(entries))
		}
	})
	t.Run("case-collision", func(t *testing.T) {
		dest, err := unpack(t, func(ms []Member) []Member { ms[0].Path, ms[1].Path = "Same.txt", "same.txt"; return ms })
		first, rerr := os.ReadFile(filepath.Join(dest, "Same.txt"))
		if rerr != nil || !bytes.Equal(first, files["one"]) {
			t.Fatalf("first member replaced or missing: %q %v", first, rerr)
		}
		if err != nil {
			if !errors.Is(err, ErrExists) {
				t.Fatalf("case collision: %v", err)
			}
			return
		}
		second, rerr := os.ReadFile(filepath.Join(dest, "same.txt"))
		if rerr != nil || !bytes.Equal(second, files["two"]) {
			t.Fatalf("second member: %q %v", second, rerr)
		}
	})
}

func TestSameDataKeyMemberSwapIsCaught(t *testing.T) {
	key, wrapped := fixedDataKey(t, 5)
	pathA, resA := packTree(t, map[string][]byte{"m": noise(6, 4000)}, 1024, 1, key, wrapped)
	pathB, resB := packTree(t, map[string][]byte{"m": noise(7, 4000)}, 1024, 1, key, wrapped)
	rawA, _ := os.ReadFile(pathA)
	rawB, _ := os.ReadFile(pathB)
	ma, mb := resA.Members[0], resB.Members[0]
	if ma.Offset != mb.Offset || ma.Packed != mb.Packed {
		t.Fatalf("members not aligned")
	}
	bad := bytes.Clone(rawA)
	copy(bad[ma.Offset:ma.Offset+ma.Packed], rawB[mb.Offset:mb.Offset+mb.Packed])
	badPath := filepath.Join(t.TempDir(), "swapped.cold")
	os.WriteFile(badPath, bad, 0o600)
	dest := filepath.Join(t.TempDir(), "out")
	if _, err := Unpack(badPath, dest, testKeys(t), nil); !errors.Is(err, ErrChecksum) {
		t.Fatalf("swapped member under the same data key: %v", err)
	}
	if entries, _ := os.ReadDir(dest); len(entries) != 0 {
		t.Fatalf("wrote %d entries", len(entries))
	}
	if err := CheckSealed(bytes.NewReader(bad), ma.Layout(resA.Block)); !errors.Is(err, ErrChecksum) {
		t.Fatalf("sealed sha did not catch the swap: %v", err)
	}
}
