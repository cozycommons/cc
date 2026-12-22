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

	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
	"golang.org/x/oauth2"
)

func testPaths(t *testing.T, keychain keystore.Store, mode string) config.Paths {
	t.Setenv("FRIDGE_HOME", t.TempDir())
	t.Setenv("FRIDGE_IDENTITY", "")
	t.Setenv("FRIDGE_RECIPIENTS", "")
	t.Setenv("FRIDGE_KEYSTORE", mode)
	p, err := config.ResolveWith(keychain)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRefreshWritesOnlyTokenEntry(t *testing.T) {
	f := newFakeDrive(t)
	f.add("root", "coldstore", folderMime, nil)
	ts := tokenServer(t, func(url.Values) {})
	keychain := &keystore.Memory{}
	paths := testPaths(t, keychain, "os")
	creds := Credentials{Client: Client{"cid", "csecret"}, Token: &oauth2.Token{AccessToken: "stale", RefreshToken: "keep-refresh", Expiry: time.Now().Add(-time.Hour)}, Root: "coldstore"}
	if err := SaveCredentials(paths, creds); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(paths.Drive)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(before), "csecret") || strings.Contains(string(before), "keep-refresh") {
		t.Fatalf("drive.json holds secrets: %s", before)
	}
	beforeInfo, _ := os.Stat(paths.Drive)
	client := string(keychain.Entries[config.DriveClient])
	d, err := Open(context.Background(), paths, Endpoints{API: f.srv.URL, TokenURL: ts.URL, HTTP: f.srv.Client()}, Options{Interval: time.Microsecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(paths.Drive)
	afterInfo, _ := os.Stat(paths.Drive)
	if string(after) != string(before) || !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		t.Fatal("refresh rewrote drive.json")
	}
	if string(keychain.Entries[config.DriveClient]) != client {
		t.Fatal("refresh rewrote the client entry")
	}
	if !strings.Contains(string(keychain.Entries[config.DriveToken]), "fresh-access") {
		t.Fatalf("token entry %s", keychain.Entries[config.DriveToken])
	}
	got, err := LoadCredentials(paths)
	if err != nil || got.Token.AccessToken != "fresh-access" || got.Client.Secret != "csecret" || got.Root != "coldstore" {
		t.Fatalf("%+v %v", got, err)
	}
}

func TestOversizeTokenStaysInFile(t *testing.T) {
	keychain := &keystore.Memory{Limit: 200}
	paths := testPaths(t, keychain, "os")
	big := strings.Repeat("a", 300)
	creds := Credentials{Client: Client{"cid", "csecret"}, Token: &oauth2.Token{AccessToken: big, RefreshToken: "r"}, Root: "coldstore"}
	if err := SaveCredentials(paths, creds); err != nil {
		t.Fatal(err)
	}
	if _, ok := keychain.Entries[config.DriveToken]; ok {
		t.Fatal("oversize token reached the keychain")
	}
	if _, ok := keychain.Entries[config.DriveClient]; !ok {
		t.Fatal("client should be in the keychain")
	}
	got, err := LoadCredentials(paths)
	if err != nil || got.Token.AccessToken != big {
		t.Fatalf("%v", err)
	}
	st := paths.Secrets().Status()
	if len(st.Warnings) != 1 || st.Warnings[0].Account != config.DriveToken {
		t.Fatalf("%+v", st)
	}
}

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
	paths := testPaths(t, &keystore.Memory{}, "")
	path := paths.Drive
	creds := Credentials{Client: Client{"cid", "csecret"}, Token: &oauth2.Token{AccessToken: "stale", RefreshToken: "keep-refresh", Expiry: time.Now().Add(-time.Hour)}, Root: "coldstore"}
	if err := SaveCredentials(paths, creds); err != nil {
		t.Fatal(err)
	}
	d, err := Open(context.Background(), paths, Endpoints{API: f.srv.URL, TokenURL: ts.URL, HTTP: f.srv.Client()}, Options{Interval: time.Microsecond})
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
	got, err := LoadCredentials(paths)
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

func TestRefreshKeepsANewerLogin(t *testing.T) {
	f := newFakeDrive(t)
	f.add("root", "coldstore", folderMime, nil)
	ts := tokenServer(t, func(url.Values) {})
	paths := testPaths(t, &keystore.Memory{}, "")
	creds := Credentials{Client: Client{"cid", "csecret"}, Token: &oauth2.Token{AccessToken: "stale", RefreshToken: "old-refresh", Expiry: time.Now().Add(-time.Hour)}, Root: "coldstore"}
	if err := SaveCredentials(paths, creds); err != nil {
		t.Fatal(err)
	}
	d, err := Open(context.Background(), paths, Endpoints{API: f.srv.URL, TokenURL: ts.URL, HTTP: f.srv.Client()}, Options{Interval: time.Microsecond})
	if err != nil {
		t.Fatal(err)
	}
	creds.Token = &oauth2.Token{AccessToken: "new-access", RefreshToken: "new-refresh"}
	if err := SaveCredentials(paths, creds); err != nil {
		t.Fatal(err)
	}
	if err := d.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	got, err := LoadCredentials(paths)
	if err != nil || got.Token.RefreshToken != "new-refresh" || got.Token.AccessToken != "new-access" {
		t.Fatalf("%+v %v", got, err)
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

type flakyKeychain struct {
	*keystore.Memory
	missing int
}

func (k *flakyKeychain) Get(name string) ([]byte, error) {
	if name == config.DriveClient && k.missing > 0 {
		k.missing--
		return nil, keystore.ErrNotFound
	}
	return k.Memory.Get(name)
}

func TestHalfReadLoginIsReadAgain(t *testing.T) {
	keychain := &flakyKeychain{Memory: &keystore.Memory{}}
	paths := testPaths(t, keychain, "os")
	if err := SaveCredentials(paths, Credentials{Client: Client{"cid", "csecret"}, Token: &oauth2.Token{RefreshToken: "keep-refresh"}}); err != nil {
		t.Fatal(err)
	}
	keychain.missing = 2
	if c, err := LoadCredentials(paths); err != nil || c.Client.Secret != "csecret" {
		t.Fatalf("%+v %v", c, err)
	}
	keychain.missing = 100
	if _, err := LoadCredentials(paths); !errors.Is(err, ErrNoClient) {
		t.Fatalf("a login that stays incomplete = %v", err)
	}
}
