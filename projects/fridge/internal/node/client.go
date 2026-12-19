package node

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	ErrUnauthorized = errors.New("node: control plane rejected the node token")
	ErrNotFound     = errors.New("node: control plane has no such resource")
	ErrConflict     = errors.New("node: lease lost or state changed")
	ErrRateLimited  = errors.New("node: control plane rate limit")
	ErrUnavailable  = errors.New("node: control plane unreachable")
	ErrResponse     = errors.New("node: control plane sent an invalid response")
)

var (
	safeID    = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
	safeToken = regexp.MustCompile(`^fnode_[A-Za-z0-9._~-]{16,256}$`)
	safePoll  = regexp.MustCompile(`^[A-Za-z0-9._~-]{8,512}$`)
)

type Client struct {
	Server string
	Token  string
	HTTP   *http.Client
}

type Enrollment struct {
	ID          string `json:"enrollment_id"`
	PollToken   string `json:"poll_token"`
	ApproveURL  string `json:"approve_url"`
	Fingerprint string `json:"fingerprint"`
}

type PollResult struct {
	State     string `json:"state"`
	NodeID    string `json:"node_id"`
	NodeToken string `json:"node_token"`
}

type Peer struct {
	NodeID       string `json:"node_id"`
	Name         string `json:"name"`
	AgePublicKey string `json:"age_public_key"`
	HasDrive     bool   `json:"has_drive"`
}

type Me struct {
	NodeID          string `json:"node_id"`
	OwnerDriveReady bool   `json:"owner_drive_ready"`
	Peers           []Peer `json:"peers"`
}

type Handoff struct {
	ID            string `json:"handoff_id"`
	FromNodeID    string `json:"from_node_id"`
	SealedPayload string `json:"sealed_payload"`
}

type Task struct {
	ID     string          `json:"task_id"`
	Kind   string          `json:"kind"`
	SHA256 string          `json:"sha256"`
	Params json.RawMessage `json:"params"`
}

func (c *Client) httpClient() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func (c *Client) call(ctx context.Context, method, path string, in, out any) (int, error) {
	var body io.Reader
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return 0, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.Server, "/")+path, body)
	if err != nil {
		return 0, ErrUnavailable
	}
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		return 0, ErrUnavailable
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNoContent:
		return resp.StatusCode, nil
	case resp.StatusCode/100 == 2:
	case resp.StatusCode == http.StatusUnauthorized, resp.StatusCode == http.StatusForbidden:
		return resp.StatusCode, ErrUnauthorized
	case resp.StatusCode == http.StatusNotFound:
		return resp.StatusCode, ErrNotFound
	case resp.StatusCode == http.StatusConflict:
		return resp.StatusCode, ErrConflict
	case resp.StatusCode == http.StatusTooManyRequests:
		return resp.StatusCode, ErrRateLimited
	case resp.StatusCode >= 500:
		return resp.StatusCode, ErrUnavailable
	default:
		return resp.StatusCode, ErrResponse
	}
	if out == nil {
		return resp.StatusCode, nil
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(out); err != nil {
		return resp.StatusCode, ErrResponse
	}
	return resp.StatusCode, nil
}

func (c *Client) sameOrigin(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	s, err := url.Parse(c.Server)
	if err != nil {
		return false
	}
	if u.Scheme != s.Scheme || u.User != nil {
		return false
	}
	return u.Host == s.Host || "api."+u.Host == s.Host
}

func (c *Client) Enroll(ctx context.Context, name, publicKey, platform string) (Enrollment, error) {
	var e Enrollment
	in := map[string]string{"name": name, "age_public_key": publicKey, "platform": platform}
	if _, err := c.call(ctx, http.MethodPost, "/fridge/enroll", in, &e); err != nil {
		return Enrollment{}, err
	}
	if !safeID.MatchString(e.ID) || !safePoll.MatchString(e.PollToken) || !c.sameOrigin(e.ApproveURL) {
		return Enrollment{}, ErrResponse
	}
	if e.Fingerprint != "" && !safeID.MatchString(e.Fingerprint) {
		e.Fingerprint = ""
	}
	return e, nil
}

