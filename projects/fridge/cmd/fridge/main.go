package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/drive"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
	"github.com/cozycommons/cc/projects/fridge/internal/node"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
	"github.com/cozycommons/cc/projects/fridge/internal/service"
	"github.com/cozycommons/cc/projects/fridge/internal/tables"
	"github.com/cozycommons/cc/projects/fridge/internal/tailnet"
)

const usage = `fridge: encrypted cold storage for Cozy Fridge

  fridge key init           create this machine's owner identity
  fridge key show           report the identity and recipients
  fridge pack SRC ARCHIVE   compress (zstd) and, with an identity, seal SRC
  fridge unpack ARCHIVE DIR verify and restore an archive into DIR
  fridge inspect ARCHIVE    list members without restoring
  fridge drive adopt --rclone-remote NAME[:ROOT] [--rclone-config PATH]
                            store an rclone Drive remote's client and token
  fridge drive login        sign in to Google Drive in the browser (drive.file)
                            and share the login with your other enrolled machines
  fridge drive share        share this machine's Drive login with them again
  fridge enroll [--server URL] [--name LABEL]
                            register this machine and wait for browser approval
  fridge handoff serve-once seal Drive access to one newly enrolled machine
  fridge serve [--log PATH] heartbeat, run thaw and handoff tasks, approve own tailnet machines on :7787
  fridge service install|uninstall|status
                            start fridge serve at login (launchd, schtasks, systemd --user)
  fridge add SSH-HOST [--version V]
                            install fridge on SSH-HOST if missing and enroll it
  fridge doctor             check identity, node token, Drive, freezer and clock
  fridge version            print the binary version and platform
  fridge keys migrate       move secret files into the OS keychain
  fridge sync               apply new catalog segments and snapshots
  fridge ls [NAMESPACE]     list frozen objects
  fridge members REF        list files inside a frozen object from the local catalog
  fridge find [--path] QUERY [--limit N]
                            search objects (or member file paths with --path)
  fridge stats              counts and sizes per kind and namespace
  fridge usage [NAMESPACE] [--unused-days N]
                            retrievals per object on every machine, largest first;
                            --unused-days keeps objects not stored or read in N days
  fridge freeze SRC --ns NAMESPACE [--name NAME] [--class regenerable|cited|irreplaceable] [--purpose TEXT] [--chunk-profile auto|video|archive|small|fixed] [--block-size 2MiB] [--ttl DURATION] [--compression fast|default|better|best]
                [--publish [--label L] [--kind media|site|game] [--entry PATH] [--app SLUG] [--share-like REF]]
  fridge prune [NAMESPACE] [--apply] [--gc-grace DURATION]
                            list (or with --apply, delete) expired regenerable/cited objects past their --ttl
  fridge publish REF [--label L] [--kind media|site|game] [--entry PATH] [--app SLUG] [--share-like REF]
                            --share-like opens it to everyone who can open that published REF or library_id
  fridge unpublish REF
  fridge share list         who can open what, the names to use, and recent changes
  fridge share PERSON NAME... [--dry-run]
                            let PERSON (a username) open games, apps or videos;
                            NAME is a name from the list, or kids, games, videos or apps.
                            The person must already be added on the Sharing page
  fridge unshare PERSON NAME...|--all [--dry-run]
  fridge thaw REF DEST [--member PATH | --match GLOB]
                            restore an object, one file, or every file whose path
                            or path suffix matches GLOB (* also crosses folders)
  fridge verify [REF] [--sync] [--full] [--limit N]
                            verify remote objects (or full cryptographic contents with --full)
  fridge table put SRC --table TABLE --partition PART [--name NAME] [--purpose TEXT]
  fridge query SQL [--table TABLE]... [--limit N]

Every command prints one JSON document and never prompts.
Env: FRIDGE_HOME (default ~/.fridge), FRIDGE_IDENTITY, FRIDGE_RECIPIENTS,
FRIDGE_SERVER, FRIDGE_OAUTH_CLIENT_ID, FRIDGE_OAUTH_CLIENT_SECRET,
FRIDGE_NO_BROWSER, FRIDGE_FREEZER (local freezer directory instead of Drive),
FRIDGE_HOST, FRIDGE_DUCKDB, FRIDGE_TAILSCALE, FRIDGE_KEYSTORE (os or file).
`

