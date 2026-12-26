package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestFreezePublishAndUnpublish(t *testing.T) {
	home := isolate(t)
	t.Setenv("FRIDGE_FREEZER", t.TempDir())
	var mu sync.Mutex
	var calls []string
	var published, reported map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, r.Method+" "+r.URL.Path)
		if r.Method == http.MethodPost && r.URL.Path == "/fridge/node/objects" {
			raw, _ := io.ReadAll(r.Body)
			json.Unmarshal(raw, &reported)
			w.Write([]byte(`{"durable":true}`))
			return
		}
		if r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			json.Unmarshal(raw, &published)
			w.Write([]byte(`{"library_id":"lib-42"}`))
			return
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()
	controlHTTP = srv.Client()
	state, _ := json.Marshal(map[string]string{"server": srv.URL, "node_id": "n1", "node_token": "fnode_0123456789abcdef0123", "name": "box"})
	os.WriteFile(filepath.Join(home, "node.json"), state, 0o600)
	if _, code, raw := runCLI(t, "key", "init"); code != 0 {
		t.Fatal(raw)
	}
	src := t.TempDir()
	os.WriteFile(filepath.Join(src, "index.html"), []byte("<h1>hi</h1>"), 0o644)
	os.MkdirAll(filepath.Join(src, "media"), 0o755)
	os.WriteFile(filepath.Join(src, "media", "clip.webm"), []byte("webm-bytes"), 0o644)

	doc, code, raw := runCLI(t, "freeze", src, "--ns", "test", "--name", "site", "--publish", "--kind", "site", "--entry", "index.html", "--app", "sprout")
	if code != 0 {
		t.Fatalf("%d %s", code, raw)
	}
	if _, sent := published["share_like"]; sent {
		t.Fatalf("published %v", published)
	}
	lib := doc["library"].(map[string]any)
	object := doc["object"].(map[string]any)
	if lib["library_id"] != "lib-42" || lib["members"] != float64(2) || lib["label"] != "site" || lib["app"] != "sprout" || published["app"] != "sprout" || published["object_sha256"] != object["content_sha256"] {
		t.Fatalf("%s / %v", raw, published)
	}
	replica := reported["replica"].(map[string]any)
	if reported["sha256"] != object["content_sha256"] || replica["verified_sha256"] != object["sha256"] || reported["kind"] != "archive" || reported["wrapped_key"] == nil {
		t.Fatalf("reported %v", reported)
	}
	types := map[string]string{}
	for _, m := range published["members"].([]any) {
		mm := m.(map[string]any)
		types[mm["path"].(string)] = mm["content_type"].(string)
		if len(mm["sha256"].(string)) != 64 {
			t.Fatalf("member %v", mm)
		}
	}
	if types["index.html"] != "text/html" || types["media/clip.webm"] != "video/webm" || published["kind"] != "site" || published["entry"] != "index.html" {
		t.Fatalf("published %v", published)
	}

	if _, code, raw := runCLI(t, "publish", "test/site", "--kind", "film"); code != 64 || !strings.Contains(raw, "bad_kind") {
		t.Fatalf("%d %s", code, raw)
	}
	if _, code, raw := runCLI(t, "publish", "test/site", "--app", "BAD!"); code != 64 || !strings.Contains(raw, "bad_app") {
		t.Fatalf("%d %s", code, raw)
	}
	for _, like := range []string{"test/site", "lib-7"} {
		doc, code, raw = runCLI(t, "publish", "test/site", "--app", "sprout", "--share-like", like)
		want := map[string]string{"test/site": "lib-42", "lib-7": "lib-7"}[like]
		if code != 0 || doc["share_like"] != want || published["share_like"] != want {
			t.Fatalf("%d %s / %v", code, raw, published)
		}
	}
	doc, code, raw = runCLI(t, "unpublish", "test/site")
	if code != 0 || doc["library_id"] != "lib-42" {
		t.Fatalf("%d %s", code, raw)
	}
	if _, code, raw := runCLI(t, "unpublish", "test/site"); code != 2 || !strings.Contains(raw, "not_published") {
		t.Fatalf("%d %s", code, raw)
	}
	if strings.Join(calls, ",") != strings.Repeat("POST /fridge/node/objects,POST /fridge/node/library,", 3)+"DELETE /fridge/node/library/lib-42" {
		t.Fatalf("calls %v", calls)
	}
}

