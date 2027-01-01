package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/drive"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

func enrolledWithOldLogin(t *testing.T, cp *fakeCP, name string, owner []byte) config.Paths {
	t.Helper()
	p := home(t)
	machine, _, err := machineKey(p)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Secrets().Create(config.OwnerIdentity, owner); err != nil {
		t.Fatal(err)
	}
	old := sampleCreds()
	token := *old.Token
	token.RefreshToken = "old-refresh"
	old.Token = &token
	if err := drive.SaveCredentials(p, old); err != nil {
		t.Fatal(err)
	}
	n := cp.addNode(name, machine.PublicKey(), true)
	if err := SaveState(p, State{Server: cp.srv.URL, NodeID: n.id, NodeToken: n.token, Name: name}); err != nil {
		t.Fatal(err)
	}
	return p
}

func ownerIdentity(t *testing.T, p config.Paths) []byte {
	t.Helper()
	data, err := p.Secrets().Get(config.OwnerIdentity)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func refreshToken(t *testing.T, p config.Paths) string {
	t.Helper()
	c, err := drive.LoadCredentials(p)
	if err != nil {
		t.Fatal(err)
	}
	return c.Token.RefreshToken
}

func TestSharedLoginReplacesTheOldOneOnARunningMachine(t *testing.T) {
	cp := newFakeCP(t)
	a := home(t)
	if _, err := Enroll(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	b := enrolledWithOldLogin(t, cp, "desktop", ownerIdentity(t, a))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Serve(ctx, testEnv(b, cp), ServeOptions{Members: fakeMembers{}, Idle: time.Millisecond, Beat: 5 * time.Millisecond})
	}()
	res, err := ShareDrive(ctx, testEnv(a, cp))
	if err != nil || len(res.SharedWith) != 1 || res.SharedWith[0] != "desktop" || len(res.NotShared) != 0 {
		t.Fatalf("%+v %v", res, err)
	}
	if err := <-done; !errors.Is(err, ErrDriveChanged) {
		t.Fatalf("serve = %v", err)
	}
	if got := refreshToken(t, b); got != "refresh-SENTINEL" {
		t.Fatalf("refresh token %q", got)
	}
}

func TestSharedLoginFromAnotherOwnerIsDropped(t *testing.T) {
	cp := newFakeCP(t)
	a, other := home(t), home(t)
	if _, err := Enroll(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	if _, err := keys.InitOwner(other); err != nil {
		t.Fatal(err)
	}
	b := enrolledWithOldLogin(t, cp, "desktop", ownerIdentity(t, other))
	if _, err := ShareDrive(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	state, _ := LoadState(b)
	e := testEnv(b, cp)
	received, err := receiveDrive(context.Background(), b, e.Client(state.Server, state.NodeToken))
	if received || !errors.Is(err, ErrIdentityConflict) || refreshToken(t, b) != "old-refresh" || len(cp.acks) != 1 {
		t.Fatalf("received %v err %v acks %v", received, err, cp.acks)
	}
}

func TestServeInstallsAWaitingLoginBeforeClaiming(t *testing.T) {
	cp := newFakeCP(t)
	a := home(t)
	if _, err := Enroll(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	b := enrolledWithOldLogin(t, cp, "desktop", ownerIdentity(t, a))
	if _, err := ShareDrive(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	cp.tasks = []map[string]any{{"task_id": "task-1", "kind": "thaw"}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := Serve(ctx, testEnv(b, cp), ServeOptions{Members: rejectedMembers{}, Idle: time.Millisecond, Beat: time.Hour})
	if !errors.Is(err, ErrDriveChanged) || cp.tasks[0]["claimed"] != nil || refreshToken(t, b) != "refresh-SENTINEL" {
		t.Fatalf("serve = %v task %v", err, cp.tasks[0])
	}
}

type rejectedMembers struct{}

func (rejectedMembers) StreamMember(context.Context, string, string, io.Writer) error {
	return drive.ErrUnauthorized
}

func TestServeStopsClaimingWhileDriveRejectsItsLogin(t *testing.T) {
	cp := newFakeCP(t)
	b := home(t)
	if _, err := keys.InitOwner(b); err != nil {
		t.Fatal(err)
	}
	p := enrolledWithOldLogin(t, cp, "desktop", ownerIdentity(t, b))
	params, _ := json.Marshal(ThawParams{ItemID: testItem, Path: "a.mp4", Size: 4})
	task := func(id string) map[string]any {
		return map[string]any{"task_id": id, "kind": "thaw", "sha256": strings.Repeat("a", 64), "params": json.RawMessage(params)}
	}
	cp.tasks = []map[string]any{task("task-1")}
	e := testEnv(p, cp)
	e.OpenFreezer = func(context.Context) (Freezer, error) { return stubFreezer{ping: drive.ErrUnauthorized}, nil }
	var log bytes.Buffer
	e.Log = &log
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Serve(ctx, e, ServeOptions{Members: rejectedMembers{}, Thaws: 1, Idle: time.Millisecond, Beat: 5 * time.Millisecond})
	}()
	stoppedOffering := func() bool {
		cp.mu.Lock()
		defer cp.mu.Unlock()
		for _, n := range cp.nodes {
			if n.hasDrive {
				return false
			}
		}
		return len(cp.completed) == 1
	}
	for !stoppedOffering() {
		if ctx.Err() != nil {
			t.Fatal("node kept offering a rejected Drive login")
		}
		time.Sleep(time.Millisecond)
	}
	cp.mu.Lock()
	cp.tasks = append(cp.tasks, task("task-2"))
	cp.mu.Unlock()
	time.Sleep(30 * time.Millisecond)
	cancel()
	<-done
	if cp.tasks[1]["claimed"] != nil {
		t.Fatalf("claimed a thaw with a rejected login: %s", log.String())
	}
}

type failedClaims struct{ asked chan<- string }

func (f failedClaims) RoundTrip(r *http.Request) (*http.Response, error) {
	if !strings.HasSuffix(r.URL.Path, "/tasks/claim") {
		return http.DefaultTransport.RoundTrip(r)
	}
	select {
	case f.asked <- r.URL.RawQuery:
	default:
	}
	return nil, errors.New("no network")
}

func TestServeHoldsAClaimLongerThanItWaitsAfterAFailure(t *testing.T) {
	cp := newFakeCP(t)
	a := home(t)
	if _, err := Enroll(context.Background(), testEnv(a, cp)); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	claims := make(chan string, 8)
	e := testEnv(a, cp)
	e.Client = func(server, token string) *Client {
		return &Client{Server: server, Token: token, HTTP: &http.Client{Transport: failedClaims{claims}}}
	}
	done := make(chan error, 1)
	go func() {
		done <- Serve(ctx, e, ServeOptions{Members: fakeMembers{}, Idle: time.Millisecond, Beat: time.Hour})
	}()
	for range 2 {
		select {
		case got := <-claims:
			if got != "wait_seconds=20" {
				t.Errorf("claim asked %q", got)
			}
		case <-ctx.Done():
			t.Fatal("a failed claim was not retried after Idle")
		}
	}
	cancel()
	<-done
	o := ServeOptions{}
	o.defaults()
	if o.Hold != 20*time.Second || o.Idle != 5*time.Second || o.Hold >= (&Client{}).httpClient().Timeout {
		t.Fatalf("hold %v idle %v", o.Hold, o.Idle)
	}
}