var version = "dev"

type failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

var codes = []struct {
	err  error
	code string
	exit int
}{
	{keys.ErrNoIdentity, "no_identity", 4},
	{keys.ErrNotRecipient, "not_recipient", 4},
	{keys.ErrIdentityExists, "identity_exists", 4},
	{keys.ErrBadIdentity, "bad_identity", 4},
	{archive.ErrNeedsKey, "no_identity", 4},
	{archive.ErrAuth, "integrity", 3},
	{archive.ErrTruncated, "integrity", 3},
	{archive.ErrChecksum, "integrity", 3},
	{archive.ErrKeyHeader, "integrity", 3},
	{archive.ErrIndex, "integrity", 3},
	{archive.ErrBadLength, "integrity", 3},
	{archive.ErrLayout, "integrity", 3},
	{archive.ErrNotArchive, "not_archive", 3},
	{archive.ErrNeedsDict, "needs_dictionary", 3},
	{archive.ErrPathEscape, "unsafe_path", 3},
	{archive.ErrExists, "exists", 5},
	{node.ErrIdentityConflict, "identity_conflict", 4},
	{node.ErrReplicaMismatch, "replica_mismatch", 3},
	{node.ErrArchiveMismatch, "integrity", 3},
	{node.ErrSizeMismatch, "integrity", 3},
	{node.ErrBadTask, "bad_task", 6},
	{node.ErrForbidden, "forbidden", 7},
	{node.ErrTooMany, "too_many_members", 64},
	{node.ErrBadKind, "bad_kind", 64},
	{node.ErrBadEntry, "bad_entry", 64},
	{node.ErrBadApp, "bad_app", 64},
	{node.ErrNotPublished, "not_published", 2},
	{node.ErrPersonNotAdded, "person_not_added", 7},
	{node.ErrUnknownThing, "unknown_thing", 2},
	{node.ErrOwnCopyOnly, "own_copy_only", 64},
	{node.ErrBadPerson, "bad_person", 64},
	{tailnet.ErrAbsent, "tailnet_unavailable", 6},
	{service.ErrUnsupported, "unsupported_platform", 1},
	{errBadHost, "bad_host", 64},
	{errSSH, "ssh_failed", 6},
	{errRemote, "remote_failed", 1},
	{errNoRelease, "no_release", 6},
	{errNotPayload, "not_payload", 64},
	{node.ErrNotEnrolled, "not_enrolled", 7},
	{node.ErrUnauthorized, "node_unauthorized", 7},
	{node.ErrDenied, "enrollment_denied", 7},
	{node.ErrExpired, "enrollment_expired", 7},
	{node.ErrApprovalTimeout, "approval_timeout", 7},
	{node.ErrHandoffTimeout, "handoff_timeout", 7},
	{node.ErrBadLabel, "bad_name", 64},
	{node.ErrBadServer, "bad_server", 64},
	{node.ErrHandoffTarget, "unknown_target", 6},
	{node.ErrNotFound, "server_not_found", 6},
	{node.ErrConflict, "lease_lost", 6},
	{node.ErrRateLimited, "rate_limited", 8},
	{node.ErrUnavailable, "server_unavailable", 6},
	{node.ErrResponse, "bad_response", 6},
	{node.ErrClockSkew, "clock_skew", 6},
	{drive.ErrNoCredentials, "no_drive", 7},
	{drive.ErrNoClient, "no_oauth_client", 7},
	{drive.ErrNoToken, "no_refresh_token", 7},
	{drive.ErrUnauthorized, "drive_unauthorized", 7},
	{drive.ErrLoginDenied, "login_denied", 7},
	{drive.ErrLoginTimeout, "login_timeout", 7},
	{drive.ErrRcloneEncrypted, "rclone_config_encrypted", 7},
	{drive.ErrRcloneConfig, "rclone_config_missing", 2},
	{drive.ErrRcloneRemote, "rclone_remote_invalid", 2},
	{drive.ErrRcloneShared, "rclone_shared_drive", 2},
	{drive.ErrUnavailable, "drive_unavailable", 6},
	{drive.ErrQuota, "drive_quota", 8},
	{drive.ErrResponse, "drive_bad_response", 6},
	{drive.ErrIntegrity, "integrity", 3},
	{remote.ErrIntegrity, "integrity", 3},
	{remote.ErrUploadLimit, "upload_limit", 8},
	{remote.ErrBadPath, "unsafe_path", 3},
	{remote.ErrNotFound, "not_found", 2},
	{context.DeadlineExceeded, "timeout", 6},
	{freezer.ErrUnknownRef, "not_found", 2},
	{freezer.ErrNoMember, "not_found", 2},
	{freezer.ErrMismatch, "integrity", 3},
	{freezer.ErrChanged, "integrity", 3},
	{catalog.ErrBadSegment, "integrity", 3},
	{freezer.ErrConflict, "conflict", 5},
	{tables.ErrDuckDBMissing, "duckdb_missing", 6},
	{tables.ErrQuery, "query_failed", 1},
	{tables.ErrNoTables, "not_found", 2},
	{freezer.ErrBadName, "bad_name", 64},
	{freezer.ErrBlockSize, "bad_block_size", 64},
	{freezer.ErrPublishTTL, "publish_ttl", 64},
	{archive.ErrCompression, "bad_compression", 64},
	{archive.ErrProfile, "bad_chunk_profile", 64},
	{drive.ErrAmbiguous, "ambiguous_path", 3},
	{freezer.ErrBadTTL, "bad_ttl", 64},
	{freezer.ErrIrreplaceableTTL, "irreplaceable_ttl", 64},
	{freezer.ErrDeleteUnsupported, "delete_unsupported", 6},
	{tables.ErrNotReadOnly, "read_only", 64},
	{tables.ErrUnsupportedInput, "unsupported_input", 64},
	{tables.ErrBadRow, "bad_input", 64},
	{config.ErrBadKeystore, "bad_keystore", 64},
	{config.ErrFileKeystore, "keystore_file", 7},
	{config.ErrMigrateCheck, "keystore_mismatch", 3},
	{fs.ErrNotExist, "not_found", 2},
	{fs.ErrExist, "exists", 5},
}

