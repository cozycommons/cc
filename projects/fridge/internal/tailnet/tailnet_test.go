package tailnet_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	"github.com/cozycommons/cc/projects/fridge/internal/node"
	"github.com/cozycommons/cc/projects/fridge/internal/tailnet"
)

type fakeTS struct {
	status tailnet.Status
	whois  map[string]tailnet.WhoIs
	err    error
}

func (f fakeTS) Status(context.Context) (tailnet.Status, error) { return f.status, f.err }

func (f fakeTS) WhoIs(_ context.Context, addr string) (tailnet.WhoIs, error) {
	w, ok := f.whois[addr]
	if !ok {
		return w, tailnet.ErrAbsent
	}
	return w, nil
}

func who(login string, tags []string, sharer int64) tailnet.WhoIs {
	var w tailnet.WhoIs
	w.UserProfile.LoginName = login
	w.Node.Tags = tags
	w.Node.Sharer = sharer
	return w
}

func selfStatus(peers map[string]tailnet.Peer) tailnet.Status {
	return tailnet.Status{
		BackendState: "Running",
		Self:         &tailnet.Peer{UserID: 1, TailscaleIPs: []string{"127.0.0.1", "fd7a::1"}, Online: true},
		Peer:         peers,
		User:         map[string]tailnet.User{"1": {ID: 1, LoginName: "me@example.com"}, "2": {ID: 2, LoginName: "other@example.com"}},
	}
}

func TestDecideTable(t *testing.T) {
	cases := []struct {
		name   string
		caller tailnet.WhoIs
		want   error
	}{
		{"same login", who("me@example.com", nil, 0), nil},
		{"other login", who("other@example.com", nil, 0), tailnet.ErrOtherLogin},
		{"tagged", who("me@example.com", []string{"tag:server"}, 0), tailnet.ErrTagged},
		{"shared in", who("me@example.com", nil, 7), tailnet.ErrShared},
		{"no login", who("", nil, 0), tailnet.ErrOtherLogin},
	}
	for _, c := range cases {
		if got := tailnet.Decide("me@example.com", c.caller); !errors.Is(got, c.want) && !(got == nil && c.want == nil) {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
	if tailnet.Decide("", who("", nil, 0)) == nil {
		t.Fatal("empty self login approved")
	}
	tagged := selfStatus(nil)
	tagged.Self.Tags = []string{"tag:ci"}
	if _, err := tagged.SelfLogin(); !errors.Is(err, tailnet.ErrSelfTagged) {
		t.Fatalf("tagged self: %v", err)
	}
}

type controlPlane struct {
	key      string
	approved []string
	bodies   []map[string]string
}

func (cp *controlPlane) serve(w http.ResponseWriter, r *http.Request) {
	var in map[string]string
	json.NewDecoder(r.Body).Decode(&in)
	cp.bodies = append(cp.bodies, in)
	if r.Header.Get("Authorization") != "Bearer fnode_serving_node_token_0000" {
		w.WriteHeader(401)
		return
	}
	id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/fridge/node/enrollments/"), "/approve")
	if in["witness"] != "tailnet_owner" || in["age_public_key"] != cp.key {
		w.WriteHeader(403)
		fmt.Fprint(w, `{"error":{"code":"forbidden"}}`)
		return
	}
	cp.approved = append(cp.approved, id)
	json.NewEncoder(w).Encode(map[string]string{"state": "approved"})
}

func newKey(t *testing.T) string {
	id, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	return id.Recipient().String()
}

func TestApproveHandlerDecisionTable(t *testing.T) {
	key := newKey(t)
	cp := &controlPlane{key: key}
	cpSrv := httptest.NewServer(http.HandlerFunc(cp.serve))
	defer cpSrv.Close()
	client := &node.Client{Server: cpSrv.URL, Token: "fnode_serving_node_token_0000"}
	cases := []struct {
		name   string
		caller tailnet.WhoIs
		key    string
		status int
		code   string
	}{
		{"same login", who("me@example.com", nil, 0), key, 200, ""},
		{"other login", who("other@example.com", nil, 0), key, 403, "forbidden"},
		{"tagged", who("me@example.com", []string{"tag:server"}, 0), key, 403, "forbidden"},
		{"shared in", who("me@example.com", nil, 3), key, 403, "forbidden"},
		{"key mismatch", who("me@example.com", nil, 0), newKey(t), 403, "forbidden"},
	}
	for _, c := range cases {
		cp.approved = nil
		h := &tailnet.Handler{
			Tailscale: fakeTS{status: selfStatus(nil), whois: map[string]tailnet.WhoIs{"100.64.0.9": c.caller}},
			Approve: func(ctx context.Context, id, key string) error {
				_, err := client.ApproveEnrollment(ctx, id, key)
				return err
			},
			Code: func(err error) string {
				if errors.Is(err, node.ErrForbidden) {
					return "forbidden"
				}
				return "failed"
			},
		}
		body, _ := json.Marshal(tailnet.ApproveRequest{EnrollmentID: "enr-1", AgePublicKey: c.key})
		req := httptest.NewRequest(http.MethodPost, "/v1/approve", bytes.NewReader(body))
		req.RemoteAddr = "100.64.0.9:51000"
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var out struct {
			State string `json:"state"`
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		json.Unmarshal(rec.Body.Bytes(), &out)
		if rec.Code != c.status || out.Error.Code != c.code {
			t.Errorf("%s: status %d body %s", c.name, rec.Code, rec.Body)
		}
		if (c.status == 200) != (len(cp.approved) == 1) || c.status == 200 && out.State != "approved" {
			t.Errorf("%s: approved %v", c.name, cp.approved)
		}
	}
	if len(cp.bodies) != 2 {
		t.Fatalf("control plane saw %d calls; only same login and key mismatch should reach it", len(cp.bodies))
	}
}

func TestHandlerRejectsMalformedRequests(t *testing.T) {
	h := &tailnet.Handler{Tailscale: fakeTS{}, Approve: func(context.Context, string, string) error { t.Fatal("approved"); return nil }}
	for _, c := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/v1/approve", "", 405},
		{"POST", "/v1/other", "{}", 404},
		{"POST", "/v1/approve", `{"enrollment_id":"x","age_public_key":"ssh-rsa"}`, 422},
		{"POST", "/v1/approve", `{"enrollment_id":"x","age_public_key":"age1x","extra":1}`, 422},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(c.method, c.path, strings.NewReader(c.body))
		req.RemoteAddr = "100.64.0.9:1"
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec, req)
		if rec.Code != c.status {
			t.Errorf("%+v: got %d", c, rec.Code)
		}
	}
}

func TestHandlerRefusesBrowserRequestsFromTheOwnersDevice(t *testing.T) {
	h := &tailnet.Handler{
		Tailscale: fakeTS{status: selfStatus(nil), whois: map[string]tailnet.WhoIs{"100.64.0.9": who("me@example.com", nil, 0)}},
		Approve:   func(context.Context, string, string) error { t.Fatal("approved a browser request"); return nil },
	}
	body := `{"enrollment_id":"enr-1","age_public_key":"age1attacker"}`
	for _, headers := range []map[string]string{
		{"Content-Type": "text/plain;charset=UTF-8", "Origin": "http://evil.example"},
		{"Content-Type": "text/plain"},
		{},
		{"Content-Type": "application/json", "Origin": "null"},
		{"Content-Type": "application/json", "Sec-Fetch-Site": "cross-site"},
		{"Content-Type": "application/json", "Sec-Fetch-Mode": "no-cors"},
	} {
		req := httptest.NewRequest(http.MethodPost, "/v1/approve", strings.NewReader(body))
		req.RemoteAddr = "100.64.0.9:51000"
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%v: got %d %s", headers, rec.Code, rec.Body)
		}
	}
}

