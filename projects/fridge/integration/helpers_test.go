package integration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

var ctx = context.Background()

const block = 64 << 10

func identity(t *testing.T) *keys.Keyring {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "identity.txt")
	if _, err := keys.Init(path); err != nil {
		t.Fatal(err)
	}
	k, err := keys.Load(path, filepath.Join(dir, "recipients.txt"))
	if err != nil || k == nil {
		t.Fatalf("load identity: %v", err)
	}
	return k
}

func machine(t *testing.T, root string, k *keys.Keyring, host string) *freezer.Freezer {
	t.Helper()
	f, err := freezer.Open(remote.Local{Root: root}, k, t.TempDir(), host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

type tree map[string][]byte

func writeTree(t *testing.T, dir string, files tree) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for rel, data := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func readTree(t *testing.T, dir string) tree {
	t.Helper()
	out := tree{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) && p == dir {
			return fs.SkipAll
		}
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = data
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func digest(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func sameTree(t *testing.T, got, want tree) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("got %d files %v, want %d %v", len(got), names(got), len(want), names(want))
	}
	for rel, data := range want {
		g, ok := got[rel]
		if !ok {
			t.Fatalf("missing %q in %v", rel, names(got))
		}
		if digest(g) != digest(data) || len(g) != len(data) {
			t.Fatalf("%q: got %d bytes sha %s, want %d bytes sha %s", rel, len(g), digest(g), len(data), digest(data))
		}
	}
}

func subsetOf(t *testing.T, got, want tree) {
	t.Helper()
	for rel, data := range got {
		w, ok := want[rel]
		if !ok || !bytes.Equal(w, data) {
			t.Fatalf("output %q is not a complete good copy (%d bytes, known=%v)", rel, len(data), ok)
		}
	}
}

func names(t tree) []string {
	out := make([]string, 0, len(t))
	for k := range t {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func random(seed uint64, n int) []byte {
	r := rand.New(rand.NewChaCha8([32]byte{byte(seed), byte(seed >> 8), byte(seed >> 16), 7}))
	b := make([]byte, n)
	for i := 0; i < n; i += 8 {
		var w [8]byte
		binary.LittleEndian.PutUint64(w[:], r.Uint64())
		copy(b[i:], w[:])
	}
	return b
}

func text(seed uint64, n int) []byte {
	words := []string{"cozy ", "fridge ", "frozen ", "thaw ", "block ", "sealed ", "member\n"}
	r := rand.New(rand.NewPCG(seed, 11))
	var b strings.Builder
	for b.Len() < n {
		b.WriteString(words[r.IntN(len(words))])
	}
	return []byte(b.String()[:n])
}

func wantErr(t *testing.T, what string, err error, allowed ...error) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: succeeded, want one of %v", what, allowed)
	}
	for _, a := range allowed {
		if errors.Is(err, a) {
			return
		}
	}
	t.Fatalf("%s: got %v, want one of %v", what, err, allowed)
}

func absent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("%s exists after a failed thaw (err=%v)", path, err)
	}
	entries, _ := os.ReadDir(filepath.Dir(path))
	for _, e := range entries {
		if strings.Contains(e.Name(), ".part") {
			t.Fatalf("leftover temp file %s", e.Name())
		}
	}
}

type frozen struct {
	o       *catalog.Object
	members []catalog.Member
	layouts map[string]archive.Layout
	key     []byte
}

func load(t *testing.T, f *freezer.Freezer, id string) frozen {
	t.Helper()
	o, err := f.Resolve(id)
	if err != nil {
		t.Fatal(err)
	}
	members, err := f.Catalog.Members(o.ID)
	if err != nil {
		t.Fatal(err)
	}
	layouts, err := f.Catalog.Layouts(o.ID)
	if err != nil {
		t.Fatal(err)
	}
	key, err := f.DataKey(ctx, o)
	if err != nil {
		t.Fatal(err)
	}
	return frozen{o, members, layouts, key}
}

func readBlocks(t *testing.T, f *freezer.Freezer, fr frozen, l archive.Layout) ([][]byte, []error) {
	t.Helper()
	obj, err := f.Remote.Open(ctx, fr.o.RemotePath)
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Close()
	plains := make([][]byte, len(l.Lens))
	errs := make([]error, len(l.Lens))
	for n := range l.Lens {
		plains[n], errs[n] = archive.ReadBlock(obj, fr.key, l, n)
	}
	return plains, errs
}

func thawMember(t *testing.T, f *freezer.Freezer, id, member string) ([]byte, string, error) {
	t.Helper()
	target := filepath.Join(t.TempDir(), "member.out")
	_, err := f.ThawMember(ctx, id, member, target)
	if err != nil {
		absent(t, target)
		return nil, target, err
	}
	data, rerr := os.ReadFile(target)
	if rerr != nil {
		t.Fatal(rerr)
	}
	return data, target, nil
}

func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	in, err := os.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
}