func classify(err error) (failure, int) {
	for _, c := range codes {
		if errors.Is(err, c.err) {
			return failure{c.code, c.err.Error()}, c.exit
		}
	}
	return failure{"failed", "command failed"}, 1
}

func code(err error) string {
	f, _ := classify(err)
	return f.Code
}

var (
	driveEndpoints drive.Endpoints
	driveOptions   drive.Options
	loginOptions   = drive.LoginOptions{}
	controlHTTP    *http.Client
	pollEvery      time.Duration
	browse                        = openBrowser
	keychain       keystore.Store = keystore.OS{Service: keystore.Service}
	stderr         io.Writer      = os.Stderr
)

var errNoBrowser = errors.New("browser disabled")

func openBrowser(u string) error {
	if os.Getenv("FRIDGE_NO_BROWSER") != "" {
		return errNoBrowser
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", u)
	case "darwin":
		cmd = exec.Command("open", u)
	default:
		cmd = exec.Command("xdg-open", u)
	}
	return cmd.Start()
}

func flags(args []string, names ...string) (map[string]string, error) {
	set := flag.NewFlagSet("fridge", flag.ContinueOnError)
	set.SetOutput(io.Discard)
	vals := map[string]*string{}
	for _, n := range names {
		vals[n] = set.String(n, "", "")
	}
	if err := set.Parse(args); err != nil || set.NArg() != 0 {
		return nil, errUsage
	}
	out := map[string]string{}
	for n, v := range vals {
		out[n] = *v
	}
	return out, nil
}

