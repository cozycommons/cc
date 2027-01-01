package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
	"github.com/cozycommons/cc/projects/fridge/internal/tailnet"
)

const hostile = "HOSTILE<script>‮"

func isolate(t *testing.T) string {
	dir := t.TempDir()
	t.Setenv("FRIDGE_HOME", dir)
	t.Setenv("FRIDGE_IDENTITY", "")
	t.Setenv("FRIDGE_RECIPIENTS", "")
	t.Setenv("FRIDGE_KEYSTORE", "")
	keychain = &keystore.Memory{}
	t.Setenv("FRIDGE_SERVER", "")
	t.Setenv("FRIDGE_OAUTH_CLIENT_ID", "")
	t.Setenv("FRIDGE_OAUTH_CLIENT_SECRET", "")
	var log bytes.Buffer
	stderr = &log
	browse = func(string) error { return nil }
	pollEvery = time.Millisecond
	t.Setenv("FRIDGE_FREEZER", "")
	findTailscale = func() (tailnet.Tailscale, error) { return nil, tailnet.ErrAbsent }
	t.Cleanup(func() {
		stderr = os.Stderr
		browse = openBrowser
		pollEvery = 0
		controlHTTP = nil
		keychain = keystore.OS{Service: keystore.Service}
		findTailscale = realFindTailscale
	})
	return dir
}

func runCLI(t *testing.T, args ...string) (map[string]any, int, string) {
	var out bytes.Buffer
	code := execute(args, &out)
	var doc map[string]any
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatalf("stdout is not one JSON document: %q", out.String())
	}
	return doc, code, out.String()
}

func TestHostileServerNeverReachesStdout(t *testing.T) {
	responses := []func(w http.ResponseWriter, r *http.Request, origin string){
		func(w http.ResponseWriter, r *http.Request, origin string) {
			w.WriteHeader(500)
			fmt.Fprintf(w, `{"error":{"code":%q,"message":%q}}`, hostile, hostile)
		},
		func(w http.ResponseWriter, r *http.Request, origin string) {
			w.WriteHeader(418)
			fmt.Fprintf(w, `{"error":{"code":%q}}`, hostile)
		},
		func(w http.ResponseWriter, r *http.Request, origin string) {
			fmt.Fprintf(w, `{"enrollment_id":%q,"poll_token":"pollpollpoll","approve_url":"https://evil.example/","fingerprint":"x"}`, hostile)
		},
		func(w http.ResponseWriter, r *http.Request, origin string) {
			if strings.HasSuffix(r.URL.Path, "/poll") {
				fmt.Fprintf(w, `{"state":%q}`, hostile)
				return
			}
			fmt.Fprintf(w, `{"enrollment_id":"e1","poll_token":"pollpollpoll","approve_url":%q,"fingerprint":%q}`, origin+"/approve", hostile)
		},
		func(w http.ResponseWriter, r *http.Request, origin string) {
			if strings.HasSuffix(r.URL.Path, "/poll") {
				fmt.Fprintf(w, `{"state":"approved","node_id":%q,"node_token":%q}`, hostile, "fnode_"+hostile)
				return
			}
			fmt.Fprintf(w, `{"enrollment_id":"e1","poll_token":"pollpollpoll","approve_url":%q,"fingerprint":"ab"}`, origin+"/approve")
		},
		func(w http.ResponseWriter, r *http.Request, origin string) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/poll"):
				fmt.Fprint(w, `{"state":"approved","node_id":"n1","node_token":"fnode_0123456789abcdef0123"}`)
			case r.URL.Path == "/fridge/enroll":
				fmt.Fprintf(w, `{"enrollment_id":"e1","poll_token":"pollpollpoll","approve_url":%q,"fingerprint":"ab"}`, origin+"/approve")
			default:
				fmt.Fprintf(w, `{"node_id":%q,"owner_drive_ready":true,"peers":[{"name":%q}]}`, hostile, hostile)
			}
		},
	}
	for i, respond := range responses {
		isolate(t)
		var srv *httptest.Server
		srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { respond(w, r, srv.URL) }))
		controlHTTP = srv.Client()
		doc, code, raw := runCLI(t, "enroll", "--server", srv.URL, "--name", "box")
		srv.Close()
		if code == 0 || doc["error"] == nil {
			t.Fatalf("case %d: expected an error, got %s", i, raw)
		}
		if strings.Contains(raw, "HOSTILE") || strings.Contains(raw, "evil") {
			t.Fatalf("case %d leaked: %s", i, raw)
		}
		if log := stderr.(*bytes.Buffer).String(); strings.Contains(log, "HOSTILE") {
			t.Fatalf("case %d leaked to stderr: %s", i, log)
		}
	}
}

