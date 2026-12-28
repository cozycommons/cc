package main

import (
	"context"
	"errors"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sync"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/node"
	"github.com/cozycommons/cc/projects/fridge/internal/service"
	"github.com/cozycommons/cc/projects/fridge/internal/tailnet"
)

var (
	errNotPayload                = errors.New("only payload objects can be published")
	findTailscale                = realFindTailscale
	serviceRunner service.Runner = service.Exec
	serveContext                 = func() (context.Context, context.CancelFunc) {
		return signal.NotifyContext(context.Background(), os.Interrupt)
	}
)

func realFindTailscale() (tailnet.Tailscale, error) {
	c, err := tailnet.Find()
	if err != nil {
		return nil, err
	}
	return c, nil
}

type freezerMembers struct {
	mu sync.Mutex
	f  *freezer.Freezer
}

func (m *freezerMembers) resolve(ctx context.Context, sha string) (*catalog.Object, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	o, err := m.f.BySHA256(sha)
	if errors.Is(err, freezer.ErrUnknownRef) {
		if _, err := m.f.Sync(ctx); err != nil {
			return nil, err
		}
		return m.f.BySHA256(sha)
	}
	return o, err
}

func (m *freezerMembers) StreamMember(ctx context.Context, sha, path string, w io.Writer) error {
	o, err := m.resolve(ctx, sha)
	if err != nil {
		return err
	}
	read, err := m.f.StreamMember(ctx, o, path, w)
	if err != nil {
		return err
	}
	m.f.NoteAccess(freezer.Access{Via: freezer.ViaServe, Object: o.ID, Member: path, Bytes: read})
	return nil
}

func syncCatalog(p config.Paths) func(context.Context) (int, error) {
	return func(ctx context.Context) (int, error) {
		f, err := openFreezer(p)
		if err != nil {
			return 0, err
		}
		defer f.Close()
		res, err := f.Sync(ctx)
		if err != nil {
			return 0, err
		}
		return res.SegmentsApplied, nil
	}
}

func serve(p config.Paths, logPath string) (any, error) {
	ctx, cancel := serveContext()
	defer cancel()
	e := nodeEnv(p)
	if logPath != "" {
		if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
			return nil, err
		}
		out, err := os.OpenFile(logPath, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
		if err != nil {
			return nil, err
		}
		defer out.Close()
		e.Log = out
	}
	state, err := node.LoadState(p)
	if err != nil {
		return nil, err
	}
	listening := []string{}
	if ts, err := findTailscale(); err == nil {
		c := e.Client(state.Server, state.NodeToken)
		h := &tailnet.Handler{
			Tailscale: ts,
			Code:      code,
			Approve: func(ctx context.Context, id, key string) error {
				_, err := c.ApproveEnrollment(ctx, id, key)
				return err
			},
		}
		if addrs, err := tailnet.Listen(ctx, ts, h); err == nil {
			for _, a := range addrs {
				listening = append(listening, a.String())
			}
		}
	}
	for {
		hasDrive, err := serveDrive(ctx, p, e)
		if errors.Is(err, node.ErrDriveChanged) {
			continue
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"stopped": true, "node_id": state.NodeID, "has_drive": hasDrive, "tailnet": listening}, nil
	}
}

func serveDrive(ctx context.Context, p config.Paths, e node.Env) (bool, error) {
	opts := node.ServeOptions{Code: code}
	if f, err := openFreezer(p); err == nil {
		defer f.Close()
		opts.Members = &freezerMembers{f: f}
		opts.Sync = syncCatalog(p)
	}
	return opts.Members != nil, node.Serve(ctx, e, opts)
}

func serviceSpec(p config.Paths) (service.Spec, error) {
	exe, err := os.Executable()
	if err != nil {
		return service.Spec{}, err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return service.Spec{}, err
	}
	s := service.Spec{OS: runtime.GOOS, Exe: exe, UserDir: home, Log: filepath.Join(p.Home, "serve.log"), UID: os.Getuid()}
	if os.Getenv("FRIDGE_HOME") != "" {
		s.Home = p.Home
	}
	return s, nil
}

