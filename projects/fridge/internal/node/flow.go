package node

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"runtime"
	"strings"
	"time"

	"filippo.io/age"
	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/drive"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
	"golang.org/x/oauth2"
)

const DefaultServer = "https://api.cozycommons.dev"

var (
	ErrNotEnrolled      = errors.New("node: this machine is not enrolled")
	ErrDenied           = errors.New("node: enrollment was denied")
	ErrExpired          = errors.New("node: enrollment expired before approval")
	ErrApprovalTimeout  = errors.New("node: approval did not arrive in time")
	ErrHandoffTimeout   = errors.New("node: no handoff arrived in time")
	ErrIdentityConflict = errors.New("node: handoff identity differs from the local identity")
	ErrBadLabel         = errors.New("node: name must match [a-z0-9-]{1,48}")
	ErrBadServer        = errors.New("node: server must be an https URL")
	ErrHandoffTarget    = errors.New("node: handoff target is not a known peer")
)

var label = regexp.MustCompile(`^[a-z0-9-]{1,48}$`)

type State struct {
	Server    string `json:"server"`
	NodeID    string `json:"node_id"`
	NodeToken string `json:"node_token"`
	Name      string `json:"name"`
}

type Freezer interface {
	Ping(ctx context.Context) error
	List(ctx context.Context, prefix string) ([]remote.Info, error)
}

type Env struct {
	Paths          config.Paths
	Server         string
	Name           string
	Version        string
	Client         func(server, token string) *Client
	Browse         func(string) error
	DriveLogin     func(ctx context.Context) error
	OpenFreezer    func(ctx context.Context) (Freezer, error)
	TailnetApprove func(ctx context.Context, enrollmentID, publicKey string) bool
	Log            io.Writer
	PollEvery      time.Duration
	PollTimeout    time.Duration
	HandoffTimeout time.Duration
	Now            func() time.Time
}

func (e *Env) defaults() {
	if e.PollEvery == 0 {
		e.PollEvery = 2 * time.Second
	}
	if e.PollTimeout == 0 {
		e.PollTimeout = 65 * time.Minute
	}
	if e.HandoffTimeout == 0 {
		e.HandoffTimeout = 10 * time.Minute
	}
	if e.Now == nil {
		e.Now = time.Now
	}
	if e.Log == nil {
		e.Log = io.Discard
	}
	if e.Client == nil {
		e.Client = func(server, token string) *Client { return &Client{Server: server, Token: token} }
	}
}

func DefaultName() string {
	host, _ := os.Hostname()
	var b strings.Builder
	for _, r := range strings.ToLower(host) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	name := strings.Trim(b.String(), "-")
	if len(name) > 48 {
		name = strings.Trim(name[:48], "-")
	}
	if name == "" {
		return "machine"
	}
	return name
}

func LoadState(p config.Paths) (State, error) {
	var s State
	err := config.ReadJSON(p.Node, &s)
	if errors.Is(err, config.ErrMissing) {
		return s, ErrNotEnrolled
	}
	if err != nil {
		return s, err
	}
	token, err := p.Secrets().Get(config.NodeToken)
	if errors.Is(err, keystore.ErrNotFound) {
		return s, ErrNotEnrolled
	}
	if err != nil {
		return s, err
	}
	s.NodeToken = string(token)
	if s.Server == "" || !safeToken.MatchString(s.NodeToken) {
		return s, ErrNotEnrolled
	}
	return s, nil
}

func SaveState(p config.Paths, s State) error {
	if err := config.UpdateFields(p.Node, map[string]string{"server": s.Server, "node_id": s.NodeID, "name": s.Name}); err != nil {
		return err
	}
	return p.Secrets().Set(config.NodeToken, []byte(s.NodeToken))
}

func machineKey(p config.Paths) (*keys.Keyring, string, error) {
	k, err := keys.LoadMachine(p)
	if err != nil {
		return nil, "", err
	}
	if k != nil {
		return k, "present", nil
	}
	if _, err := keys.InitMachine(p); err != nil {
		return nil, "", err
	}
	k, err = keys.LoadMachine(p)
	return k, "created", err
}

func readIdentity(p config.Paths) (*age.X25519Identity, error) {
	data, err := p.Secrets().Get(config.OwnerIdentity)
	if errors.Is(err, keystore.ErrNotFound) {
		return nil, keys.ErrNoIdentity
	}
	if err != nil {
		return nil, err
	}
	return parseIdentity(data)
}

