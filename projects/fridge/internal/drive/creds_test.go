package drive

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

func tokenServer(t *testing.T, check func(url.Values)) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		check(r.PostForm)
		w.Header().Set("Content-Type", "application/json")
		resp := map[string]any{"access_token": "fresh-access", "token_type": "Bearer", "expires_in": 3600}
		if r.PostForm.Get("grant_type") == "authorization_code" {
			resp["refresh_token"] = "new-refresh"
		}
		json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestRefreshPersists(t *testing.T) {
	f := newFakeDrive(t)
	f.add("root", "coldstore", folderMime, nil)
	refreshes := 0
	ts := tokenServer(t, func(v url.Values) {
		refreshes++
		if v.Get("refresh_token") != "keep-refresh" || v.Get("client_id") != "cid" {
			t.Errorf("refresh form %v", v)
		}
	})
	path := filepath.Join(t.TempDir(), "drive.json")
	creds := Credentials{Client: Client{"cid", "csecret"}, Token: &oauth2.Token{AccessToken: "stale", RefreshToken: "keep-refresh", Expiry: time.Now().Add(-time.Hour)}, Root: "coldstore"}
	if err := SaveCredentials(path, creds); err != nil {
		t.Fatal(err)
	}
	d, err := Open(context.Background(), path, Endpoints{API: f.srv.URL, TokenURL: ts.URL, HTTP: f.srv.Client()}, Options{Interval: time.Microsecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := d.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	if refreshes != 1 || f.auth[0] != "Bearer fresh-access" {
		t.Fatalf("refreshes=%d auth=%v", refreshes, f.auth)
	}
	got, err := LoadCredentials(path)
	if err != nil || got.Token.AccessToken != "fresh-access" || got.Token.RefreshToken != "keep-refresh" || got.Client.Secret != "csecret" {
		t.Fatalf("%+v %v", got, err)
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(path)
		if st.Mode().Perm() != 0o600 {
			t.Fatalf("mode %v", st.Mode())
		}
	}
	leftovers, _ := filepath.Glob(path + ".*.tmp")
	if len(leftovers) != 0 {
		t.Fatalf("temp files left: %v", leftovers)
	}
}

const sampleConf = `# rclone config
[other]
type = s3

[gdrive]
type = drive
client_id = test-client.apps.googleusercontent.com
client_secret = test-secret
scope = drive
token = {"access_token":"ya29.test","token_type":"Bearer","refresh_token":"1//test","expiry":"2026-01-01T00:00:00Z"}

[shared]
type = drive
team_drive = 0ABC
token = {"refresh_token":"x"}

[builtin]
type = drive
token = {"refresh_token":"y"}
`

func TestAdopt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rclone.conf")
	os.WriteFile(path, []byte(sampleConf), 0o600)
	c, err := Adopt(path, "gdrive", Client{})
	if err != nil {
		t.Fatal(err)
	}
	if c.Client.ID != "test-client.apps.googleusercontent.com" || c.Token.RefreshToken != "1//test" || c.Root != "coldstore" {
		t.Fatalf("%+v", c)
	}
	if c, _ := Adopt(path, "gdrive:archive/cold/", Client{}); c.Root != "archive/cold" {
		t.Fatalf("root %q", c.Root)
	}
	for spec, want := range map[string]error{"other": ErrRcloneRemote, "nope": ErrRcloneRemote, "shared": ErrRcloneShared, "builtin": ErrNoClient} {
		if _, err := Adopt(path, spec, Client{}); !errors.Is(err, want) {
			t.Errorf("%s: %v", spec, err)
		}
	}
	if c, err := Adopt(path, "builtin", Client{"env-id", "env-secret"}); err != nil || c.Client.ID != "env-id" {
		t.Fatalf("fallback: %+v %v", c, err)
	}
	enc := filepath.Join(t.TempDir(), "enc.conf")
	os.WriteFile(enc, []byte("# Encrypted rclone configuration File\n\nRCLONE_ENCRYPT_V0:\nabc"), 0o600)
	if _, err := Adopt(enc, "gdrive", Client{}); !errors.Is(err, ErrRcloneEncrypted) {
		t.Fatalf("encrypted: %v", err)
	}
	if _, err := Adopt(filepath.Join(t.TempDir(), "none"), "gdrive", Client{}); !errors.Is(err, ErrRcloneConfig) {
		t.Fatalf("missing: %v", err)
	}
}

func TestRcloneConfigCandidates(t *testing.T) {
	env := map[string]string{"APPDATA": "/appdata", "XDG_CONFIG_HOME": "/xdg"}
	e := Env{Getenv: func(k string) string { return env[k] }, Home: "/home/u", GOOS: "windows",
		LookPath: func(string) (string, error) { return "/bin/rclone", nil }}
	got := RcloneConfigCandidates(e)
	want := []string{"/bin/rclone.conf", "/xdg/rclone/rclone.conf", "/appdata/rclone/rclone.conf", "/home/u/.config/rclone/rclone.conf", "/home/u/.rclone.conf"}
	for i := range want {
		want[i] = filepath.FromSlash(want[i])
	}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %v", got)
	}
	env["RCLONE_CONFIG"] = "/explicit.conf"
	if got := RcloneConfigCandidates(e); len(got) != 1 || got[0] != "/explicit.conf" {
		t.Fatalf("explicit %v", got)
	}
}

func TestLoginPKCE(t *testing.T) {
	ts := tokenServer(t, func(v url.Values) {
		if v.Get("code") != "the-code" || v.Get("code_verifier") == "" || !strings.HasPrefix(v.Get("redirect_uri"), "http://127.0.0.1:") {
			t.Errorf("exchange form %v", v)
		}
	})
	browse := func(raw string) error {
		u, err := url.Parse(raw)
		if err != nil {
			return err
		}
		q := u.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("scope") != Scope || q.Get("access_type") != "offline" {
			t.Errorf("auth url %v", q)
		}
		go func() {
			bad, err := http.Get(q.Get("redirect_uri") + "?state=wrong&code=evil")
			if err == nil {
				bad.Body.Close()
			}
			resp, err := http.Get(q.Get("redirect_uri") + "?state=" + url.QueryEscape(q.Get("state")) + "&code=the-code")
			if err == nil {
				resp.Body.Close()
			}
		}()
		return nil
	}
	tok, err := Login(context.Background(), Client{"cid", "sec"}, LoginOptions{AuthURL: "https://auth.invalid/o", TokenURL: ts.URL, Browse: browse, Timeout: 5 * time.Second})
	if err != nil || tok.RefreshToken != "new-refresh" {
		t.Fatalf("%+v %v", tok, err)
	}
	_, err = Login(context.Background(), Client{"cid", "sec"}, LoginOptions{TokenURL: ts.URL, Browse: func(string) error { return nil }, Timeout: 50 * time.Millisecond})
	if !errors.Is(err, ErrLoginTimeout) {
		t.Fatalf("timeout: %v", err)
	}
	if _, err := Login(context.Background(), Client{}, LoginOptions{}); !errors.Is(err, ErrNoClient) {
		t.Fatalf("no client: %v", err)
	}
}
