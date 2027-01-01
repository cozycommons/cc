package tailnet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const Port = 7787

var (
	ErrAbsent     = errors.New("tailnet: tailscale is not installed or not running")
	ErrOtherLogin = errors.New("tailnet: caller belongs to another login")
	ErrTagged     = errors.New("tailnet: caller node is tagged")
	ErrShared     = errors.New("tailnet: caller node is shared in")
	ErrSelfTagged = errors.New("tailnet: this node is tagged and has no owner login")
	ErrBadRequest = errors.New("tailnet: malformed approval request")
)

type User struct {
	ID        int64  `json:"ID"`
	LoginName string `json:"LoginName"`
}

type Peer struct {
	UserID       int64    `json:"UserID"`
	TailscaleIPs []string `json:"TailscaleIPs"`
	Online       bool     `json:"Online"`
	Tags         []string `json:"Tags"`
	ShareeNode   bool     `json:"ShareeNode"`
}

type Status struct {
	BackendState string          `json:"BackendState"`
	Self         *Peer           `json:"Self"`
	Peer         map[string]Peer `json:"Peer"`
	User         map[string]User `json:"User"`
}

type WhoIs struct {
	Node struct {
		User   int64    `json:"User"`
		Tags   []string `json:"Tags"`
		Sharer int64    `json:"Sharer"`
	} `json:"Node"`
	UserProfile User `json:"UserProfile"`
}

type Tailscale interface {
	Status(ctx context.Context) (Status, error)
	WhoIs(ctx context.Context, addr string) (WhoIs, error)
}

type CLI struct {
	Path string
}

func Find() (CLI, error) {
	if p := os.Getenv("FRIDGE_TAILSCALE"); p != "" {
		return CLI{Path: p}, nil
	}
	if p, err := exec.LookPath("tailscale"); err == nil {
		return CLI{Path: p}, nil
	}
	var candidates []string
	switch runtime.GOOS {
	case "darwin":
		candidates = []string{"/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"}
	case "windows":
		candidates = []string{filepath.Join(os.Getenv("ProgramFiles"), "Tailscale", "tailscale.exe")}
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return CLI{Path: c}, nil
		}
	}
	return CLI{}, ErrAbsent
}

func (c CLI) json(ctx context.Context, out any, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var stdout bytes.Buffer
	cmd := exec.CommandContext(ctx, c.Path, args...)
	cmd.Stdout = &stdout
	if err := cmd.Run(); err != nil {
		return ErrAbsent
	}
	if err := json.Unmarshal(stdout.Bytes(), out); err != nil {
		return ErrAbsent
	}
	return nil
}

func (c CLI) Status(ctx context.Context) (Status, error) {
	var s Status
	err := c.json(ctx, &s, "status", "--json")
	return s, err
}

func (c CLI) WhoIs(ctx context.Context, addr string) (WhoIs, error) {
	var w WhoIs
	err := c.json(ctx, &w, "whois", "--json", addr)
	return w, err
}

func (s Status) SelfLogin() (string, error) {
	if s.Self == nil || s.BackendState != "" && s.BackendState != "Running" {
		return "", ErrAbsent
	}
	if len(s.Self.Tags) > 0 {
		return "", ErrSelfTagged
	}
	u, ok := s.User[strconv.FormatInt(s.Self.UserID, 10)]
	if !ok || u.LoginName == "" {
		return "", ErrAbsent
	}
	return u.LoginName, nil
}

func addrs(raw []string) []netip.Addr {
	var out []netip.Addr
	for _, r := range raw {
		if a, err := netip.ParseAddr(r); err == nil {
			out = append(out, a)
		}
	}
	return out
}

func (s Status) SelfAddrs() []netip.Addr {
	if s.Self == nil {
		return nil
	}
	return addrs(s.Self.TailscaleIPs)
}

func (s Status) OwnPeers() []netip.Addr {
	login, err := s.SelfLogin()
	if err != nil {
		return nil
	}
	var out []netip.Addr
	for _, p := range s.Peer {
		if !p.Online || len(p.Tags) > 0 || p.ShareeNode {
			continue
		}
		if u, ok := s.User[strconv.FormatInt(p.UserID, 10)]; !ok || u.LoginName != login {
			continue
		}
		for _, a := range addrs(p.TailscaleIPs) {
			if a.Is4() {
				out = append(out, a)
				break
			}
		}
	}
	return out
}

func Decide(selfLogin string, caller WhoIs) error {
	switch {
	case selfLogin == "":
		return ErrAbsent
	case len(caller.Node.Tags) > 0:
		return ErrTagged
	case caller.Node.Sharer != 0:
		return ErrShared
	case caller.UserProfile.LoginName == "" || caller.UserProfile.LoginName != selfLogin:
		return ErrOtherLogin
	}
	return nil
}