func parseIdentity(data []byte) (*age.X25519Identity, error) {
	var found *age.X25519Identity
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if found != nil {
			return nil, keys.ErrBadIdentity
		}
		id, err := age.ParseX25519Identity(line)
		if err != nil {
			return nil, keys.ErrBadIdentity
		}
		found = id
	}
	if found == nil {
		return nil, keys.ErrBadIdentity
	}
	return found, nil
}

func validServer(raw string) bool {
	c := Client{Server: raw}
	if !strings.HasPrefix(raw, "https://") && !strings.HasPrefix(raw, "http://127.0.0.1:") && !strings.HasPrefix(raw, "http://localhost:") {
		return false
	}
	return c.sameOrigin(raw)
}

type EnrollResult struct {
	NodeID     string `json:"node_id"`
	Enrollment string `json:"enrollment"`
	MachineKey string `json:"machine_key"`
	PublicKey  string `json:"machine_public_key"`
	Drive      string `json:"drive"`
	Identity   string `json:"identity"`
}

func Enroll(ctx context.Context, e Env) (EnrollResult, error) {
	e.defaults()
	if e.Name == "" {
		e.Name = DefaultName()
	}
	if !label.MatchString(e.Name) {
		return EnrollResult{}, ErrBadLabel
	}
	machine, keyState, err := machineKey(e.Paths)
	if err != nil {
		return EnrollResult{}, err
	}
	res := EnrollResult{MachineKey: keyState, PublicKey: machine.PublicKey()}
	state, err := LoadState(e.Paths)
	switch {
	case err == nil:
		res.Enrollment = "existing"
	case errors.Is(err, ErrNotEnrolled):
		if e.Server == "" {
			e.Server = DefaultServer
		}
		e.Server = strings.TrimRight(e.Server, "/")
		if !validServer(e.Server) {
			return res, ErrBadServer
		}
		if state, err = approve(ctx, e, machine.PublicKey()); err != nil {
			return res, err
		}
		res.Enrollment = "approved"
	default:
		return res, err
	}
	res.NodeID = state.NodeID
	c := e.Client(state.Server, state.NodeToken)
	me, err := c.Me(ctx)
	if err != nil {
		return res, err
	}
	res.Drive, res.Identity = "present", "present"
	_, driveErr := drive.LoadCredentials(e.Paths)
	_, idErr := readIdentity(e.Paths)
	if driveErr != nil || idErr != nil {
		if me.OwnerDriveReady {
			if err := awaitHandoff(ctx, e, c, machine, &res); err != nil {
				return res, err
			}
		} else {
			if driveErr != nil {
				if err := e.DriveLogin(ctx); err != nil {
					return res, err
				}
				res.Drive = "login"
			}
			if idErr != nil {
				if _, err := keys.InitOwner(e.Paths); err != nil {
					return res, err
				}
				res.Identity = "created"
			}
		}
	}
	if _, err := c.Heartbeat(ctx, true, e.Version); err != nil {
		return res, err
	}
	return res, nil
}

func approve(ctx context.Context, e Env, publicKey string) (State, error) {
	c := e.Client(e.Server, "")
	enr, err := c.Enroll(ctx, e.Name, publicKey, runtime.GOOS)
	if err != nil {
		return State{}, err
	}
	if e.TailnetApprove != nil && e.TailnetApprove(ctx, enr.ID, publicKey) {
		fmt.Fprintf(e.Log, "fridge: approved by an enrolled machine on your tailnet (%s, fingerprint %s)\n", e.Name, enr.Fingerprint)
	} else {
		fmt.Fprintf(e.Log, "fridge: approve this machine (%s, fingerprint %s) at %s\n", e.Name, enr.Fingerprint, enr.ApproveURL)
		if err := e.Browse(enr.ApproveURL); err != nil {
			fmt.Fprintln(e.Log, "fridge: could not open a browser; open the link above")
		}
	}
	deadline := e.Now().Add(e.PollTimeout)
	for {
		r, err := c.Poll(ctx, enr.ID, enr.PollToken)
		if err != nil && !errors.Is(err, ErrUnavailable) && !errors.Is(err, ErrRateLimited) {
			return State{}, err
		}
		switch r.State {
		case "approved":
			s := State{Server: e.Server, NodeID: r.NodeID, NodeToken: r.NodeToken, Name: e.Name}
			return s, SaveState(e.Paths, s)
		case "denied":
			return State{}, ErrDenied
		case "expired":
			return State{}, ErrExpired
		}
		if e.Now().After(deadline) {
			return State{}, ErrApprovalTimeout
		}
		if err := wait(ctx, e.PollEvery); err != nil {
			return State{}, err
		}
	}
}