func TestOfferAsksOwnOnlinePeersAndStopsAtApproved(t *testing.T) {
	var asked []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in tailnet.ApproveRequest
		json.NewDecoder(r.Body).Decode(&in)
		asked = append(asked, r.URL.Path+" "+in.EnrollmentID)
		json.NewEncoder(w).Encode(map[string]string{"state": "approved"})
	}))
	defer srv.Close()
	port := srv.Listener.Addr().(*net.TCPAddr).Port
	peers := map[string]tailnet.Peer{
		"own":     {UserID: 1, TailscaleIPs: []string{"127.0.0.1"}, Online: true},
		"offline": {UserID: 1, TailscaleIPs: []string{"127.0.0.2"}, Online: false},
		"other":   {UserID: 2, TailscaleIPs: []string{"127.0.0.3"}, Online: true},
		"tagged":  {UserID: 1, TailscaleIPs: []string{"127.0.0.4"}, Online: true, Tags: []string{"tag:x"}},
	}
	o := tailnet.Offer{Tailscale: fakeTS{status: selfStatus(peers)}, Port: port, Budget: 2 * time.Second}
	if !o.Approve(context.Background(), "enr-9", newKey(t)) {
		t.Fatal("not approved")
	}
	if strings.Join(asked, ",") != "/v1/approve enr-9" {
		t.Fatalf("asked %v", asked)
	}
	absent := tailnet.Offer{Tailscale: fakeTS{err: tailnet.ErrAbsent}}
	if absent.Approve(context.Background(), "enr-9", "age1x") {
		t.Fatal("approved without tailscale")
	}
	start := time.Now()
	silent := tailnet.Offer{Tailscale: fakeTS{status: selfStatus(map[string]tailnet.Peer{"own": {UserID: 1, TailscaleIPs: []string{"127.0.0.1"}, Online: true}})}, Port: 1, Budget: 300 * time.Millisecond}
	if silent.Approve(context.Background(), "enr-9", "age1x") || time.Since(start) > 2*time.Second {
		t.Fatal("unreachable peer approved or exceeded the budget")
	}
}