func TestAddAndServeRefuseBadInput(t *testing.T) {
	isolate(t)
	if _, code, raw := runCLI(t, "add", "-oProxyCommand=evil"); code != 64 || !strings.Contains(raw, "bad_host") {
		t.Fatalf("%d %s", code, raw)
	}
	if _, code, raw := runCLI(t, "serve"); code != 7 || !strings.Contains(raw, "not_enrolled") {
		t.Fatalf("%d %s", code, raw)
	}
	if _, code, _ := runCLI(t, "service", "restart"); code != 64 {
		t.Fatalf("exit %d", code)
	}
}

func TestAddScriptsInstallThenEnroll(t *testing.T) {
	isolate(t)
	var scripts []string
	sshRun = func(_ context.Context, host, stdin string, live io.Writer, args ...string) (sshResult, error) {
		if args[0] == "uname" {
			return sshResult{stdout: []byte("Darwin\n")}, nil
		}
		scripts = append(scripts, host+"|"+strings.Join(args, " ")+"|"+stdin)
		return sshResult{stdout: []byte("{\n \"node_id\": \"n2\",\n \"enrollment\": \"approved\"\n}\n")}, nil
	}
	t.Cleanup(func() { sshRun = runSSH })
	doc, code, raw := runCLI(t, "add", "me@Mini-Box.local", "--version", "0.2.0")
	if code != 0 || doc["name"] != "mini-box-local" || doc["platform"] != "darwin" || doc["enroll"].(map[string]any)["node_id"] != "n2" {
		t.Fatalf("%d %s", code, raw)
	}
	if len(scripts) != 1 || !strings.HasPrefix(scripts[0], "me@Mini-Box.local|sh -s|") || !strings.Contains(scripts[0], "fridge-v$v") || !strings.Contains(scripts[0], "v=0.2.0") || !strings.Contains(scripts[0], "enroll --name mini-box-local") {
		t.Fatalf("scripts %v", scripts)
	}
}

func TestShareAndUnshareByName(t *testing.T) {
	home := isolate(t)
	var sent []string
	status := 200
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		sent = append(sent, r.Method+" "+r.URL.Path+" "+string(raw))
		w.WriteHeader(status)
		w.Write([]byte(`{"changed":["pokemon"]}`))
	}))
	defer srv.Close()
	controlHTTP = srv.Client()
	state, _ := json.Marshal(map[string]string{"server": srv.URL, "node_id": "n1", "node_token": "fnode_0123456789abcdef0123", "name": "box"})
	os.WriteFile(filepath.Join(home, "node.json"), state, 0o600)

	for _, args := range [][]string{
		{"share", "list"},
		{"share", "@Robin", "pokemon", "kids", "--dry-run"},
		{"unshare", "robin", "pokemon"},
		{"unshare", "robin", "--all"},
	} {
		if doc, code, raw := runCLI(t, args...); code != 0 || doc["changed"] == nil {
			t.Fatalf("%v: %d %s", args, code, raw)
		}
	}
	want := []string{
		`GET /fridge/node/shares `,
		`PUT /fridge/node/shares {"username":"robin","shared":true,"things":["pokemon","kids"],"dry_run":true}`,
		`PUT /fridge/node/shares {"username":"robin","shared":false,"things":["pokemon"]}`,
		`PUT /fridge/node/shares {"username":"robin","shared":false,"everything":true}`,
	}
	if strings.Join(sent, "\n") != strings.Join(want, "\n") {
		t.Fatalf("sent %q", sent)
	}
	for _, args := range [][]string{
		{"share"}, {"share", "robin"}, {"share", "robin", "--all"}, {"unshare", "robin"}, {"unshare", "robin", "kids", "--all"},
		{"unshare", "--all"}, {"share", "robin", "kids", "--dryrun"}, {"share", "robin@example.test", "kids"},
	} {
		if _, code, raw := runCLI(t, args...); code != 64 {
			t.Fatalf("%v: %d %s", args, code, raw)
		}
	}
	if len(sent) != len(want) {
		t.Fatalf("sent %q", sent)
	}
	for answer, code := range map[int]string{401: "node_unauthorized", 403: "person_not_added", 404: "unknown_thing", 409: "own_copy_only", 429: "rate_limited"} {
		status = answer
		if _, _, raw := runCLI(t, "share", "robin", "kids"); !strings.Contains(raw, `"`+code+`"`) {
			t.Fatalf("%d %s", answer, raw)
		}
	}
}
