package freezer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

const (
	AccessDir     = CatalogDir + "/access"
	accessHour    = "20060102T15"
	accessSettles = time.Minute
	threadEnv     = "T3CODE_THREAD_ID"
)

const (
	ViaThaw   = "thaw"
	ViaMember = "member"
	ViaQuery  = "query"
	ViaServe  = "serve"
)

type Access struct {
	At     string `json:"at"`
	Host   string `json:"host"`
	By     string `json:"by,omitempty"`
	Via    string `json:"via"`
	Object string `json:"object"`
	Member string `json:"member,omitempty"`
	Bytes  int64  `json:"bytes"`
}

func (f *Freezer) accessPath(parts ...string) string {
	return filepath.Join(append([]string{f.Home, "access"}, parts...)...)
}

func (f *Freezer) recordAccess(events ...Access) error {
	if len(events) == 0 {
		return nil
	}
	now := f.Now()
	var b bytes.Buffer
	for _, a := range events {
		a.At, a.Host, a.By = ISOTime(now), f.Host, os.Getenv(threadEnv)
		raw, err := json.Marshal(a)
		if err != nil {
			return err
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	if err := os.MkdirAll(f.accessPath("pending"), 0o700); err != nil {
		return err
	}
	name := now.UTC().Format(accessHour) + "-" + f.Host + ".jsonl"
	out, err := os.OpenFile(f.accessPath("pending", name), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	_, err = out.Write(b.Bytes())
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return err
}

func (f *Freezer) NoteAccess(events ...Access) {
	if err := f.recordAccess(events...); err != nil {
		fmt.Fprintln(os.Stderr, "fridge: access log:", err)
	}
}

func accessFiles(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".jsonl") {
			out = append(out, e.Name())
		}
	}
	return out, nil
}

func (f *Freezer) pushAccess(ctx context.Context) error {
	names, err := accessFiles(f.accessPath("pending"))
	if err != nil {
		return err
	}
	for _, name := range names {
		stamp, _, _ := strings.Cut(name, "-")
		hour, err := time.Parse(accessHour, stamp)
		if err != nil || f.Now().Before(hour.Add(time.Hour+accessSettles)) {
			continue
		}
		if f.Keys == nil {
			return keys.ErrNoIdentity
		}
		local := f.accessPath("pending", name)
		if _, err := f.Remote.Stat(ctx, AccessDir+"/"+name); errors.Is(err, remote.ErrNotFound) {
			body, err := os.ReadFile(local)
			if err != nil {
				return err
			}
			sealed, err := f.Keys.Seal(body)
			if err != nil {
				return err
			}
			if err := f.uploadBytes(ctx, AccessDir+"/"+name, sealed); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		if err := os.Rename(local, f.accessPath(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func (f *Freezer) pullAccess(ctx context.Context, listed []string) error {
	have, err := accessFiles(f.accessPath())
	if err != nil {
		return err
	}
	pending, err := accessFiles(f.accessPath("pending"))
	if err != nil {
		return err
	}
	known := map[string]bool{}
	for _, n := range append(have, pending...) {
		known[n] = true
	}
	var missing []string
	for _, n := range listed {
		if strings.HasSuffix(n, ".jsonl") && !known[n] {
			missing = append(missing, n)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	if err := os.MkdirAll(f.accessPath(), 0o700); err != nil {
		return err
	}
	return f.fetchInOrder(ctx, AccessDir, missing, func(name string, raw []byte) error {
		body, err := keys.OpenMaybe(raw, f.Keys)
		if err != nil {
			return fmt.Errorf("access log %s: %w", name, err)
		}
		tmp, err := os.CreateTemp(f.accessPath(), "pull-*")
		if err != nil {
			return err
		}
		defer os.Remove(tmp.Name())
		_, err = tmp.Write(body)
		if cerr := tmp.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
		return os.Rename(tmp.Name(), f.accessPath(name))
	})
}

func (f *Freezer) accesses() ([]Access, error) {
	var out []Access
	for _, dir := range []string{f.accessPath(), f.accessPath("pending")} {
		names, err := accessFiles(dir)
		if err != nil {
			return nil, err
		}
		for _, name := range names {
			raw, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				return nil, err
			}
			for _, line := range bytes.Split(raw, []byte("\n")) {
				var a Access
				if len(line) > 0 && json.Unmarshal(line, &a) == nil {
					out = append(out, a)
				}
			}
		}
	}
	return out, nil
}

type Usage struct {
	ID         string   `json:"id"`
	Namespace  string   `json:"namespace"`
	Name       string   `json:"name"`
	Unpacked   int64    `json:"unpacked"`
	CreatedAt  string   `json:"created_at"`
	Accesses   int      `json:"accesses"`
	BytesRead  int64    `json:"bytes_read"`
	LastAccess *string  `json:"last_access"`
	LastBy     string   `json:"last_by,omitempty"`
	Hosts      []string `json:"hosts"`
}

type UsageReport struct {
	LogSince *string `json:"log_since"`
	Bytes    int64   `json:"unpacked_total"`
	Objects  []Usage `json:"objects"`
}

func (f *Freezer) Usage(namespace string, unusedDays int) (*UsageReport, error) {
	objects, err := f.Catalog.List(namespace)
	if err != nil {
		return nil, err
	}
	events, err := f.accesses()
	if err != nil {
		return nil, err
	}
	report := &UsageReport{Objects: []Usage{}}
	byObject := map[string][]Access{}
	for _, a := range events {
		if report.LogSince == nil || a.At < *report.LogSince {
			at := a.At
			report.LogSince = &at
		}
		byObject[a.Object] = append(byObject[a.Object], a)
	}
	cutoff := ISOTime(f.Now().AddDate(0, 0, -unusedDays))
	for _, o := range objects {
		u := Usage{ID: o.ID, Namespace: o.Namespace, Name: o.Name, Unpacked: o.Unpacked, CreatedAt: o.CreatedAt, Hosts: []string{}}
		hosts := map[string]bool{}
		touched := o.CreatedAt
		for _, a := range byObject[o.ID] {
			u.Accesses++
			u.BytesRead += a.Bytes
			if !hosts[a.Host] {
				hosts[a.Host] = true
				u.Hosts = append(u.Hosts, a.Host)
			}
			if u.LastAccess == nil || a.At > *u.LastAccess {
				at := a.At
				u.LastAccess, u.LastBy = &at, a.By
			}
			if a.At > touched {
				touched = a.At
			}
		}
		if unusedDays > 0 && touched >= cutoff {
			continue
		}
		sort.Strings(u.Hosts)
		report.Bytes += u.Unpacked
		report.Objects = append(report.Objects, u)
	}
	sort.SliceStable(report.Objects, func(i, j int) bool { return report.Objects[i].Unpacked > report.Objects[j].Unpacked })
	return report, nil
}