type ApproveRequest struct {
	EnrollmentID string `json:"enrollment_id"`
	AgePublicKey string `json:"age_public_key"`
}

type Approver func(ctx context.Context, enrollmentID, publicKey string) error

type Handler struct {
	Tailscale Tailscale
	Approve   Approver
	Code      func(error) string
	Log       func(event map[string]any)
	mu        sync.Mutex
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func refuse(w http.ResponseWriter, status int, code string) {
	reply(w, status, map[string]map[string]string{"error": {"code": code}})
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/v1/approve" {
		refuse(w, http.StatusNotFound, "not_found")
		return
	}
	if r.Method != http.MethodPost {
		refuse(w, http.StatusMethodNotAllowed, "invalid_request")
		return
	}
	if fromBrowser(r) {
		refuse(w, http.StatusForbidden, "forbidden")
		return
	}
	var in ApproveRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 4096))
	dec.DisallowUnknownFields()
	if dec.Decode(&in) != nil || in.EnrollmentID == "" || !strings.HasPrefix(in.AgePublicKey, "age1") {
		refuse(w, http.StatusUnprocessableEntity, "invalid_request")
		return
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		refuse(w, http.StatusForbidden, "forbidden")
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	err = h.decide(r.Context(), host)
	if err == nil {
		err = h.Approve(r.Context(), in.EnrollmentID, in.AgePublicKey)
	}
	if h.Log != nil {
		h.Log(map[string]any{"event": "tailnet_approve", "ok": err == nil, "code": h.code(err)})
	}
	if err != nil {
		refuse(w, http.StatusForbidden, h.code(err))
		return
	}
	reply(w, http.StatusOK, map[string]string{"state": "approved"})
}

func fromBrowser(r *http.Request) bool {
	if r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" || r.Header.Get("Sec-Fetch-Mode") != "" {
		return true
	}
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return err != nil || mediaType != "application/json"
}

func (h *Handler) decide(ctx context.Context, host string) error {
	st, err := h.Tailscale.Status(ctx)
	if err != nil {
		return err
	}
	login, err := st.SelfLogin()
	if err != nil {
		return err
	}
	who, err := h.Tailscale.WhoIs(ctx, host)
	if err != nil {
		return err
	}
	return Decide(login, who)
}

func (h *Handler) code(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrOtherLogin), errors.Is(err, ErrTagged), errors.Is(err, ErrShared), errors.Is(err, ErrSelfTagged):
		return "forbidden"
	case errors.Is(err, ErrAbsent):
		return "tailnet_unavailable"
	case h.Code != nil:
		return h.Code(err)
	}
	return "failed"
}

func Listen(ctx context.Context, ts Tailscale, h *Handler) ([]net.Addr, error) {
	st, err := ts.Status(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := st.SelfLogin(); err != nil {
		return nil, err
	}
	var bound []net.Addr
	for _, a := range st.SelfAddrs() {
		ln, err := net.Listen("tcp", netip.AddrPortFrom(a, Port).String())
		if err != nil {
			continue
		}
		srv := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 30 * time.Second, MaxHeaderBytes: 8 << 10}
		go srv.Serve(ln)
		go func() {
			<-ctx.Done()
			srv.Close()
		}()
		bound = append(bound, ln.Addr())
	}
	if len(bound) == 0 {
		return nil, ErrAbsent
	}
	return bound, nil
}

type Offer struct {
	Tailscale Tailscale
	HTTP      *http.Client
	Port      int
	Budget    time.Duration
}

func (o Offer) Approve(ctx context.Context, enrollmentID, publicKey string) bool {
	if o.Budget == 0 {
		o.Budget = 10 * time.Second
	}
	if o.Port == 0 {
		o.Port = Port
	}
	hc := o.HTTP
	if hc == nil {
		hc = &http.Client{}
	}
	ctx, cancel := context.WithTimeout(ctx, o.Budget)
	defer cancel()
	st, err := o.Tailscale.Status(ctx)
	if err != nil {
		return false
	}
	peers := st.OwnPeers()
	if len(peers) == 0 {
		return false
	}
	body, err := json.Marshal(ApproveRequest{EnrollmentID: enrollmentID, AgePublicKey: publicKey})
	if err != nil {
		return false
	}
	approved := make(chan bool, len(peers))
	for _, p := range peers {
		go func(p netip.Addr) {
			approved <- ask(ctx, hc, "http://"+netip.AddrPortFrom(p, uint16(o.Port)).String()+"/v1/approve", body)
		}(p)
	}
	for range peers {
		select {
		case ok := <-approved:
			if ok {
				return true
			}
		case <-ctx.Done():
			return false
		}
	}
	return false
}

func ask(ctx context.Context, hc *http.Client, url string, body []byte) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := hc.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	var out struct {
		State string `json:"state"`
	}
	return resp.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&out) == nil && out.State == "approved"
}
