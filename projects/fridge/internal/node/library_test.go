package node

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
)

func TestContentTypes(t *testing.T) {
	cases := map[string]string{
		"a/clip.MP4":      "video/mp4",
		"b.webm":          "video/webm",
		"c.mkv":           "video/x-matroska",
		"subs/en.vtt":     "text/vtt",
		"subs/en.srt":     "application/x-subrip",
		"doc.pdf":         "application/pdf",
		"site/index.html": "text/html",
		"noext":           "application/octet-stream",
		"weird.zzzzzz":    "application/octet-stream",
	}
	for name, want := range cases {
		if got := ContentType(name); got != want {
			t.Errorf("%s: got %q want %q", name, got, want)
		}
	}
}

func TestBuildLibraryPayload(t *testing.T) {
	o := catalog.Object{ID: "abcd", Name: "Holiday_Clips.2026", SHA256: strings.Repeat("a", 64), ContentSHA256: strings.Repeat("c", 64)}
	members := []catalog.Member{
		{Path: "index.html", Size: 10, SHA256: strings.Repeat("1", 64)},
		{Path: "video/a.mp4", Size: 1 << 40, SHA256: strings.Repeat("2", 64)},
	}
	got, err := BuildLibrary(o, members, "", "site", "index.html")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(got)
	want := `{"object_sha256":"` + strings.Repeat("c", 64) + `","label":"holiday-clips-2026","kind":"site","entry":"index.html","members":[` +
		`{"path":"index.html","size":10,"sha256":"` + strings.Repeat("1", 64) + `","content_type":"text/html"},` +
		`{"path":"video/a.mp4","size":1099511627776,"sha256":"` + strings.Repeat("2", 64) + `","content_type":"video/mp4"}]}`
	if string(raw) != want {
		t.Fatalf("payload\n%s\nwant\n%s", raw, want)
	}
	if got, _ := BuildLibrary(o, members, "x", "", ""); got.Kind != "media" || got.Entry != "" {
		t.Fatalf("defaults %+v", got)
	}
	for _, c := range []struct {
		label, kind, entry string
		err                error
	}{
		{"Bad Label", "media", "", ErrBadLabel},
		{"ok", "movie", "", ErrBadKind},
		{"ok", "site", "missing.html", ErrBadEntry},
	} {
		if _, err := BuildLibrary(o, members, c.label, c.kind, c.entry); !errors.Is(err, c.err) {
			t.Errorf("%+v: got %v", c, err)
		}
	}
	if _, err := BuildLibrary(o, make([]catalog.Member, MaxLibraryMembers+1), "ok", "media", ""); !errors.Is(err, ErrTooMany) {
		t.Fatalf("got %v", err)
	}
}

func TestPublishAndUnpublishRoutes(t *testing.T) {
	var seen []string
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.Path)
		if r.Header.Get("Authorization") != "Bearer fnode_publish_token_00000" {
			w.WriteHeader(401)
			return
		}
		if r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			json.Unmarshal(raw, &body)
			writeJSON(w, map[string]string{"library_id": "lib-1"})
			return
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()
	c := &Client{Server: srv.URL, Token: "fnode_publish_token_00000"}
	e := LibraryEntry{ObjectSHA256: strings.Repeat("c", 64), Label: "x", Kind: "media", Members: []LibraryMember{{Path: "a.mp4", Size: 1, SHA256: strings.Repeat("1", 64), ContentType: "video/mp4"}}}
	id, err := c.Publish(context.Background(), e)
	if err != nil || id != "lib-1" {
		t.Fatalf("id %q err %v", id, err)
	}
	if body["object_sha256"] != e.ObjectSHA256 || body["entry"] != "" || len(body["members"].([]any)) != 1 {
		t.Fatalf("body %v", body)
	}
	if err := c.Unpublish(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	if err := c.Unpublish(context.Background(), "../x"); !errors.Is(err, ErrNotPublished) {
		t.Fatalf("got %v", err)
	}
	if strings.Join(seen, ",") != "POST /fridge/node/library,DELETE /fridge/node/library/lib-1" {
		t.Fatalf("seen %v", seen)
	}
}