func nodeEnv(p config.Paths) node.Env {
	return node.Env{
		Paths:     p,
		Version:   version,
		Log:       stderr,
		PollEvery: pollEvery,
		Browse:    browse,
		Client: func(server, token string) *node.Client {
			return &node.Client{Server: server, Token: token, HTTP: controlHTTP}
		},
		DriveLogin: func(ctx context.Context) error {
			_, err := driveLogin(ctx, p)
			return err
		},
		OpenFreezer: func(ctx context.Context) (node.Freezer, error) {
			return drive.Open(ctx, p, driveEndpoints, driveOptions)
		},
	}
}

func driveLogin(ctx context.Context, p config.Paths) (map[string]any, error) {
	existing, err := drive.LoadCredentials(p)
	if err != nil && !errors.Is(err, drive.ErrNoCredentials) && !errors.Is(err, drive.ErrNoClient) && !errors.Is(err, drive.ErrNoToken) {
		return nil, err
	}
	client := existing.Client
	if client.ID == "" {
		client = drive.EnvClient()
	}
	o := loginOptions
	o.Browse = func(u string) error {
		fmt.Fprintln(stderr, "fridge: sign in to Google Drive at", u)
		if err := browse(u); err != nil {
			fmt.Fprintln(stderr, "fridge: could not open a browser; open the link above")
		}
		return nil
	}
	tok, err := drive.Login(ctx, client, o)
	if err != nil {
		return nil, err
	}
	creds := drive.Credentials{Client: client, Token: tok, Root: existing.Root, RootFolderID: existing.RootFolderID}
	if creds.Root == "" && creds.RootFolderID == "" {
		creds.Root = drive.DefaultRoot
	}
	if err := drive.SaveCredentials(p, creds); err != nil {
		return nil, err
	}
	return map[string]any{"drive": p.Drive, "scope": drive.Scope, "root": creds.Root}, nil
}

