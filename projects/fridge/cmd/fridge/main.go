package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

const usage = `fridge: encrypted cold storage for Cozy Fridge

  fridge key init           create this machine's owner identity
  fridge key show           report the identity and recipients
  fridge pack SRC ARCHIVE   compress (zstd) and, with an identity, seal SRC
  fridge unpack ARCHIVE DIR verify and restore an archive into DIR
  fridge inspect ARCHIVE    list members without restoring

Every command prints one JSON document and never prompts.
Env: FRIDGE_HOME (default ~/.fridge), FRIDGE_IDENTITY, FRIDGE_RECIPIENTS.
`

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

type paths struct {
	identity   string
	recipients string
}

func configPaths() (paths, error) {
	home := os.Getenv("FRIDGE_HOME")
	if home == "" {
		dir, err := os.UserHomeDir()
		if err != nil {
			return paths{}, err
		}
		home = filepath.Join(dir, ".fridge")
	}
	p := paths{filepath.Join(home, "identity.txt"), filepath.Join(home, "recipients.txt")}
	if v := os.Getenv("FRIDGE_IDENTITY"); v != "" {
		p.identity = v
	}
	if v := os.Getenv("FRIDGE_RECIPIENTS"); v != "" {
		p.recipients = v
	}
	return p, nil
}

func run(args []string) (any, error) {
	p, err := configPaths()
	if err != nil {
		return nil, err
	}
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
		public, err := keys.Init(p.identity)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"identity":   p.identity,
			"public_key": public,
			"next":       "Back up this identity offline now: without it, sealed archives cannot be read. Copy it to every machine that reads this freezer.",
		}, nil
	case args[0] == "key" && len(args) == 2 && args[1] == "show":
		k, err := keys.Load(p.identity, p.recipients)
		if err != nil {
			return nil, err
		}
		if k == nil {
			return map[string]any{"sealed_writes": false, "identity": p.identity, "public_key": nil, "recipients": []string{}}, nil
		}
		return map[string]any{"sealed_writes": true, "identity": p.identity, "public_key": k.PublicKey(), "recipients": k.Recipients()}, nil
	case args[0] == "pack":
		if err := need(3); err != nil {
			return nil, err
		}
		k, err := keys.Load(p.identity, p.recipients)
		if err != nil {
			return nil, err
		}
		return archive.Pack(args[1], args[2], archive.Options{Keys: k})
	case args[0] == "unpack":
		if err := need(3); err != nil {
			return nil, err
		}
		k, err := keys.Load(p.identity, p.recipients)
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
		k, err := keys.Load(p.identity, p.recipients)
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
	}
	return nil, errUsage
}

var errUsage = errors.New("usage")

func emit(w io.Writer, v any) {
	enc := json.NewEncoder(w)
	enc.SetIndent("", " ")
	enc.Encode(v)
}

func main() {
	result, err := run(os.Args[1:])
	if errors.Is(err, errUsage) {
		fmt.Fprint(os.Stderr, usage)
		emit(os.Stdout, map[string]failure{"error": {"usage", "unknown command or wrong arguments"}})
		os.Exit(64)
	}
	if err != nil {
		f, code := classify(err)
		fmt.Fprintln(os.Stderr, "fridge:", err)
		emit(os.Stdout, map[string]failure{"error": f})
		os.Exit(code)
	}
	emit(os.Stdout, result)
}
