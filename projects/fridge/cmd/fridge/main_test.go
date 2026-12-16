package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/tailnet"
)

const hostile = "HOSTILE<script>‮"

func isolate(t *testing.T) string {
	dir := t.TempDir()
	t.Setenv("FRIDGE_HOME", dir)
	t.Setenv("FRIDGE_IDENTITY", "")
	t.Setenv("FRIDGE_RECIPIENTS", "")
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
