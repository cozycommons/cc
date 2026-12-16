package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
	"github.com/cozycommons/cc/projects/fridge/internal/tables"
)

const usage = `fridge: encrypted cold storage for Cozy Fridge

  fridge key init           create this machine's owner identity
  fridge key show           report the identity and recipients
  fridge pack SRC ARCHIVE   compress (zstd) and, with an identity, seal SRC
  fridge unpack ARCHIVE DIR verify and restore an archive into DIR
  fridge inspect ARCHIVE    list members without restoring
  fridge sync               apply new catalog segments and snapshots
  fridge ls [NAMESPACE]     list frozen objects
  fridge find QUERY         full-text search names, purposes, tags and meta
  fridge stats              counts and sizes per kind and namespace
  fridge freeze SRC --ns NAMESPACE --name NAME [--class regenerable|cited|irreplaceable] [--purpose TEXT]
  fridge thaw REF DEST [--member PATH]
  fridge table put SRC --table TABLE --partition PART [--name NAME] [--purpose TEXT]
  fridge query SQL [--table TABLE]... [--limit N]

Every command prints one JSON document and never prompts.
Env: FRIDGE_HOME (default ~/.fridge), FRIDGE_IDENTITY, FRIDGE_RECIPIENTS,
FRIDGE_FREEZER (local freezer directory), FRIDGE_HOST, FRIDGE_DUCKDB.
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
	{errNoFreezer, "no_freezer", 2},
	{freezer.ErrUnknownRef, "not_found", 2},
	{freezer.ErrNoMember, "not_found", 2},
	{remote.ErrNotFound, "not_found", 2},
	{freezer.ErrMismatch, "integrity", 3},
	{freezer.ErrChanged, "integrity", 3},
	{catalog.ErrBadSegment, "integrity", 3},
	{remote.ErrBadPath, "unsafe_path", 3},
	{freezer.ErrConflict, "conflict", 5},
	{remote.ErrUploadLimit, "upload_limit", 6},
	{tables.ErrDuckDBMissing, "duckdb_missing", 6},
	{tables.ErrQuery, "query_failed", 1},
	{tables.ErrNoTables, "not_found", 2},
	{freezer.ErrBadName, "bad_name", 64},
	{tables.ErrNotReadOnly, "read_only", 64},
	{tables.ErrUnsupportedInput, "unsupported_input", 64},
	{tables.ErrBadRow, "bad_input", 64},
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
	home       string
	identity   string
	recipients string
}

var errNoFreezer = errors.New("FRIDGE_FREEZER is not set")

func openFreezer(p paths) (*freezer.Freezer, error) {
	root := os.Getenv("FRIDGE_FREEZER")
	if root == "" {
		return nil, errNoFreezer
	}
	k, err := keys.Load(p.identity, p.recipients)
	if err != nil {
		return nil, err
	}
	host := os.Getenv("FRIDGE_HOST")
	if host == "" {
		host, _ = os.Hostname()
	}
	return freezer.Open(remote.Local{Root: root}, k, p.home, host)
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

func withFreezer(p paths, fn func(*freezer.Freezer) (any, error)) (any, error) {
	f, err := openFreezer(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return fn(f)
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
	p := paths{home, filepath.Join(home, "identity.txt"), filepath.Join(home, "recipients.txt")}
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
	return runFreezer(p, args)
}

func runFreezer(p paths, args []string) (any, error) {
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
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			objs, err := f.Catalog.List(ns)
			if err != nil {
				return nil, err
			}
			return map[string]any{"objects": summaries(objs)}, nil
		})
	case "find":
		a, err := parseArgs(args[1:], "limit")
		if err != nil || len(a.pos) != 1 {
			return nil, errUsage
		}
		limit, err := strconv.Atoi(a.one("limit", "100"))
		if err != nil || limit <= 0 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			objs, err := f.Catalog.Find(a.pos[0], limit)
			if err != nil {
				return nil, err
			}
			return map[string]any{"objects": summaries(objs)}, nil
		})
	case "stats":
		if len(args) != 1 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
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
		a, err := parseArgs(args[1:], "ns", "name", "class", "purpose")
		if err != nil || len(a.pos) != 1 || a.one("ns", "") == "" || a.one("name", "") == "" {
			return nil, errUsage
		}
		opts := freezer.FreezeOptions{Namespace: a.one("ns", ""), Name: a.one("name", ""), Class: a.one("class", "cited"), Purpose: a.one("purpose", "")}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) { return f.Freeze(ctx, a.pos[0], opts) })
	case "thaw":
		a, err := parseArgs(args[1:], "member")
		if err != nil || len(a.pos) != 2 {
			return nil, errUsage
		}
		return withFreezer(p, func(f *freezer.Freezer) (any, error) {
			if m := a.one("member", ""); m != "" {
				return f.ThawMember(ctx, a.pos[0], m, a.pos[1])
			}
			return f.Thaw(ctx, a.pos[0], a.pos[1])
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

func summaries(objs []catalog.Object) []freezer.Summary {
	out := make([]freezer.Summary, len(objs))
	for i, o := range objs {
		out[i] = freezer.Summarize("", o)
	}
	return out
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