func wait(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

type Payload struct {
	DriveToken        *oauth2.Token `json:"drive_token"`
	DriveClient       drive.Client  `json:"drive_client"`
	OwnerIdentity     string        `json:"owner_identity"`
	DriveRoot         string        `json:"drive_root,omitempty"`
	DriveRootFolderID string        `json:"drive_root_folder_id,omitempty"`
}

func awaitHandoff(ctx context.Context, e Env, c *Client, machine *keys.Keyring, res *EnrollResult) error {
	fmt.Fprintln(e.Log, "fridge: waiting for another enrolled machine to hand off Drive access")
	deadline := e.Now().Add(e.HandoffTimeout)
	for {
		list, err := c.Handoffs(ctx)
		if err != nil && !errors.Is(err, ErrUnavailable) && !errors.Is(err, ErrRateLimited) {
			return err
		}
		for _, h := range list {
			if err := install(e, machine, h, res); err != nil {
				if errors.Is(err, ErrIdentityConflict) {
					return err
				}
				continue
			}
			return c.Ack(ctx, h.ID)
		}
		if e.Now().After(deadline) {
			return ErrHandoffTimeout
		}
		if err := wait(ctx, e.PollEvery); err != nil {
			return err
		}
	}
}

func openHandoff(machine *keys.Keyring, h Handoff) (drive.Credentials, *age.X25519Identity, error) {
	sealed, err := base64.StdEncoding.DecodeString(h.SealedPayload)
	if err != nil {
		return drive.Credentials{}, nil, ErrResponse
	}
	plain, err := machine.Open(sealed)
	if err != nil {
		return drive.Credentials{}, nil, ErrResponse
	}
	var p Payload
	if err := json.Unmarshal(plain, &p); err != nil {
		return drive.Credentials{}, nil, ErrResponse
	}
	creds := drive.Credentials{Client: p.DriveClient, Token: p.DriveToken, Root: p.DriveRoot, RootFolderID: p.DriveRootFolderID}
	if creds.Root == "" && creds.RootFolderID == "" {
		creds.Root = drive.DefaultRoot
	}
	if creds.Validate() != nil {
		return drive.Credentials{}, nil, ErrResponse
	}
	owner, err := age.ParseX25519Identity(strings.TrimSpace(p.OwnerIdentity))
	if err != nil {
		return drive.Credentials{}, nil, ErrResponse
	}
	return creds, owner, nil
}

func install(e Env, machine *keys.Keyring, h Handoff, res *EnrollResult) error {
	creds, owner, err := openHandoff(machine, h)
	if err != nil {
		return err
	}
	local, err := readIdentity(e.Paths)
	switch {
	case err == nil && local.Recipient().String() != owner.Recipient().String():
		return ErrIdentityConflict
	case err == nil:
	case errors.Is(err, keys.ErrNoIdentity):
		if err := e.Paths.Secrets().Create(config.OwnerIdentity, keys.Format(owner, e.Now())); err != nil {
			return err
		}
		res.Identity = "handoff"
	default:
		return err
	}
	if _, err := drive.LoadCredentials(e.Paths); err != nil {
		if err := drive.SaveCredentials(e.Paths, creds); err != nil {
			return err
		}
		res.Drive = "handoff"
	}
	return nil
}

type ServeResult struct {
	Served   int    `json:"served"`
	ToNodeID string `json:"to_node_id,omitempty"`
}

func ServeHandoffOnce(ctx context.Context, e Env) (ServeResult, error) {
	e.defaults()
	state, err := LoadState(e.Paths)
	if err != nil {
		return ServeResult{}, err
	}
	creds, err := drive.LoadCredentials(e.Paths)
	if err != nil {
		return ServeResult{}, err
	}
	owner, err := readIdentity(e.Paths)
	if err != nil {
		return ServeResult{}, err
	}
	c := e.Client(state.Server, state.NodeToken)
	task, err := c.Claim(ctx, 0, "handoff")
	if err != nil || task == nil {
		return ServeResult{}, err
	}
	return serveHandoff(ctx, c, *task, creds, owner)
}

func serveHandoff(ctx context.Context, c *Client, task Task, creds drive.Credentials, owner *age.X25519Identity) (ServeResult, error) {
	var params struct {
		To string `json:"to_node_id"`
	}
	json.Unmarshal(task.Params, &params)
	recipient, err := peerKey(ctx, c, params.To)
	if err != nil {
		c.Fail(ctx, task.ID, "unknown_target")
		return ServeResult{}, err
	}
	sealed, err := sealHandoff(recipient, creds, owner)
	if err != nil {
		return ServeResult{}, err
	}
	if _, err := c.PostHandoff(ctx, params.To, sealed); err != nil {
		c.Fail(ctx, task.ID, "post_failed")
		return ServeResult{}, err
	}
	if err := c.Complete(ctx, task.ID, map[string]int{"served": 1}); err != nil {
		return ServeResult{}, err
	}
	return ServeResult{Served: 1, ToNodeID: params.To}, nil
}

func sealHandoff(recipient age.Recipient, creds drive.Credentials, owner *age.X25519Identity) ([]byte, error) {
	plain, err := json.Marshal(Payload{
		DriveToken:        creds.Token,
		DriveClient:       creds.Client,
		OwnerIdentity:     owner.String(),
		DriveRoot:         creds.Root,
		DriveRootFolderID: creds.RootFolderID,
	})
	if err != nil {
		return nil, err
	}
	var sealed bytes.Buffer
	w, err := age.Encrypt(&sealed, recipient)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(plain); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return sealed.Bytes(), nil
}

func peerKey(ctx context.Context, c *Client, to string) (*age.X25519Recipient, error) {
	if !safeID.MatchString(to) {
		return nil, ErrHandoffTarget
	}
	me, err := c.Me(ctx)
	if err != nil {
		return nil, err
	}
	for _, p := range me.Peers {
		if p.NodeID == to {
			r, err := age.ParseX25519Recipient(p.AgePublicKey)
			if err != nil {
				return nil, ErrHandoffTarget
			}
			return r, nil
		}
	}
	return nil, ErrHandoffTarget
}

type Check struct {
	Name string `json:"name"`
	OK   bool   `json:"ok"`
	Code string `json:"code,omitempty"`
}

type Report struct {
	OK       bool          `json:"ok"`
	Keystore config.Status `json:"keystore"`
	Checks   []Check       `json:"checks"`
}

const MaxSkew = 5 * time.Minute

var ErrClockSkew = errors.New("node: clock differs from the server by more than five minutes")

func Doctor(ctx context.Context, e Env, code func(error) string) Report {
	e.defaults()
	var r Report
	add := func(name string, err error) {
		c := Check{Name: name, OK: err == nil}
		if err != nil {
			c.Code = code(err)
		}
		r.Checks = append(r.Checks, c)
	}
	_, err := readIdentity(e.Paths)
	add("identity", err)
	if err == nil {
		_, err = keys.LoadOwner(e.Paths)
	}
	add("recipients", err)
	state, err := LoadState(e.Paths)
	var c *Client
	if err == nil {
		c = e.Client(state.Server, state.NodeToken)
		_, err = c.Me(ctx)
	}
	add("node_token", err)
	nodeErr := err
	f, err := e.OpenFreezer(ctx)
	if err == nil {
		err = f.Ping(ctx)
	}
	add("drive", err)
	driveOK := err == nil
	if err == nil {
		_, err = f.List(ctx, "_catalog/segments")
	}
	add("freezer", err)
	err = nodeErr
	if c != nil {
		var server time.Time
		server, err = c.Heartbeat(ctx, driveOK, e.Version)
		if err == nil && (e.Now().Sub(server) > MaxSkew || server.Sub(e.Now()) > MaxSkew) {
			err = ErrClockSkew
		}
	}
	add("clock", err)
	r.Keystore = e.Paths.Secrets().Status()
	r.OK = true
	for _, c := range r.Checks {
		r.OK = r.OK && c.OK
	}
	return r
}