func run(args []string) (any, error) {
	p, err := config.ResolveWith(keychain)
	if err != nil {
		return nil, err
	}
	ctx := context.Background()
	need := func(n int) error {
		if len(args) != n {
			return errUsage
		}
		return nil
	}
	if len(args) == 0 {
		return nil, errUsage
	}
	switch {
	case args[0] == "key" && len(args) == 2 && args[1] == "init":
		public, err := keys.InitOwner(p)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"identity":   p.Identity,
			"public_key": public,
			"next":       "Back up this identity offline now: without it, sealed archives cannot be read. Copy it to every machine that reads this freezer.",
		}, nil
	case args[0] == "key" && len(args) == 2 && args[1] == "show":
		k, err := keys.LoadOwner(p)
		if err != nil {
			return nil, err
		}
		if k == nil {
			return map[string]any{"sealed_writes": false, "identity": p.Identity, "public_key": nil, "recipients": []string{}}, nil
		}
		return map[string]any{"sealed_writes": true, "identity": p.Identity, "public_key": k.PublicKey(), "recipients": k.Recipients()}, nil
	case args[0] == "pack":
		if err := need(3); err != nil {
			return nil, err
		}
		k, err := keys.LoadOwner(p)
		if err != nil {
			return nil, err
		}
		return archive.Pack(args[1], args[2], archive.Options{Keys: k})
	case args[0] == "unpack":
		if err := need(3); err != nil {
			return nil, err
		}
		k, err := keys.LoadOwner(p)
		if err != nil {
			return nil, err
		}
		members, err := archive.Unpack(args[1], args[2], k, nil)
		if err != nil {
			return nil, err
		}
		return map[string]any{"dest": args[2], "files": len(members), "sha256_verified": true}, nil
	case args[0] == "inspect":
		if err := need(2); err != nil {
			return nil, err
		}
		k, err := keys.LoadOwner(p)
		if err != nil {
			return nil, err
		}
		f, err := os.Open(args[1])
		if err != nil {
			return nil, err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return nil, err
		}
		a, err := archive.Open(f, info.Size(), k)
		if err != nil {
			return nil, err
		}
		return map[string]any{"sealed": a.Sealed, "dict_id": a.DictID, "members": a.Members}, nil
	case args[0] == "drive" && len(args) >= 2 && args[1] == "adopt":
		f, err := flags(args[2:], "rclone-remote", "rclone-config")
		if err != nil || f["rclone-remote"] == "" {
			return nil, errUsage
		}
		conf := f["rclone-config"]
		if conf == "" {
			if conf, err = drive.FindRcloneConfig(drive.SystemEnv()); err != nil {
				return nil, err
			}
		}
		creds, err := drive.Adopt(conf, f["rclone-remote"], drive.EnvClient())
		if err != nil {
			return nil, err
		}
		if err := drive.SaveCredentials(p, creds); err != nil {
			return nil, err
		}
		return map[string]any{"drive": p.Drive, "rclone_config": conf, "root": creds.Root, "root_folder_id_set": creds.RootFolderID != ""}, nil
	case args[0] == "drive" && len(args) == 2 && args[1] == "login":
		out, err := driveLogin(ctx, p)
		if err != nil {
			return nil, err
		}
		shared, err := node.ShareDrive(ctx, nodeEnv(p))
		if err != nil && !errors.Is(err, node.ErrNotEnrolled) {
			out["share_error"] = code(err)
		}
		out["shared_with"], out["not_shared"] = shared.SharedWith, shared.NotShared
		return out, nil
	case args[0] == "drive" && len(args) == 2 && args[1] == "share":
		return node.ShareDrive(ctx, nodeEnv(p))
	case args[0] == "enroll":
		f, err := flags(args[1:], "server", "name")
		if err != nil {
			return nil, err
		}
		e := nodeEnv(p)
		e.Server, e.Name = f["server"], f["name"]
		if e.Server == "" {
			e.Server = os.Getenv("FRIDGE_SERVER")
		}
		if ts, err := findTailscale(); err == nil {
			e.TailnetApprove = tailnet.Offer{Tailscale: ts}.Approve
		}
		return node.Enroll(ctx, e)
	case args[0] == "serve":
		f, err := flags(args[1:], "log")
		if err != nil {
			return nil, err
		}
		return serve(p, f["log"])
	case args[0] == "service" && len(args) == 2:
		return runService(p, args[1])
	case args[0] == "add":
		a, err := parseArgs(args[1:], "version")
		if err != nil || len(a.pos) != 1 {
			return nil, errUsage
		}
		return addHost(ctx, a.pos[0], a.one("version", ""))
	case args[0] == "handoff" && len(args) == 2 && args[1] == "serve-once":
		return node.ServeHandoffOnce(ctx, nodeEnv(p))
	case args[0] == "keys" && len(args) == 2 && args[1] == "migrate":
		moved, err := p.Secrets().Migrate()
		if err != nil {
			return nil, err
		}
		return map[string]any{"keystore": p.Secrets().Status(), "accounts": moved}, nil
	case args[0] == "doctor" && len(args) == 1:
		return node.Doctor(ctx, nodeEnv(p), code), nil
	case (args[0] == "version" || args[0] == "--version" || args[0] == "-v") && len(args) == 1:
		return map[string]any{"version": version, "os": runtime.GOOS, "arch": runtime.GOARCH}, nil
	}
	return runFreezer(p, args)
}

func hostName() string {
	host := os.Getenv("FRIDGE_HOST")
	if host == "" {
		host, _ = os.Hostname()
	}
	return host
}

func openLocalFreezer(p config.Paths) (*freezer.Freezer, error) {
	return freezer.Open(nil, nil, p.Home, hostName())
}

