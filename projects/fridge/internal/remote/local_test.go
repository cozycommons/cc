package remote

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestLocalRoundTrip(t *testing.T) {
	ctx := context.Background()
	l := Local{Root: t.TempDir()}
	info, err := l.Put(ctx, "_sealed/ab/abc.cold", strings.NewReader("hello"), 5)
	if err != nil || info.Size != 5 {
		t.Fatalf("put: %v %+v", err, info)
	}
	st, err := l.Stat(ctx, "_sealed/ab/abc.cold")
	if err != nil || st.SHA256 != info.SHA256 {
		t.Fatalf("stat: %v %+v", err, st)
	}
	o, err := l.Open(ctx, "_sealed/ab/abc.cold")
	if err != nil {
		t.Fatal(err)
	}
	defer o.Close()
	got, _ := io.ReadAll(io.NewSectionReader(o, 1, 3))
	if string(got) != "ell" {
		t.Fatalf("ranged read %q", got)
	}
	list, err := l.List(ctx, "_sealed")
	if err != nil || len(list) != 1 || list[0].Path != "_sealed/ab/abc.cold" {
		t.Fatalf("list: %v %+v", err, list)
	}
	if _, err := l.Open(ctx, "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing: %v", err)
	}
	if _, err := l.Put(ctx, "../escape", strings.NewReader(""), 0); !errors.Is(err, ErrBadPath) {
		t.Fatalf("escape: %v", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if removed, err := l.DeleteVerified(cancelled, info.Path, 5, info.SHA256); removed || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled delete: %v %v", removed, err)
	}
	if removed, err := l.DeleteVerified(ctx, info.Path, 5, strings.Repeat("0", 64)); removed || !errors.Is(err, ErrIntegrity) {
		t.Fatalf("mismatch: %v %v", removed, err)
	}
	if removed, err := l.DeleteVerified(ctx, "_sealed/ab/abc.cold", 5, info.SHA256); !removed || err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := l.Stat(ctx, "_sealed/ab/abc.cold"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("stat after delete: %v", err)
	}
	if removed, err := l.DeleteVerified(ctx, "_sealed/ab/abc.cold", 5, info.SHA256); removed || err != nil {
		t.Fatalf("idempotent delete: %v", err)
	}
}
