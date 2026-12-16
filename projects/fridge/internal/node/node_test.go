package node

import (
	"bytes"
	"encoding/json"

	"context"
	"encoding/base64"
	"errors"
	"filippo.io/age"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/drive"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
	"golang.org/x/oauth2"
)

type stubFreezer struct{ ping, list error }

func (s stubFreezer) Ping(context.Context) error { return s.ping }
func (s stubFreezer) List(context.Context, string) ([]remote.Info, error) {
	return nil, s.list
}

func home(t *testing.T) config.Paths {
	t.Setenv("FRIDGE_HOME", t.TempDir())
	t.Setenv("FRIDGE_IDENTITY", "")
	t.Setenv("FRIDGE_RECIPIENTS", "")
	t.Setenv("FRIDGE_KEYSTORE", "")
	p, err := config.ResolveWith(&keystore.Memory{})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func testEnv(p config.Paths, cp *fakeCP) Env {
	return Env{
		Paths:       p,
		Server:      cp.srv.URL,
		Name:        "laptop",
		Version:     "test",
		PollEvery:   time.Millisecond,
		PollTimeout: 5 * time.Second,
		Browse:      func(string) error { return nil },
		Client: func(server, token string) *Client {
			return &Client{Server: server, Token: token, HTTP: cp.srv.Client()}
		},
		DriveLogin: func(context.Context) error {
			return drive.SaveCredentials(p, sampleCreds())
		},
		OpenFreezer: func(context.Context) (Freezer, error) { return stubFreezer{}, nil },
	}
}

func sampleCreds() drive.Credentials {
	return drive.Credentials{Client: drive.Client{ID: "cid", Secret: "csecret"}, Token: &oauth2.Token{AccessToken: "acc", RefreshToken: "refresh-SENTINEL"}, Root: "coldstore"}
}

func TestEnrollFirstMachine(t *testing.T) {
	cp := newFakeCP(t)
	p := home(t)
	var browsed []string
	e := testEnv(p, cp)
	e.Browse = func(u string) error { browsed = append(browsed, u); return nil }
	res, err := Enroll(context.Background(), e)
	if err != nil {
		t.Fatal(err)
	}
	if res.Enrollment != "approved" || res.Drive != "login" || res.Identity != "created" || res.MachineKey != "created" || res.NodeID == "" {
		t.Fatalf("%+v", res)
	}
	if len(browsed) != 1 || !strings.HasPrefix(browsed[0], cp.srv.URL+"/account") {
		t.Fatalf("browsed %v", browsed)
	}
	st, err := LoadState(p)
	if err != nil || !strings.HasPrefix(st.NodeToken, "fnode_") || st.Server != cp.srv.URL {
		t.Fatalf("%+v %v", st, err)
	}
	if runtime.GOOS != "windows" {
		for _, f := range []string{p.Node, p.Machine, p.Identity, p.Drive} {
			if info, _ := os.Stat(f); info.Mode().Perm() != 0o600 {
				t.Fatalf("%s mode %v", f, info.Mode())
			}
		}
	}
	again, err := Enroll(context.Background(), e)
	if err != nil || again.Enrollment != "existing" || again.Drive != "present" || again.Identity != "present" || again.MachineKey != "present" {
		t.Fatalf("%+v %v", again, err)
	}
	if cp.enrollCalls != 1 {
		t.Fatalf("enroll calls %d", cp.enrollCalls)
	}
	for _, n := range cp.nodes {
		if !n.hasDrive {
			t.Fatal("heartbeat did not report Drive")
		}
	}
}

func TestTokenIssuedOnce(t *testing.T) {
	cp := newFakeCP(t)
	p := home(t)
	e := testEnv(p, cp)
	if _, err := Enroll(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	c := &Client{Server: cp.srv.URL, HTTP: cp.srv.Client()}
	if r, err := c.Poll(context.Background(), "enr-1", "poll-secret-enr-1"); !errors.Is(err, ErrResponse) || r.NodeToken != "" {
		t.Fatalf("second approved poll must carry no token: %+v %v", r, err)
	}
	if err := config.WriteSecret(p.Node, []byte("{}"), true); err == nil {
		t.Fatal("node.json must be created exclusively")
	}
}

func TestEnrollDeniedAndExpired(t *testing.T) {
	for state, want := range map[string]error{"denied": ErrDenied, "expired": ErrExpired} {
		cp := newFakeCP(t)
		cp.finalState = state
		p := home(t)
		if _, err := Enroll(context.Background(), testEnv(p, cp)); !errors.Is(err, want) {
			t.Fatalf("%s: %v", state, err)
		}
		if _, err := os.Stat(p.Node); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s: node.json written", state)
		}
	}
}

func TestEnrollRejectsBadInput(t *testing.T) {
	cp := newFakeCP(t)
	p := home(t)
	e := testEnv(p, cp)
	e.Name = "Bad Name"
	if _, err := Enroll(context.Background(), e); !errors.Is(err, ErrBadLabel) {
		t.Fatal(err)
	}
	e = testEnv(p, cp)
	e.Server = "http://example.com"
	if _, err := Enroll(context.Background(), e); !errors.Is(err, ErrBadServer) {
		t.Fatal(err)
	}
	e = testEnv(p, cp)
	cp.approveOrigin = "https://evil.example"
	if _, err := Enroll(context.Background(), e); !errors.Is(err, ErrResponse) {
		t.Fatalf("foreign approve_url: %v", err)
	}
}

func TestApproveURLMayUseTheSiteOfAnAPIHost(t *testing.T) {
	c := &Client{Server: "https://api.cozycommons.dev"}
	for raw, want := range map[string]bool{
		"https://cozycommons.dev/account?enrollment=x#fridge": true,
		"https://api.cozycommons.dev/account":                 true,
		"https://evil.example/account":                        false,
		"https://cozycommons.dev.evil.example/account":        false,
		"https://evilcozycommons.dev/account":                 false,
		"http://cozycommons.dev/account":                      false,
		"https://user@cozycommons.dev/account":                false,
		"https://other.cozycommons.dev/account":               false,
	} {
		if got := c.sameOrigin(raw); got != want {
			t.Errorf("%s: got %v", raw, got)
		}
	}
}

func TestHandoffBetweenMachines(t *testing.T) {
	cp := newFakeCP(t)
	a := home(t)
	if _, err := Enroll(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	b := home(t)
	eb := testEnv(b, cp)
	eb.Name = "desktop"
	eb.HandoffTimeout = 5 * time.Second
	eb.DriveLogin = func(context.Context) error { t.Error("second machine must not log in"); return nil }
	done := make(chan error, 1)
	var res EnrollResult
	go func() {
		var err error
		res, err = Enroll(context.Background(), eb)
		done <- err
	}()
	served := 0
	deadline := time.Now().Add(5 * time.Second)
	for served == 0 && time.Now().Before(deadline) {
		r, err := ServeHandoffOnce(context.Background(), testEnv(a, cp))
		if err != nil {
			t.Fatal(err)
		}
		served = r.Served
		time.Sleep(5 * time.Millisecond)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if res.Drive != "handoff" || res.Identity != "handoff" || res.Enrollment != "approved" {
		t.Fatalf("%+v", res)
	}
	ka, _ := keys.Load(a.Identity, a.Recipients)
	kb, _ := keys.Load(b.Identity, b.Recipients)
	if ka.PublicKey() != kb.PublicKey() {
		t.Fatal("owner identity differs")
	}
	cb, err := drive.LoadCredentials(b)
	if err != nil || cb.Token.RefreshToken != "refresh-SENTINEL" || cb.Client.Secret != "csecret" || cb.Root != "coldstore" {
		t.Fatalf("%+v %v", cb, err)
	}
	if len(cp.acks) != 1 || len(cp.completed) != 1 || !strings.HasSuffix(cp.completed[0], "/complete") {
		t.Fatalf("acks %v completed %v", cp.acks, cp.completed)
	}
	for _, s := range cp.stored {
		raw, _ := base64.StdEncoding.DecodeString(string(s))
		if strings.Contains(string(raw), "SENTINEL") || strings.Contains(string(raw), "AGE-SECRET-KEY") {
			t.Fatal("server saw plaintext")
		}
	}
	if r, err := ServeHandoffOnce(context.Background(), testEnv(a, cp)); err != nil || r.Served != 0 {
		t.Fatalf("idle serve: %+v %v", r, err)
	}
}

func TestHandoffIdentityConflict(t *testing.T) {
	p := home(t)
	machine, _, err := machineKey(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := keys.Init(p.Identity); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "other.txt")
	keys.Init(other)
	otherData, _ := os.ReadFile(other)
	owner, _ := parseIdentity(otherData)
	sealed, _ := sealTo(machine.PublicKey(), Payload{DriveToken: sampleCreds().Token, DriveClient: sampleCreds().Client, OwnerIdentity: owner.String()})
	err = install(Env{Paths: p, Now: time.Now}, machine, Handoff{ID: "h", SealedPayload: base64.StdEncoding.EncodeToString(sealed)}, &EnrollResult{})
	if !errors.Is(err, ErrIdentityConflict) {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(p.Drive); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("drive.json installed despite conflict")
	}
}

func TestServeUnknownTarget(t *testing.T) {
	cp := newFakeCP(t)
	a := home(t)
	if _, err := Enroll(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	cp.tasks = append(cp.tasks, map[string]any{"task_id": "task-x", "kind": "handoff", "params": map[string]string{"to_node_id": "node-99"}})
	if _, err := ServeHandoffOnce(context.Background(), testEnv(a, cp)); !errors.Is(err, ErrHandoffTarget) {
		t.Fatalf("err = %v", err)
	}
	if len(cp.completed) != 1 || !strings.HasSuffix(cp.completed[0], "/fail:unknown_target") {
		t.Fatalf("%v", cp.completed)
	}
}

func codeOf(err error) string {
	switch {
	case errors.Is(err, keys.ErrNoIdentity):
		return "no_identity"
	case errors.Is(err, ErrNotEnrolled):
		return "not_enrolled"
	case errors.Is(err, ErrUnauthorized):
		return "node_unauthorized"
	case errors.Is(err, ErrClockSkew):
		return "clock_skew"
	case errors.Is(err, drive.ErrNoCredentials):
		return "no_drive"
	}
	return "failed"
}

func TestDoctor(t *testing.T) {
	cp := newFakeCP(t)
	p := home(t)
	e := testEnv(p, cp)
	e.OpenFreezer = func(context.Context) (Freezer, error) { return nil, drive.ErrNoCredentials }
	r := Doctor(context.Background(), e, codeOf)
	want := "identity:no_identity recipients:no_identity node_token:not_enrolled drive:no_drive freezer:no_drive clock:not_enrolled"
	if r.OK || summary(r) != want {
		t.Fatalf("empty home: %s", summary(r))
	}
	if _, err := Enroll(context.Background(), testEnv(p, cp)); err != nil {
		t.Fatal(err)
	}
	r = Doctor(context.Background(), testEnv(p, cp), codeOf)
	if !r.OK {
		t.Fatalf("healthy: %s", summary(r))
	}
	cp.serverTime = time.Now().Add(-time.Hour)
	e = testEnv(p, cp)
	e.OpenFreezer = func(context.Context) (Freezer, error) { return stubFreezer{list: drive.ErrUnavailable}, nil }
	r = Doctor(context.Background(), e, codeOf)
	if r.OK || summary(r) != "identity:ok recipients:ok node_token:ok drive:ok freezer:failed clock:clock_skew" {
		t.Fatalf("skew: %s", summary(r))
	}
	cp.nodes = map[string]*fakeNode{}
	r = Doctor(context.Background(), testEnv(p, cp), codeOf)
	if r.Checks[2].Code != "node_unauthorized" {
		t.Fatalf("revoked: %s", summary(r))
	}
}

func summary(r Report) string {
	var parts []string
	for _, c := range r.Checks {
		v := c.Code
		if c.OK {
			v = "ok"
		}
		parts = append(parts, c.Name+":"+v)
	}
	return strings.Join(parts, " ")
}

func sealTo(public string, p Payload) ([]byte, error) {
	r, err := age.ParseX25519Recipient(public)
	if err != nil {
		return nil, err
	}
	plain, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	w, err := age.Encrypt(&buf, r)
	if err != nil {
		return nil, err
	}
	w.Write(plain)
	w.Close()
	return buf.Bytes(), nil
}