func TestDriveAdoptNeverPrintsSecrets(t *testing.T) {
	dir := isolate(t)
	conf := filepath.Join(t.TempDir(), "rclone.conf")
	os.WriteFile(conf, []byte("[gdrive]\ntype = drive\nclient_id = cid-SENTINEL\nclient_secret = secret-SENTINEL\ntoken = {\"access_token\":\"acc-SENTINEL\",\"refresh_token\":\"ref-SENTINEL\"}\n"), 0o600)
	doc, code, raw := runCLI(t, "drive", "adopt", "--rclone-remote", "gdrive", "--rclone-config", conf)
	if code != 0 || doc["root"] != "coldstore" {
		t.Fatalf("%d %s", code, raw)
	}
	log := stderr.(*bytes.Buffer).String()
	if strings.Contains(raw+log, "SENTINEL") {
		t.Fatalf("secret printed: %s %s", raw, log)
	}
	stored, err := os.ReadFile(filepath.Join(dir, "drive.json"))
	if err != nil || !strings.Contains(string(stored), "ref-SENTINEL") {
		t.Fatalf("drive.json: %v", err)
	}
	_, code, raw = runCLI(t, "drive", "adopt", "--rclone-remote", "nope", "--rclone-config", conf)
	if code != 2 || !strings.Contains(raw, "rclone_remote_invalid") {
		t.Fatalf("%d %s", code, raw)
	}
}

func TestDoctorExitCode(t *testing.T) {
	isolate(t)
	doc, code, raw := runCLI(t, "doctor")
	if code != 9 || doc["ok"] != false {
		t.Fatalf("%d %s", code, raw)
	}
	for _, c := range doc["checks"].([]any) {
		check := c.(map[string]any)
		if check["ok"] != false || check["code"] == "" || check["code"] == "failed" {
			t.Fatalf("check without a specific code: %s", raw)
		}
	}
}

func TestUsage(t *testing.T) {
	isolate(t)
	for _, args := range [][]string{{"enroll", "extra"}, {"drive", "adopt"}, {"handoff"}, {"doctor", "x"}, {"enroll", "--bogus"}} {
		if _, code, _ := runCLI(t, args...); code != 64 {
			t.Fatalf("%v: exit %d", args, code)
		}
	}
	if _, code, raw := runCLI(t, "enroll", "--server", "http://example.com"); code != 64 || !strings.Contains(raw, "bad_server") {
		t.Fatalf("%d %s", code, raw)
	}
}

