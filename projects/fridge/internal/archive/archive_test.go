package archive

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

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
