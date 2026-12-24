package freezer

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

type noChecksumRemote struct {
	remote.Remote
}

func (n noChecksumRemote) Stat(ctx context.Context, rel string) (remote.Info, error) {
	info, err := n.Remote.Stat(ctx, rel)
	if err != nil {
		return info, err
	}
	info.SHA256 = ""
	return info, nil
}

func TestVerifyColdFreezerCompatibility(t *testing.T) {
	f := open(t, filepath.Join("..", "..", "testdata", "coldfreezer"), testKeys(t))
	if _, err := f.Sync(ctx); err != nil {
		t.Fatal(err)
	}

	if preview, err := f.Prune(ctx, PruneOptions{}); err != nil || preview.Count != 0 || preview.PendingBytes != 0 {
		t.Fatalf("cold fixture prune: %+v %v", preview, err)
	}

	fast, err := f.Verify(ctx, VerifyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if fast.Full || fast.Checked != 4 || fast.OK != 4 || fast.Failed != 0 || len(fast.Results) != 4 {
		t.Fatalf("fast verify = %+v", fast)
	}
	for _, r := range fast.Results {
		if !r.OK || r.MembersVerified != 0 || r.BytesVerified <= 0 || r.ErrorCode != "" {
			t.Fatalf("fast item = %+v", r)
		}
	}

	full, err := f.Verify(ctx, VerifyOptions{Full: true})
	if err != nil {
		t.Fatal(err)
	}
	if !full.Full || full.Checked != 4 || full.OK != 4 || full.Failed != 0 || len(full.Results) != 4 {
		t.Fatalf("full verify = %+v", full)
	}
	byName := map[string]VerifyResult{}
	for _, r := range full.Results {
		byName[r.Namespace+"/"+r.Name] = r
		if !r.OK || r.ErrorCode != "" {
			t.Fatalf("full item failed: %+v", r)
		}
	}
	if r := byName["games/old/plain-run"]; r.MembersVerified != 2 || r.BytesVerified <= 0 {
		t.Fatalf("plain-run = %+v", r)
	}
	if r := byName["games/new/sealed-run"]; r.MembersVerified != 4 || r.BytesVerified <= 256*512 {
		t.Fatalf("sealed-run = %+v", r)
	}
	if r := byName["games/new/late"]; r.MembersVerified != 1 || r.BytesVerified <= 0 {
		t.Fatalf("late = %+v", r)
	}
	if r := byName["rl/steps/2026-11__part-a"]; r.MembersVerified != 0 || r.BytesVerified <= 0 {
		t.Fatalf("table part = %+v", r)
	}

	limited, err := f.Verify(ctx, VerifyOptions{Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if limited.Checked != 2 || limited.OK != 2 || limited.Failed != 0 || len(limited.Results) != 2 {
		t.Fatalf("limited verify = %+v", limited)
	}

	one, err := f.Verify(ctx, VerifyOptions{Ref: "games/new/sealed-run", Full: true})
	if err != nil {
		t.Fatal(err)
	}
	if one.Checked != 1 || one.OK != 1 || one.Results[0].MembersVerified != 4 {
		t.Fatalf("single ref verify = %+v", one)
	}

	if _, err := f.Verify(ctx, VerifyOptions{Ref: "does/not/exist"}); !errors.Is(err, ErrUnknownRef) {
		t.Fatalf("unknown ref = %v, want ErrUnknownRef", err)
	}
}

func TestVerifyFastDetectsMissingTruncatedAndChecksumMismatch(t *testing.T) {
	root := t.TempDir()
	f := open(t, root, testKeys(t))
	src := filepath.Join(t.TempDir(), "run")
	write(t, filepath.Join(src, "a.txt"), []byte("alpha payload"))

	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "run-1", Class: "cited"})
	if err != nil {
		t.Fatal(err)
	}
	remoteFile := filepath.Join(root, filepath.FromSlash(s.RemotePath))
	good := read(t, remoteFile)

	rep, err := f.Verify(ctx, VerifyOptions{Ref: s.ID})
	if err != nil || rep.OK != 1 || rep.Failed != 0 || rep.Results[0].BytesVerified != s.Packed {
		t.Fatalf("healthy fast = %+v, %v", rep, err)
	}

	corrupt := bytes.Clone(good)
	corrupt[len(corrupt)/2] ^= 0x01
	write(t, remoteFile, corrupt)
	rep, err = f.Verify(ctx, VerifyOptions{Ref: s.ID})
	if err != nil || rep.Failed != 1 || rep.Results[0].OK || rep.Results[0].ErrorCode != "integrity" {
		t.Fatalf("corrupt fast (with checksum) = %+v, %v", rep, err)
	}

	origRemote := f.Remote
	f.Remote = noChecksumRemote{origRemote}
	rep, err = f.Verify(ctx, VerifyOptions{Ref: s.ID})
	if err != nil || rep.OK != 1 || rep.Failed != 0 {
		t.Fatalf("fast without remote checksum = %+v, %v", rep, err)
	}
	fullRep, err := f.Verify(ctx, VerifyOptions{Ref: s.ID, Full: true})
	if err != nil || fullRep.Failed != 1 || fullRep.Results[0].ErrorCode != "integrity" {
		t.Fatalf("full without remote checksum on corrupt file = %+v, %v", fullRep, err)
	}

	write(t, remoteFile, good[:len(good)-10])
	rep, err = f.Verify(ctx, VerifyOptions{Ref: s.ID})
	if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "integrity" {
		t.Fatalf("truncated fast = %+v, %v", rep, err)
	}
	f.Remote = origRemote

	if err := os.Remove(remoteFile); err != nil {
		t.Fatal(err)
	}
	rep, err = f.Verify(ctx, VerifyOptions{Ref: s.ID})
	if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "not_found" {
		t.Fatalf("missing fast = %+v, %v", rep, err)
	}
	fullRep, err = f.Verify(ctx, VerifyOptions{Ref: s.ID, Full: true})
	if err != nil || fullRep.Failed != 1 || fullRep.Results[0].ErrorCode != "not_found" {
		t.Fatalf("missing full = %+v, %v", fullRep, err)
	}
}

func TestVerifyFullDetectsCorruptBlockHeaderIndexAndWrongKey(t *testing.T) {
	root := t.TempDir()
	k := testKeys(t)
	f := open(t, root, k)

	src := filepath.Join(t.TempDir(), "multi")
	big := make([]byte, 3*(64<<10)+123)
	rand.Read(big)
	write(t, filepath.Join(src, "big.bin"), big)
	write(t, filepath.Join(src, "small.txt"), []byte("hello verify"))
	write(t, filepath.Join(src, "zero.bin"), nil)

	s, err := f.Freeze(ctx, src, FreezeOptions{Namespace: "games/test", Name: "multi", Class: "irreplaceable", Block: 64 << 10})
	if err != nil {
		t.Fatal(err)
	}
	remoteFile := filepath.Join(root, filepath.FromSlash(s.RemotePath))
	good := read(t, remoteFile)

	layouts, err := f.Catalog.Layouts(s.ID)
	if err != nil {
		t.Fatal(err)
	}
	bigLayout := layouts["big.bin"]
	offs := bigLayout.Offsets()

	wrappedLen := int(binary.LittleEndian.Uint32(good[8:12]))
	indexOffset := int(binary.LittleEndian.Uint64(good[len(good)-16:]))

	rep, err := f.Verify(ctx, VerifyOptions{Ref: s.ID, Full: true})
	if err != nil || rep.OK != 1 || rep.Failed != 0 || rep.Results[0].MembersVerified != 3 || rep.Results[0].BytesVerified != int64(len(big)+len("hello verify")) {
		t.Fatalf("healthy full = %+v, %v", rep, err)
	}

	cases := []struct {
		name   string
		mutate func([]byte) []byte
	}{
		{
			name: "corrupt-key-header",
			mutate: func(b []byte) []byte {
				b[12+wrappedLen/2] ^= 0x01
				return b
			},
		},
		{
			name: "corrupt-index-tag",
			mutate: func(b []byte) []byte {
				b[indexOffset+10] ^= 0x01
				return b
			},
		},
		{
			name: "corrupt-middle-block-ciphertext",
			mutate: func(b []byte) []byte {
				b[int(offs[1])+16] ^= 0x01
				return b
			},
		},
		{
			name: "corrupt-final-block-tag",
			mutate: func(b []byte) []byte {
				b[int(offs[len(offs)-1])-1] ^= 0x80
				return b
			},
		},
		{
			name: "truncated-remote",
			mutate: func(b []byte) []byte {
				return b[:len(b)-32]
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			write(t, remoteFile, tc.mutate(bytes.Clone(good)))
			defer write(t, remoteFile, good)
			r, err := f.Verify(ctx, VerifyOptions{Ref: s.ID, Full: true})
			if err != nil {
				t.Fatal(err)
			}
			if r.Checked != 1 || r.OK != 0 || r.Failed != 1 || r.Results[0].OK || r.Results[0].ErrorCode != "integrity" {
				t.Fatalf("%s: got %+v", tc.name, r)
			}
		})
	}

	f.Keys = nil
	r, err := f.Verify(ctx, VerifyOptions{Ref: s.ID, Full: true})
	if err != nil || r.Failed != 1 || r.Results[0].ErrorCode != "no_identity" {
		t.Fatalf("no identity = %+v, %v", r, err)
	}

	otherPath := filepath.Join(t.TempDir(), "other.txt")
	if _, err := keys.Init(otherPath); err != nil {
		t.Fatal(err)
	}
	stranger, err := keys.Load(otherPath, filepath.Join(t.TempDir(), "none"))
	if err != nil {
		t.Fatal(err)
	}
	f.Keys = stranger
	r, err = f.Verify(ctx, VerifyOptions{Ref: s.ID, Full: true})
	if err != nil || r.Failed != 1 || r.Results[0].ErrorCode != "not_recipient" {
		t.Fatalf("wrong identity = %+v, %v", r, err)
	}
	f.Keys = k
}

func TestVerifyFullDetectsCorruptPlainArchiveAndSealedTablePart(t *testing.T) {
	root := t.TempDir()
	k := testKeys(t)
	f := open(t, root, k)

	plainSrc := filepath.Join(t.TempDir(), "plain")
	write(t, filepath.Join(plainSrc, "note.txt"), bytes.Repeat([]byte("plain archive content\n"), 200))
	plainRel := "legacy/2026/12/plain.cold"
	plainPath := filepath.Join(root, filepath.FromSlash(plainRel))
	if err := os.MkdirAll(filepath.Dir(plainPath), 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := archive.Pack(plainSrc, plainPath, archive.Options{})
	if err != nil {
		t.Fatal(err)
	}
	catMembers := make([]catalog.Member, len(res.Members))
	for i, m := range res.Members {
		catMembers[i] = catalog.Member{Path: m.Path, Offset: m.Offset, Packed: m.Packed, Size: m.Size, SHA256: m.SHA256, Mode: m.Mode}
	}

	plainPart := []byte("PAR1-fake-parquet-payload-for-verify-test-PAR1")
	contentSum := sha256.Sum256(plainPart)
	sealedPart, err := k.Seal(plainPart)
	if err != nil {
		t.Fatal(err)
	}
	partSum := sha256.Sum256(sealedPart)
	partSHA := hex.EncodeToString(partSum[:])
	partRel := "_sealed/tables/" + partSHA[:2] + "/" + partSHA + ".parquet"
	write(t, filepath.Join(root, filepath.FromSlash(partRel)), sealedPart)
	partMeta, _ := json.Marshal(map[string]any{"fridge": map[string]any{"sealed": "age"}})

	_, err = f.WriteSegment(ctx, []catalog.Record{
		{
			Op: "object", ID: res.SHA256[:16], Kind: PayloadKind, Namespace: "legacy", Name: "plain",
			RemotePath: plainRel, SHA256: res.SHA256, ContentSHA256: ContentDigest(catMembers),
			Packed: int64(res.Packed), Unpacked: int64(res.Unpacked), FileCount: int64(len(catMembers)),
			CreatedAt: ISOTime(f.Now()), Host: f.Host, Owner: "test", Purpose: "plain",
			ContentType: "directory", Tags: []string{}, Meta: json.RawMessage(`{}`), Members: catMembers,
		},
		{
			Op: "object", ID: partSHA[:16], Kind: TablePartKind, Namespace: "rl/steps", Name: "p1__a",
			RemotePath: partRel, SHA256: partSHA, ContentSHA256: hex.EncodeToString(contentSum[:]),
			Packed: int64(len(sealedPart)), Unpacked: int64(len(plainPart)), FileCount: 1,
			CreatedAt: ISOTime(f.Now()), Host: f.Host, Owner: "test", Purpose: "table",
			ContentType: "application/vnd.apache.parquet", Tags: []string{"parquet"}, Meta: partMeta, Members: []catalog.Member{},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	rep, err := f.Verify(ctx, VerifyOptions{Full: true})
	if err != nil || rep.Checked != 2 || rep.OK != 2 || rep.Failed != 0 {
		t.Fatalf("healthy mixed = %+v, %v", rep, err)
	}

	goodPlain := read(t, plainPath)
	badPlain := bytes.Clone(goodPlain)
	badPlain[res.Members[0].Offset+res.Members[0].Packed/2] ^= 0x01
	write(t, plainPath, badPlain)

	rep, err = f.Verify(ctx, VerifyOptions{Ref: "legacy/plain", Full: true})
	if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "integrity" {
		t.Fatalf("corrupt plain COLDAR01 = %+v, %v", rep, err)
	}
	write(t, plainPath, goodPlain)

	partPath := filepath.Join(root, filepath.FromSlash(partRel))
	badPart := bytes.Clone(sealedPart)
	badPart[len(badPart)-1] ^= 0x01
	write(t, partPath, badPart)

	rep, err = f.Verify(ctx, VerifyOptions{Ref: partSHA[:16], Full: true})
	if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "integrity" {
		t.Fatalf("corrupt sealed table part = %+v, %v", rep, err)
	}
}
