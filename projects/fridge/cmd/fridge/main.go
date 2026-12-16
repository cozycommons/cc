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
	"runtime"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/drive"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/node"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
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
  fridge enroll [--server URL] [--name LABEL]
                            register this machine and wait for browser approval
  fridge handoff serve-once seal Drive access to one newly enrolled machine
  fridge doctor             check identity, node token, Drive, freezer and clock

Every command prints one JSON document and never prompts.
Env: FRIDGE_HOME (default ~/.fridge), FRIDGE_IDENTITY, FRIDGE_RECIPIENTS,
FRIDGE_SERVER, FRIDGE_OAUTH_CLIENT_ID, FRIDGE_OAUTH_CLIENT_SECRET,
FRIDGE_NO_BROWSER.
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
	{archive.ErrNotArchive, "not_archive", 3},
	{archive.ErrNeedsDict, "needs_dictionary", 3},
	{archive.ErrPathEscape, "unsafe_path", 3},
	{archive.ErrExists, "exists", 5},
	{node.ErrIdentityConflict, "identity_conflict", 4},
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
	{drive.ErrResponse, "drive_bad_response", 6},
	{drive.ErrIntegrity, "integrity", 3},
	{remote.ErrUploadLimit, "upload_limit", 8},
	{remote.ErrBadPath, "unsafe_path", 3},
	{remote.ErrNotFound, "not_found", 2},
	{context.DeadlineExceeded, "timeout", 6},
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
	browse                   = openBrowser
	stderr         io.Writer = os.Stderr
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
			return drive.Open(ctx, p.Drive, driveEndpoints, driveOptions)
		},
	}
}

func driveLogin(ctx context.Context, p config.Paths) (map[string]any, error) {
	var existing drive.Credentials
	if err := config.ReadJSON(p.Drive, &existing); err != nil && !errors.Is(err, config.ErrMissing) {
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
	if err := drive.SaveCredentials(p.Drive, creds); err != nil {
		return nil, err
	}
	return map[string]any{"drive": p.Drive, "scope": drive.Scope, "root": creds.Root}, nil
}

func run(args []string) (any, error) {
	p, err := config.Resolve()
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
		public, err := keys.Init(p.Identity)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"identity":   p.Identity,
			"public_key": public,
			"next":       "Back up this identity offline now: without it, sealed archives cannot be read. Copy it to every machine that reads this freezer.",
		}, nil
	case args[0] == "key" && len(args) == 2 && args[1] == "show":
		k, err := keys.Load(p.Identity, p.Recipients)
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
		k, err := keys.Load(p.Identity, p.Recipients)
		if err != nil {
			return nil, err
		}
		return archive.Pack(args[1], args[2], archive.Options{Keys: k})
	case args[0] == "unpack":
		if err := need(3); err != nil {
			return nil, err
		}
		k, err := keys.Load(p.Identity, p.Recipients)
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
		k, err := keys.Load(p.Identity, p.Recipients)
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
		if err := drive.SaveCredentials(p.Drive, creds); err != nil {
			return nil, err
		}
		return map[string]any{"drive": p.Drive, "rclone_config": conf, "root": creds.Root, "root_folder_id_set": creds.RootFolderID != ""}, nil
	case args[0] == "drive" && len(args) == 2 && args[1] == "login":
		return driveLogin(ctx, p)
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
		return node.Enroll(ctx, e)
	case args[0] == "handoff" && len(args) == 2 && args[1] == "serve-once":
		return node.ServeHandoffOnce(ctx, nodeEnv(p))
	case args[0] == "doctor" && len(args) == 1:
		return node.Doctor(ctx, nodeEnv(p), code), nil
	}
	return nil, errUsage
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
		emit(stdout, map[string]failure{"error": f})
		return code
	}
	emit(stdout, result)
	if r, ok := result.(node.Report); ok && !r.OK {
		return 9
	}
	return 0
}

func main() {
	os.Exit(execute(os.Args[1:], os.Stdout))
}