func TestKeysMigrate(t *testing.T) {
	dir := isolate(t)
	doc, code, _ := runCLI(t, "keys", "migrate")
	if code != 7 || doc["error"].(map[string]any)["code"] != "keystore_file" {
		t.Fatalf("file backend: %d %v", code, doc)
	}
	t.Setenv("FRIDGE_KEYSTORE", "os")
	memory := &keystore.Memory{}
	keychain = memory
	os.WriteFile(filepath.Join(dir, "machine.txt"), []byte("AGE-SECRET-KEY-MACHINE-SENTINEL\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "node.json"), []byte(`{"server":"https://api","node_id":"node-1","node_token":"fnode_SENTINEL","name":"pc"}`), 0o600)
	doc, code, raw := runCLI(t, "keys", "migrate")
	if code != 0 || strings.Contains(raw, "SENTINEL") {
		t.Fatalf("%d %s", code, raw)
	}
	if string(memory.Entries["node-token"]) != "fnode_SENTINEL" || doc["keystore"].(map[string]any)["backend"] != "os" {
		t.Fatalf("%v %v", memory.Entries, doc)
	}
	if _, err := os.Stat(filepath.Join(dir, "machine.txt")); !os.IsNotExist(err) {
		t.Fatal("machine.txt left behind")
	}
	if _, code, _ := runCLI(t, "keys", "migrate"); code != 0 {
		t.Fatal("second run must succeed")
	}
	doc, _, _ = runCLI(t, "doctor")
	if doc["keystore"].(map[string]any)["backend"] != "os" {
		t.Fatalf("%v", doc)
	}
}

func TestVersionAndOfflineCatalogCommands(t *testing.T) {
	isolate(t)
	for _, flag := range []string{"version", "--version", "-v"} {
		doc, code, raw := runCLI(t, flag)
		if code != 0 || doc["version"] == "" || doc["os"] == "" || doc["arch"] == "" {
			t.Fatalf("%s: %d %s", flag, code, raw)
		}
	}
	// ls and stats work offline without Drive credentials or FRIDGE_FREEZER.
	if doc, code, raw := runCLI(t, "ls"); code != 0 || len(doc["objects"].([]any)) != 0 {
		t.Fatalf("offline ls: %d %s", code, raw)
	}
	if _, code, raw := runCLI(t, "stats"); code != 0 {
		t.Fatalf("offline stats: %d %s", code, raw)
	}

	// Freeze without --name defaults from the source basename, and members lists files offline.
	t.Setenv("FRIDGE_FREEZER", t.TempDir())
	if _, code, raw := runCLI(t, "key", "init"); code != 0 {
		t.Fatal(raw)
	}
	src := filepath.Join(t.TempDir(), "Rust Course (2026)")
	os.MkdirAll(src, 0o755)
	os.WriteFile(filepath.Join(src, "lesson1.mp4"), []byte("video"), 0o644)
	frozen, code, raw := runCLI(t, "freeze", src, "--ns", "courses/rust")
	if code != 0 || frozen["name"] != "rust-course-2026" {
		t.Fatalf("default name freeze: %d %s", code, raw)
	}
	t.Setenv("FRIDGE_FREEZER", "")
	mem, code, raw := runCLI(t, "members", "courses/rust/rust-course-2026")
	if code != 0 || mem["name"] != "rust-course-2026" || len(mem["members"].([]any)) != 1 {
		t.Fatalf("offline members: %d %s", code, raw)
	}
	for _, args := range [][]string{{"find", "--path", "lesson1"}, {"find", "--path=lesson1"}, {"find", "lesson1", "--path", "--limit", "5"}} {
		found, code, raw := runCLI(t, args...)
		if code != 0 || len(found["members"].([]any)) != 1 {
			t.Fatalf("%v: %d %s", args, code, raw)
		}
	}
	if _, code, _ := runCLI(t, "find", "--path"); code != 64 {
		t.Fatalf("find --path without query: exit %d", code)
	}
}

func TestSearchStaysSmallAndUsageCountsRetrievals(t *testing.T) {
	isolate(t)
	t.Setenv("FRIDGE_FREEZER", t.TempDir())
	if _, code, raw := runCLI(t, "key", "init"); code != 0 {
		t.Fatal(raw)
	}
	src := t.TempDir()
	for i := range 200 {
		os.WriteFile(filepath.Join(src, "frame-"+strconv.Itoa(i)+".json"), []byte(strconv.Itoa(i)), 0o644)
	}
	if _, code, raw := runCLI(t, "freeze", src, "--ns", "runs", "--name", "one", "--purpose", "arm sweep"); code != 0 {
		t.Fatal(raw)
	}
	for _, args := range [][]string{{"ls", "runs"}, {"find", "sweep"}} {
		doc, code, raw := runCLI(t, args...)
		objects, _ := doc["objects"].([]any)
		if code != 0 || len(objects) != 1 || len(raw) > 1024 || objects[0].(map[string]any)["purpose"] != "arm sweep" {
			t.Fatalf("%v: %d, %d bytes: %.300s", args, code, len(raw), raw)
		}
	}
	if doc, _, _ := runCLI(t, "usage", "runs"); doc["log_since"] != nil || doc["objects"].([]any)[0].(map[string]any)["last_access"] != nil {
		t.Fatalf("usage before any retrieval: %v", doc)
	}
	if _, code, raw := runCLI(t, "thaw", "runs/one", filepath.Join(t.TempDir(), "f"), "--member", "frame-7.json"); code != 0 {
		t.Fatal(raw)
	}
	doc, code, raw := runCLI(t, "usage", "runs")
	if code != 0 || doc["objects"].([]any)[0].(map[string]any)["accesses"] != float64(1) {
		t.Fatalf("usage: %d %s", code, raw)
	}
	if doc, _, _ := runCLI(t, "usage", "--unused-days", "30"); len(doc["objects"].([]any)) != 0 {
		t.Fatalf("a new object is listed as unused: %v", doc)
	}
	if _, code, _ := runCLI(t, "usage", "--unused-days", "-1"); code != 64 {
		t.Fatalf("negative days: exit %d", code)
	}

	// Freeze with --ttl and test prune dry-run + --apply + irreplaceable rejection.
	ttlDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(ttlDir, "snap.bin"), []byte("snapshot-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, code, raw := runCLI(t, "freeze", ttlDir, "--ns", "backups", "--name", "bad-irrep", "--class", "irreplaceable", "--ttl", "7d"); code != 64 {
		t.Fatalf("irreplaceable ttl should exit 64, got %d: %s", code, raw)
	}
	doc, code, raw = runCLI(t, "freeze", ttlDir, "--ns", "backups", "--name", "short-lived", "--class", "cited", "--ttl", "1ms")
	if code != 0 || doc["expires_at"] == nil {
		t.Fatalf("freeze with ttl: %d %s", code, raw)
	}
	time.Sleep(5 * time.Millisecond)
	doc, code, raw = runCLI(t, "prune", "backups")
	if code != 0 || doc["applied"] != false || doc["count"] != float64(1) {
		t.Fatalf("prune dry-run: %d %s", code, raw)
	}
	doc, code, raw = runCLI(t, "prune", "backups", "--apply")
	if code != 0 || doc["applied"] != true || doc["count"] != float64(1) {
		t.Fatalf("prune apply: %d %s", code, raw)
	}
	doc, code, raw = runCLI(t, "ls", "backups")
	if code != 0 || len(doc["objects"].([]any)) != 0 {
		t.Fatalf("ls after prune: %d %s", code, raw)
	}
}

func TestTTLPublicationAndCompression(t *testing.T) {
	home := isolate(t)
	t.Setenv("FRIDGE_FREEZER", t.TempDir())
	if _, exit, raw := runCLI(t, "key", "init"); exit != 0 {
		t.Fatal(raw)
	}
	src := filepath.Join(t.TempDir(), "snap")
	freeze := []string{"freeze", src, "--ns", "samples"}
	for _, tc := range []struct {
		args []string
		code string
	}{
		{append(freeze, "--ttl=1h", "--publish"), "publish_ttl"},
		{append(freeze, "--compression=slow"), "bad_compression"},
	} {
		if doc, exit, raw := runCLI(t, tc.args...); exit != 64 || doc["error"].(map[string]any)["code"] != tc.code {
			t.Fatalf("usage: %d %s", exit, raw)
		}
	}
	for _, level := range []string{"fast", "default", "better", "best"} {
		if err := os.WriteFile(src, []byte(strings.Repeat(level, 1024)), 0600); err != nil {
			t.Fatal(err)
		}
		if doc, exit, raw := runCLI(t, append(freeze, "--ttl", "1d", "--name", level, "--compression", level)...); exit != 0 || doc["status"] != "stored" {
			t.Fatalf("freeze: %d %s", exit, raw)
		}
	}
	if doc, exit, raw := runCLI(t, "publish", "samples/fast"); exit != 64 || doc["error"].(map[string]any)["code"] != "publish_ttl" {
		t.Fatalf("publish: %d %s", exit, raw)
	}
	if err := os.Remove(filepath.Join(home, "catalog.sqlite")); err != nil {
		t.Fatal(err)
	}
	if doc, exit, raw := runCLI(t, "verify"); exit != 0 || doc["checked"] != float64(0) {
		t.Fatalf("verify offline: %d %s", exit, raw)
	}
	if doc, exit, raw := runCLI(t, "verify", "--sync", "--full"); exit != 0 || doc["ok"] != float64(4) {
		t.Fatalf("verify synced: %d %s", exit, raw)
	}
}

func TestPrunePartialFailureJSON(t *testing.T) {
	isolate(t)
	root := t.TempDir()
	t.Setenv("FRIDGE_FREEZER", root)
	if _, exit, raw := runCLI(t, "key", "init"); exit != 0 {
		t.Fatal(raw)
	}
	var failed, good map[string]any
	for _, name := range []string{"failed", "good"} {
		src := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(src, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		doc, exit, raw := runCLI(t, "freeze", src, "--ns", "samples", "--ttl", "1ms")
		if exit != 0 {
			t.Fatal(raw)
		}
		if name == "failed" {
			failed = doc
		} else {
			good = doc
		}
	}
	path := filepath.Join(root, failed["remote_path"].(string))
	if err := os.WriteFile(path, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	doc, exit, raw := runCLI(t, "prune", "samples", "--apply", "--gc-grace=0")
	if exit != 3 || doc["error"].(map[string]any)["code"] != "integrity" || doc["count"] != float64(2) || doc["reclaimed_bytes"] != good["packed"] || doc["pending_bytes"] != failed["packed"] || len(doc["errors"].([]any)) != 1 {
		t.Fatalf("partial: %d %s", exit, raw)
	}
	if failure := doc["errors"].([]any)[0].(map[string]any); failure["error"] != "integrity" || failure["id"] != failed["id"] {
		t.Fatalf("failure: %v", failure)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
}

func TestZeroGCGrace(t *testing.T) {
	isolate(t)
	t.Setenv("FRIDGE_FREEZER", t.TempDir())
	if _, exit, raw := runCLI(t, "key", "init"); exit != 0 {
		t.Fatal(raw)
	}
	for _, zero := range []string{"0s", "0h", "0m", "0d", "0ms", "0h0m"} {
		if _, exit, raw := runCLI(t, "prune", "--gc-grace", zero); exit != 0 {
			t.Fatalf("%s: %d %s", zero, exit, raw)
		}
		if _, exit, raw := runCLI(t, "freeze", "src", "--ns", "samples", "--ttl", zero); exit != 64 {
			t.Fatalf("ttl %s: %d %s", zero, exit, raw)
		}
	}
}
