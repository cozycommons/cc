package freezer

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

type PruneOptions struct {
	Namespace string
	Apply     bool
	GCGrace   time.Duration
	Code      func(error) string
}

type PruneError struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

type PruneResult struct {
	Applied        bool         `json:"applied"`
	Count          int          `json:"count"`
	Bytes          int64        `json:"bytes"`
	ExpiredBytes   int64        `json:"expired_bytes"`
	ReclaimedBytes int64        `json:"reclaimed_bytes"`
	PendingBytes   int64        `json:"pending_bytes"`
	Objects        []Summary    `json:"objects"`
	Segment        string       `json:"segment,omitempty"`
	Errors         []PruneError `json:"errors,omitempty"`
}

func (f *Freezer) Prune(ctx context.Context, opts PruneOptions) (*PruneResult, error) {
	if opts.Namespace != "" && !Namespace.MatchString(opts.Namespace) {
		return nil, ErrBadName
	}
	if opts.GCGrace < 0 {
		return nil, ErrBadTTL
	}
	if _, err := f.Sync(ctx); err != nil {
		return nil, err
	}
	objs, err := f.Catalog.Expiring(opts.Namespace)
	if err != nil {
		return nil, err
	}
	now := f.Now().UTC()
	res := &PruneResult{Applied: opts.Apply, Objects: []Summary{}}
	var deletes []catalog.Record
	for _, o := range objs {
		if _, expired := o.ExpiredAt(now); !expired {
			continue
		}
		s := Summarize("expired", o)
		s.RemotePath, s.SHA256 = "", ""
		if opts.Apply {
			s.Status = "pruned"
			deletes = append(deletes, catalog.Record{
				Op: "delete", ID: o.ID, Namespace: o.Namespace, SHA256: o.SHA256,
				RemotePath: o.RemotePath, Packed: o.Packed, ExpiresAt: s.ExpiresAt,
				DeletedAt: now.Format(time.RFC3339Nano), EligibleAt: now.Add(opts.GCGrace).Format(time.RFC3339Nano),
			})
		}
		res.Objects = append(res.Objects, s)
		res.ExpiredBytes += o.Packed
	}
	res.Count = len(res.Objects)
	res.Bytes = res.ExpiredBytes
	deleter, ok := f.Remote.(remote.Deleter)
	if len(deletes) > 0 {
		if !ok {
			return nil, ErrDeleteUnsupported
		}
		res.Segment, err = f.WriteSegment(ctx, deletes)
		if err != nil {
			return nil, err
		}
	}
	pending, err := f.Catalog.PendingGC()
	if err != nil {
		return nil, err
	}
	if opts.Namespace != "" {
		pending = slices.DeleteFunc(pending, func(g catalog.Garbage) bool {
			return g.Namespace != opts.Namespace && !strings.HasPrefix(g.Namespace, opts.Namespace+"/")
		})
	}
	for _, g := range pending {
		res.PendingBytes += g.Packed
	}
	if !opts.Apply {
		return res, nil
	}
	var failures []error
	for _, g := range pending {
		if err := ctx.Err(); err != nil {
			return res, errors.Join(append(failures, err)...)
		}
		if !ok {
			return nil, ErrDeleteUnsupported
		}
		eligible, err := time.Parse(time.RFC3339Nano, g.EligibleAt)
		if err != nil || !catalog.SealedPayload(g.RemotePath, g.SHA256) || g.Packed <= 0 {
			return nil, catalog.ErrBadSegment
		}
		if eligible.After(now) {
			continue
		}
		published, err := f.Catalog.PublishedPath(g.RemotePath)
		if err != nil {
			return nil, err
		}
		if published {
			continue
		}
		refs, err := f.Catalog.CountRemotePath(g.RemotePath)
		if err != nil {
			return nil, err
		}
		var removed bool
		if refs == 0 {
			removed, err = deleter.DeleteVerified(ctx, g.RemotePath, g.Packed, g.SHA256)
		}
		if err != nil {
			message := err.Error()
			if opts.Code != nil {
				message = opts.Code(err)
			}
			res.Errors = append(res.Errors, PruneError{ID: g.ID, Error: message})
			failures = append(failures, fmt.Errorf("delete %s: %w", g.ID, err))
		} else {
			if removed {
				res.ReclaimedBytes += g.Packed
			}
			res.PendingBytes -= g.Packed
		}
		if saveErr := f.Catalog.FinishGC(g.RemotePath, err); saveErr != nil {
			return res, errors.Join(err, saveErr)
		}
	}
	return res, errors.Join(failures...)
}