func (c *Client) Poll(ctx context.Context, id, pollToken string) (PollResult, error) {
	var r PollResult
	if _, err := c.call(ctx, http.MethodPost, "/fridge/enroll/"+url.PathEscape(id)+"/poll", map[string]string{"poll_token": pollToken}, &r); err != nil {
		return PollResult{}, err
	}
	switch r.State {
	case "pending", "denied", "expired":
		return PollResult{State: r.State}, nil
	case "approved":
		if !safeID.MatchString(r.NodeID) || !safeToken.MatchString(r.NodeToken) {
			return PollResult{}, ErrResponse
		}
		return r, nil
	}
	return PollResult{}, ErrResponse
}

func (c *Client) Me(ctx context.Context) (Me, error) {
	var m Me
	if _, err := c.call(ctx, http.MethodGet, "/fridge/node/me", nil, &m); err != nil {
		return Me{}, err
	}
	if !safeID.MatchString(m.NodeID) {
		return Me{}, ErrResponse
	}
	return m, nil
}

func (c *Client) Heartbeat(ctx context.Context, hasDrive bool, version string) (time.Time, error) {
	var r struct {
		ServerTime time.Time `json:"server_time"`
	}
	if _, err := c.call(ctx, http.MethodPost, "/fridge/node/heartbeat", map[string]any{"has_drive": hasDrive, "version": version}, &r); err != nil {
		return time.Time{}, err
	}
	if r.ServerTime.IsZero() {
		return time.Time{}, ErrResponse
	}
	return r.ServerTime, nil
}

func (c *Client) PostHandoff(ctx context.Context, to string, sealed []byte) (string, error) {
	var r struct {
		ID string `json:"handoff_id"`
	}
	in := map[string]string{"to_node_id": to, "sealed_payload": base64.StdEncoding.EncodeToString(sealed)}
	if _, err := c.call(ctx, http.MethodPost, "/fridge/node/handoffs", in, &r); err != nil {
		return "", err
	}
	if !safeID.MatchString(r.ID) {
		return "", ErrResponse
	}
	return r.ID, nil
}

func (c *Client) Handoffs(ctx context.Context) ([]Handoff, error) {
	var raw json.RawMessage
	if _, err := c.call(ctx, http.MethodGet, "/fridge/node/handoffs", nil, &raw); err != nil {
		return nil, err
	}
	var list []Handoff
	if json.Unmarshal(raw, &list) != nil {
		var wrapped struct {
			Handoffs []Handoff `json:"handoffs"`
		}
		if json.Unmarshal(raw, &wrapped) != nil {
			return nil, ErrResponse
		}
		list = wrapped.Handoffs
	}
	var out []Handoff
	for _, h := range list {
		if safeID.MatchString(h.ID) {
			out = append(out, h)
		}
	}
	return out, nil
}

func (c *Client) Ack(ctx context.Context, id string) error {
	_, err := c.call(ctx, http.MethodPost, "/fridge/node/handoffs/"+url.PathEscape(id)+"/ack", map[string]string{}, nil)
	return err
}

func (c *Client) Claim(ctx context.Context, hold time.Duration, kinds ...string) (*Task, error) {
	var t Task
	status, err := c.call(ctx, http.MethodPost, "/fridge/node/tasks/claim?wait_seconds="+strconv.Itoa(int(hold/time.Second)), map[string]any{"kinds": kinds}, &t)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNoContent {
		return nil, nil
	}
	if !safeID.MatchString(t.ID) {
		return nil, ErrResponse
	}
	return &t, nil
}

func (c *Client) Complete(ctx context.Context, id string, result any) error {
	_, err := c.call(ctx, http.MethodPost, "/fridge/node/tasks/"+url.PathEscape(id)+"/complete", map[string]any{"result": result}, nil)
	return err
}

func (c *Client) TaskHeartbeat(ctx context.Context, id string, lease time.Duration) error {
	body := map[string]int{"lease_seconds": int(lease / time.Second)}
	_, err := c.call(ctx, http.MethodPost, "/fridge/node/tasks/"+url.PathEscape(id)+"/heartbeat", body, nil)
	return err
}

func (c *Client) Fail(ctx context.Context, id, code string) error {
	_, err := c.call(ctx, http.MethodPost, "/fridge/node/tasks/"+url.PathEscape(id)+"/fail", map[string]string{"code": code}, nil)
	return err
}