func withLocalFreezer(p config.Paths, fn func(*freezer.Freezer) (any, error)) (any, error) {
	f, err := openLocalFreezer(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return fn(f)
}

func openFreezer(p config.Paths) (*freezer.Freezer, error) {
	k, err := keys.LoadOwner(p)
	if err != nil {
		return nil, err
	}
	var r remote.Remote
	if root := os.Getenv("FRIDGE_FREEZER"); root != "" {
		r = remote.Local{Root: root}
	} else if r, err = drive.Open(context.Background(), p, driveEndpoints, driveOptions); err != nil {
		return nil, err
	}
	return freezer.Open(r, k, p.Home, hostName())
}

type parsed struct {
	pos   []string
	flags map[string][]string
}

func parseArgs(args []string, known ...string) (parsed, error) {
	out := parsed{flags: map[string][]string{}}
	allowed := map[string]bool{}
	for _, k := range known {
		allowed[k] = true
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !strings.HasPrefix(a, "--") {
			out.pos = append(out.pos, a)
			continue
		}
		name, value, inline := strings.Cut(a[2:], "=")
		if !allowed[name] {
			return out, errUsage
		}
		if !inline {
			if i+1 >= len(args) {
				return out, errUsage
			}
			i++
			value = args[i]
		}
		out.flags[name] = append(out.flags[name], value)
	}
	return out, nil
}

func (p parsed) one(name, fallback string) string {
	if v := p.flags[name]; len(v) > 0 {
		return v[len(v)-1]
	}
	return fallback
}

func withFreezer(p config.Paths, fn func(*freezer.Freezer) (any, error)) (any, error) {
	f, err := openFreezer(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return fn(f)
}

func runFreezer(p config.Paths, args []string) (any, error) {
	ctx := context.Background()
	switch args[0] {
	case "sync":
		if len(args) != 1 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) { return f.Sync(ctx) })
	case "ls":
		if len(args) > 2 {
			return nil, errUsage
		}
		ns := ""
		if len(args) == 2 {
			ns = args[1]
		}
		return withLocalFreezer(p, func(f *freezer.Freezer) (any, error) {
			objs, err := f.Catalog.List(ns)
			if err != nil {
				return nil, err
			}
			return map[string]any{"objects": summaries(objs)}, nil
		})
	case "members":
		if len(args) != 2 {
			return nil, errUsage
		}
		return withLocalFreezer(p, func(f *freezer.Freezer) (any, error) {
			o, err := f.Resolve(args[1])
			if err != nil {
				return nil, err
			}
			members, err := f.Catalog.Members(o.ID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"object_id": o.ID, "name": o.Name, "members": members}, nil
		})
	case "find":
		rest, byPath := withoutFlag(args[1:], "--path")
		a, err := parseArgs(rest, "limit", "path")
		if err != nil {
			return nil, errUsage
		}
		query := ""
		if pval := a.one("path", ""); pval != "" {
			if byPath || len(a.pos) != 0 {
				return nil, errUsage
			}
			byPath, query = true, pval
		} else if len(a.pos) == 1 {
			query = a.pos[0]
		} else {
			return nil, errUsage
		}
		limit, err := strconv.Atoi(a.one("limit", "100"))
		if err != nil || limit <= 0 {
			return nil, errUsage
		}
		return withLocalFreezer(p, func(f *freezer.Freezer) (any, error) {
			if byPath {
				matches, err := f.Catalog.FindMembers(query, limit)
				if err != nil {
					return nil, err
				}
				return map[string]any{"members": matches}, nil
			}
			objs, err := f.Catalog.Find(query, limit)
			if err != nil {
				return nil, err
			}
			return map[string]any{"objects": summaries(objs)}, nil
		})
	case "usage":
		a, err := parseArgs(args[1:], "unused-days")
		if err != nil || len(a.pos) > 1 {
			return nil, errUsage
		}
		days, err := strconv.Atoi(a.one("unused-days", "0"))
		if err != nil || days < 0 {
			return nil, errUsage
		}
		return withLocalFreezer(p, func(f *freezer.Freezer) (any, error) {
			return f.Usage(strings.Join(a.pos, ""), days)
		})
	case "stats":
		if len(args) != 1 {
			return nil, errUsage
		}
		return withLocalFreezer(p, func(f *freezer.Freezer) (any, error) {
			s, err := f.Catalog.Stats()
			if err != nil {
				return nil, err
			}
			var last *string
			if _, err := f.Catalog.State("last_sync", &last); err != nil {
				return nil, err
			}
			return map[string]any{"namespaces": s.Namespaces, "items": s.Items, "segments_applied": s.SegmentsApplied, "last_sync": last, "host": f.Host}, nil
		})
	case "freeze":
		rest, publish := withoutFlag(args[1:], "--publish")
		a, err := parseArgs(rest, "ns", "name", "class", "purpose", "label", "kind", "entry", "app", "share-like", "block-size", "chunk-profile", "ttl", "compression")
		if err != nil || len(a.pos) != 1 || a.one("ns", "") == "" {
			return nil, errUsage
		}
		name := a.one("name", "")
		if name == "" {
			name = defaultFreezeName(a.pos[0])
		}
		opts := freezer.FreezeOptions{Namespace: a.one("ns", ""), Name: name, Class: a.one("class", "cited"), Purpose: a.one("purpose", "")}
		if b := a.one("block-size", ""); b != "" {
			if opts.Block, err = freezer.ParseBlock(b); err != nil {
				return nil, err
			}
		}
		if len(a.flags["chunk-profile"]) > 0 {
			if opts.Profile, err = archive.ParseProfile(a.one("chunk-profile", "")); err != nil {
				return nil, err
			}
		}
		if len(a.flags["ttl"]) > 0 {
			if publish {
				return nil, freezer.ErrPublishTTL
			}
			rawTTL := a.one("ttl", "")
			if opts.TTL, err = freezer.ParseTTL(rawTTL); err != nil {
				return nil, err
			}
		}
		if opts.Compression, err = archive.CompressionLevel(a.one("compression", "best")); err != nil {
			return nil, err
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			s, err := f.Freeze(ctx, a.pos[0], opts)
			if err != nil || !publish {
				return s, err
			}
			lib, err := publishObject(ctx, p, f, s.ID, a)
			if err != nil {
				return nil, err
			}
			return map[string]any{"object": s, "library": lib}, nil
		})
	case "prune":
		rest, apply, err := stripBoolFlag(args[1:], "--apply")
		if err != nil {
			return nil, errUsage
		}
		a, err := parseArgs(rest, "gc-grace")
		if err != nil || len(a.pos) > 1 || (len(a.pos) == 1 && strings.HasPrefix(a.pos[0], "-")) {
			return nil, errUsage
		}
		opts := freezer.PruneOptions{Apply: apply, Code: code}
		if len(a.pos) == 1 {
			opts.Namespace = a.pos[0]
		}
		if opts.GCGrace, err = freezer.ParseGCGrace(a.one("gc-grace", "0")); err != nil {
			return nil, err
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			return f.Prune(ctx, opts)
		})
	case "publish":
		a, err := parseArgs(args[1:], "label", "kind", "entry", "app", "share-like")
		if err != nil || len(a.pos) != 1 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) { return publishObject(ctx, p, f, a.pos[0], a) })
	case "share", "unshare":
		rest, dryRun, err := stripBoolFlag(args[1:], "--dry-run")
		if err != nil {
			return nil, err
		}
		rest, all, err := stripBoolFlag(rest, "--all")
		if err != nil {
			return nil, err
		}
		for _, a := range rest {
			if strings.HasPrefix(a, "-") {
				return nil, errUsage
			}
		}
		share := args[0] == "share"
		listing := share && len(rest) == 1 && rest[0] == "list" && !dryRun && !all
		if !listing && (len(rest) == 0 || all == (len(rest) > 1) || (share && all)) {
			return nil, errUsage
		}
		c, err := nodeClient(p)
		if err != nil {
			return nil, err
		}
		if listing {
			return c.Shares(ctx)
		}
		return c.ChangeShares(ctx, node.ShareChange{Username: rest[0], Shared: share, Things: rest[1:], Everything: all, DryRun: dryRun})
	case "unpublish":
		if len(args) != 2 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) { return unpublishObject(ctx, p, f, args[1]) })
	case "thaw":
		a, err := parseArgs(args[1:], "member", "match")
		if err != nil || len(a.pos) != 2 || (a.one("member", "") != "" && a.one("match", "") != "") {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			if m := a.one("member", ""); m != "" {
				return f.ThawMember(ctx, a.pos[0], m, a.pos[1])
			}
			if glob := a.one("match", ""); glob != "" {
				return f.ThawMatching(ctx, a.pos[0], glob, a.pos[1])
			}
			return f.Thaw(ctx, a.pos[0], a.pos[1])
		})
	case "verify":
		rest, full, err := stripBoolFlag(args[1:], "--full")
		if err != nil {
			return nil, errUsage
		}
		rest, syncFirst, err := stripBoolFlag(rest, "--sync")
		if err != nil {
			return nil, errUsage
		}
		a, err := parseArgs(rest, "limit")
		if err != nil || len(a.pos) > 1 {
			return nil, errUsage
		}
		opts := freezer.VerifyOptions{Full: full, Code: code}
		if len(a.pos) == 1 {
			opts.Ref = a.pos[0]
		}
		if rawLimit := a.one("limit", ""); rawLimit != "" {
			limit, err := strconv.Atoi(rawLimit)
			if err != nil || limit <= 0 {
				return nil, errUsage
			}
			opts.Limit = limit
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			if syncFirst {
				if _, err := f.Sync(ctx); err != nil {
					return nil, err
				}
			}
			return f.Verify(ctx, opts)
		})
	case "table":
		if len(args) < 2 || args[1] != "put" {
			return nil, errUsage
		}
		a, err := parseArgs(args[2:], "table", "partition", "name", "purpose")
		if err != nil || len(a.pos) != 1 || a.one("table", "") == "" || a.one("partition", "") == "" {
			return nil, errUsage
		}
		opts := tables.PutOptions{Table: a.one("table", ""), Partition: a.one("partition", ""), Name: a.one("name", ""), Purpose: a.one("purpose", "")}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) { return tables.Put(ctx, f, a.pos[0], opts) })
	case "query":
		a, err := parseArgs(args[1:], "table", "limit")
		if err != nil || len(a.pos) != 1 {
			return nil, errUsage
		}
		limit, err := strconv.Atoi(a.one("limit", strconv.Itoa(tables.DefaultLimit)))
		if err != nil || limit < 0 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			return tables.Query(ctx, f, a.pos[0], a.flags["table"], limit)
		})
	}
	return nil, errUsage
}