func runService(p config.Paths, action string) (any, error) {
	s, err := serviceSpec(p)
	if err != nil {
		return nil, err
	}
	switch action {
	case "install":
		if _, err := node.LoadState(p); err != nil {
			return nil, err
		}
		return service.Install(s, serviceRunner)
	case "uninstall":
		return service.Uninstall(s, serviceRunner)
	case "status":
		return service.Status(s, serviceRunner)
	}
	return nil, errUsage
}

func withoutFlag(args []string, name string) ([]string, bool) {
	out := make([]string, 0, len(args))
	found := false
	for _, a := range args {
		if a == name {
			found = true
			continue
		}
		out = append(out, a)
	}
	return out, found
}

func nodeClient(p config.Paths) (*node.Client, error) {
	state, err := node.LoadState(p)
	if err != nil {
		return nil, err
	}
	return nodeEnv(p).Client(state.Server, state.NodeToken), nil
}

func publishObject(ctx context.Context, p config.Paths, f *freezer.Freezer, ref string, a parsed) (any, error) {
	o, err := f.Resolve(ref)
	if err != nil {
		return nil, err
	}
	if _, expiry := o.Retention(); expiry != "" {
		return nil, freezer.ErrPublishTTL
	}
	if o.Kind != freezer.PayloadKind {
		return nil, errNotPayload
	}
	members, err := f.Catalog.Members(o.ID)
	if err != nil {
		return nil, err
	}
	entry, err := node.BuildLibrary(*o, members, a.one("label", ""), a.one("kind", ""), a.one("entry", ""), a.one("app", ""))
	if err != nil {
		return nil, err
	}
	if like := a.one("share-like", ""); like != "" {
		if entry.ShareLike, _, err = publishedLibrary(f, like); err != nil {
			return nil, err
		}
	}
	c, err := nodeClient(p)
	if err != nil {
		return nil, err
	}
	info, err := f.Remote.Stat(ctx, o.RemotePath)
	if err != nil {
		return nil, err
	}
	report, err := node.BuildObjectReport(*o, info.SHA256)
	if err != nil {
		return nil, err
	}
	if _, err := c.ReportObject(ctx, report); err != nil {
		return nil, err
	}
	id, err := c.Publish(ctx, entry)
	if err != nil {
		return nil, err
	}
	if err := f.Catalog.SetState(catalog.LibraryKey(o.ID), id); err != nil {
		return nil, err
	}
	out := map[string]any{"library_id": id, "object_sha256": entry.ObjectSHA256, "label": entry.Label, "kind": entry.Kind, "entry": entry.Entry, "members": len(entry.Members)}
	if entry.App != "" {
		out["app"] = entry.App
	}
	if entry.ShareLike != "" {
		out["share_like"] = entry.ShareLike
	}
	return out, nil
}

func publishedLibrary(f *freezer.Freezer, ref string) (id, key string, err error) {
	o, err := f.Resolve(ref)
	if errors.Is(err, freezer.ErrUnknownRef) {
		return ref, "", nil
	}
	if err != nil {
		return "", "", err
	}
	key = catalog.LibraryKey(o.ID)
	if ok, err := f.Catalog.State(key, &id); err != nil {
		return "", "", err
	} else if !ok || id == "" {
		return "", "", node.ErrNotPublished
	}
	return id, key, nil
}

func unpublishObject(ctx context.Context, p config.Paths, f *freezer.Freezer, ref string) (any, error) {
	id, key, err := publishedLibrary(f, ref)
	if err != nil {
		return nil, err
	}
	c, err := nodeClient(p)
	if err != nil {
		return nil, err
	}
	if err := c.Unpublish(ctx, id); err != nil && !errors.Is(err, node.ErrNotFound) {
		return nil, err
	}
	if key != "" {
		if err := f.Catalog.DeleteState(key); err != nil {
			return nil, err
		}
	}
	return map[string]any{"library_id": id, "unpublished": true}, nil
}