func stripBoolFlag(args []string, name string) ([]string, bool, error) {
	out := make([]string, 0, len(args))
	val := false
	prefix := name + "="
	for _, a := range args {
		if a == name {
			val = true
			continue
		}
		if raw, ok := strings.CutPrefix(a, prefix); ok {
			b, err := strconv.ParseBool(raw)
			if err != nil {
				return nil, false, errUsage
			}
			val = b
			continue
		}
		out = append(out, a)
	}
	return out, val, nil
}

func defaultFreezeName(src string) string {
	base := filepath.Base(filepath.Clean(src))
	if freezer.Name.MatchString(base) {
		return base
	}
	return node.DefaultLabel(base)
}

func summaries(objs []catalog.Object) []freezer.Summary {
	out := make([]freezer.Summary, len(objs))
	for i, o := range objs {
		out[i] = freezer.Summarize("", o)
		out[i].RemotePath, out[i].SHA256 = "", ""
	}
	return out
}

var errUsage = errors.New("usage")

func emit(w io.Writer, v any) {
	enc := json.NewEncoder(w)
	enc.SetIndent("", " ")
	enc.Encode(v)
}

func execute(args []string, stdout io.Writer) int {
	result, err := run(args)
	if errors.Is(err, errUsage) {
		fmt.Fprint(stderr, usage)
		emit(stdout, map[string]failure{"error": {"usage", "unknown command or wrong arguments"}})
		return 64
	}
	if err != nil {
		f, code := classify(err)
		fmt.Fprintln(stderr, "fridge:", err)
		if report, ok := result.(*freezer.PruneResult); ok && report != nil && len(report.Errors) > 0 {
			emit(stdout, struct {
				*freezer.PruneResult
				Error failure `json:"error"`
			}{report, f})
		} else {
			emit(stdout, map[string]failure{"error": f})
		}
		return code
	}
	emit(stdout, result)
	if r, ok := result.(node.Report); ok && !r.OK {
		return 9
	}
	if r, ok := result.(*freezer.VerifyReport); ok && r.Failed > 0 {
		return 3
	}
	return 0
}

func main() {
	os.Exit(execute(os.Args[1:], os.Stdout))
}
