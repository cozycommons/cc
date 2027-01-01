package freezer

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

const TablePartKind = "table_part"

type VerifyOptions struct {
	Ref   string
	Full  bool
	Limit int
	Code  func(error) string
}

type VerifyResult struct {
	ID              string `json:"id"`
	Namespace       string `json:"namespace"`
	Name            string `json:"name"`
	OK              bool   `json:"ok"`
	MembersVerified int    `json:"members_verified"`
	BytesVerified   int64  `json:"bytes_verified"`
	ErrorCode       string `json:"error_code,omitempty"`
}

type VerifyReport struct {
	Checked int            `json:"checked"`
	OK      int            `json:"ok"`
	Failed  int            `json:"failed"`
	Full    bool           `json:"full"`
	Results []VerifyResult `json:"results"`
}

func defaultVerifyCode(err error) string {
	switch {
	case errors.Is(err, keys.ErrNoIdentity), errors.Is(err, archive.ErrNeedsKey):
		return "no_identity"
	case errors.Is(err, keys.ErrNotRecipient):
		return "not_recipient"
	case errors.Is(err, remote.ErrNotFound):
		return "not_found"
	case errors.Is(err, remote.ErrBadPath), errors.Is(err, archive.ErrPathEscape):
		return "unsafe_path"
	case errors.Is(err, archive.ErrNotArchive):
		return "not_archive"
	case errors.Is(err, archive.ErrNeedsDict):
		return "needs_dictionary"
	case errors.Is(err, archive.ErrAuth),
		errors.Is(err, archive.ErrTruncated),
		errors.Is(err, archive.ErrChecksum),
		errors.Is(err, archive.ErrKeyHeader),
		errors.Is(err, archive.ErrIndex),
		errors.Is(err, archive.ErrBadLength),
		errors.Is(err, archive.ErrLayout),
		errors.Is(err, ErrMismatch),
		errors.Is(err, catalog.ErrBadSegment):
		return "integrity"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	default:
		return "failed"
	}
}

func (f *Freezer) Verify(ctx context.Context, opts VerifyOptions) (*VerifyReport, error) {
	var objs []catalog.Object
	if opts.Ref != "" {
		o, err := f.Resolve(opts.Ref)
		if err != nil {
			return nil, err
		}
		objs = []catalog.Object{*o}
	} else {
		var err error
		objs, err = f.Catalog.List("")
		if err != nil {
			return nil, err
		}
		if opts.Limit > 0 && len(objs) > opts.Limit {
			objs = objs[:opts.Limit]
		}
	}

	codeFn := opts.Code
	if codeFn == nil {
		codeFn = defaultVerifyCode
	}

	report := &VerifyReport{
		Full:    opts.Full,
		Results: make([]VerifyResult, 0, len(objs)),
	}
	for i := range objs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		res := f.verifyObject(ctx, &objs[i], opts.Full, codeFn)
		report.Results = append(report.Results, res)
		report.Checked++
		if res.OK {
			report.OK++
		} else {
			report.Failed++
		}
	}
	return report, nil
}

func (f *Freezer) verifyObject(ctx context.Context, o *catalog.Object, full bool, codeFn func(error) string) VerifyResult {
	res := VerifyResult{
		ID:        o.ID,
		Namespace: o.Namespace,
		Name:      o.Name,
	}
	if !full {
		info, err := f.Remote.Stat(ctx, o.RemotePath)
		if err != nil {
			res.ErrorCode = codeFn(err)
			return res
		}
		if info.Size != o.Packed {
			res.ErrorCode = codeFn(fmt.Errorf("%w: %s holds %d bytes, catalog says %d", ErrMismatch, o.RemotePath, info.Size, o.Packed))
			return res
		}
		if info.SHA256 != "" && o.SHA256 != "" && info.SHA256 != o.SHA256 {
			res.ErrorCode = codeFn(fmt.Errorf("%w: %s sha256 mismatch", ErrMismatch, o.RemotePath))
			return res
		}
		res.OK = true
		res.BytesVerified = info.Size
		return res
	}

	members, nbytes, err := f.verifyObjectFull(ctx, o)
	res.MembersVerified = members
	res.BytesVerified = nbytes
	if err != nil {
		res.ErrorCode = codeFn(err)
		return res
	}
	res.OK = true
	return res
}

func (f *Freezer) downloadRaw(ctx context.Context, rel, dst string, wantSize int64) (string, error) {
	obj, err := f.Remote.Open(ctx, rel)
	if err != nil {
		return "", err
	}
	defer obj.Close()
	if obj.Size() != wantSize {
		return "", fmt.Errorf("%w: %s holds %d bytes, catalog says %d", ErrMismatch, rel, obj.Size(), wantSize)
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	bufLen := int64(copyBufferSize)
	if wantSize > 0 && wantSize < bufLen {
		bufLen = wantSize
	}
	if bufLen < 4096 {
		bufLen = 4096
	}
	h := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(out, h), io.NewSectionReader(obj, 0, wantSize), make([]byte, bufLen))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && n != wantSize {
		err = fmt.Errorf("%w: %s read %d of %d bytes", ErrMismatch, rel, n, wantSize)
	}
	if err != nil {
		os.Remove(dst)
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (f *Freezer) verifyObjectFull(ctx context.Context, o *catalog.Object) (int, int64, error) {
	dir, done, err := f.TempDir()
	if err != nil {
		return 0, 0, err
	}
	defer done()
	local := filepath.Join(dir, "object.bin")
	fileSHA, err := f.downloadRaw(ctx, o.RemotePath, local, o.Packed)
	if err != nil {
		return 0, 0, objectErr(o, err)
	}

	switch o.Kind {
	case PayloadKind:
		return f.verifyArchiveFull(ctx, o, local, fileSHA)
	case TablePartKind:
		return f.verifyBlobFull(o, local, fileSHA, tablePartExpectsSealed(o))
	case DictKind:
		return f.verifyBlobFull(o, local, fileSHA, false)
	default:
		if o.SHA256 != "" && fileSHA != o.SHA256 {
			return 0, 0, objectErr(o, fmt.Errorf("%w: sha256 mismatch", ErrMismatch))
		}
		return 0, o.Packed, nil
	}
}

func (f *Freezer) verifyArchiveFull(ctx context.Context, o *catalog.Object, local, fileSHA string) (int, int64, error) {
	in, err := os.Open(local)
	if err != nil {
		return 0, 0, err
	}
	defer in.Close()

	a, err := f.openVerified(o, in, o.Packed)
	if err != nil {
		return 0, 0, objectErr(o, err)
	}

	if o.DictID != nil && a.DictID != nil && *o.DictID != *a.DictID {
		return 0, 0, objectErr(o, fmt.Errorf("%w: archive dict_id differs from catalog", ErrMismatch))
	}
	dictID := a.DictID
	if dictID == nil {
		dictID = o.DictID
	}
	dict, err := f.Dictionary(ctx, dictID)
	if err != nil {
		return 0, 0, objectErr(o, err)
	}

	catMembers, err := f.Catalog.Members(o.ID)
	if err != nil {
		return 0, 0, err
	}
	if len(catMembers) > 0 {
		if len(catMembers) != len(a.Members) {
			return 0, 0, objectErr(o, fmt.Errorf("%w: archive holds %d members, catalog says %d", ErrMismatch, len(a.Members), len(catMembers)))
		}
		byPath := make(map[string]catalog.Member, len(catMembers))
		for _, cm := range catMembers {
			byPath[cm.Path] = cm
		}
		for _, m := range a.Members {
			cm, ok := byPath[m.Path]
			if !ok || !sameMember(cm, m) {
				return 0, 0, objectErr(o, fmt.Errorf("%w: archive index entry for %s differs from the catalog", ErrMismatch, m.Path))
			}
		}
	}

	layouts, err := f.Catalog.Layouts(o.ID)
	if err != nil {
		return 0, 0, err
	}

	membersVerified := 0
	var bytesVerified int64
	for _, m := range a.Members {
		if err := ctx.Err(); err != nil {
			return membersVerified, bytesVerified, err
		}
		sealedHash := sha256.New()
		section := io.TeeReader(io.NewSectionReader(in, int64(m.Offset), int64(m.Packed)), sealedHash)
		src := bufio.NewReaderSize(section, 1<<20)
		if err := a.DecodeFrom(src, m, io.Discard, dict); err != nil {
			if !a.Sealed && !errors.Is(err, archive.ErrChecksum) && !errors.Is(err, archive.ErrNeedsDict) && !errors.Is(err, archive.ErrNeedsKey) {
				err = fmt.Errorf("%w: %s: %v", archive.ErrChecksum, m.Path, err)
			}
			return membersVerified, bytesVerified, objectErr(o, err)
		}
		if a.Sealed {
			if l, ok := layouts[m.Path]; ok {
				if err := l.Check(); err != nil {
					return membersVerified, bytesVerified, objectErr(o, err)
				}
				if hex.EncodeToString(sealedHash.Sum(nil)) != l.SealedSHA256 {
					return membersVerified, bytesVerified, objectErr(o, fmt.Errorf("%w: sealed bytes of %s differ from the catalog's sealed sha256", ErrMismatch, m.Path))
				}
				// Reordered runs pass Check but send range reads to the wrong offsets.
				if (l.Runs == nil) != (m.Runs == nil) || !slices.Equal(l.Runs, m.Runs) {
					return membersVerified, bytesVerified, objectErr(o, fmt.Errorf("%w: block sizes of %s differ from the archive index", ErrMismatch, m.Path))
				}
			}
		}
		membersVerified++
		bytesVerified += int64(m.Size)
	}

	if o.SHA256 != "" && fileSHA != o.SHA256 {
		return membersVerified, bytesVerified, objectErr(o, fmt.Errorf("%w: archive sha256 mismatch", ErrMismatch))
	}
	return membersVerified, bytesVerified, nil
}

func tablePartExpectsSealed(o *catalog.Object) bool {
	var meta struct {
		Fridge struct {
			Sealed string `json:"sealed"`
		} `json:"fridge"`
	}
	return len(o.Meta) > 0 && json.Unmarshal(o.Meta, &meta) == nil && meta.Fridge.Sealed == "age"
}

func (f *Freezer) verifyBlobFull(o *catalog.Object, local, fileSHA string, expectSealed bool) (int, int64, error) {
	in, err := os.Open(local)
	if err != nil {
		return 0, 0, err
	}
	defer in.Close()

	if expectSealed {
		head := make([]byte, 32)
		n, rerr := in.ReadAt(head, 0)
		if rerr != nil && !errors.Is(rerr, io.EOF) {
			return 0, 0, objectErr(o, rerr)
		}
		if !keys.IsSealed(head[:n]) {
			return 0, 0, objectErr(o, fmt.Errorf("%w: expected age-sealed payload", ErrMismatch))
		}
	}

	plain, err := keys.OpenReaderMaybe(in, f.Keys)
	if err != nil {
		if errors.Is(err, keys.ErrNoIdentity) || errors.Is(err, keys.ErrNotRecipient) {
			return 0, 0, objectErr(o, err)
		}
		return 0, 0, objectErr(o, fmt.Errorf("%w: %v", ErrMismatch, err))
	}

	h := sha256.New()
	n, err := io.CopyBuffer(h, plain, make([]byte, 1<<20))
	if err != nil {
		return 0, 0, objectErr(o, fmt.Errorf("%w: %v", ErrMismatch, err))
	}
	if o.ContentSHA256 != "" && hex.EncodeToString(h.Sum(nil)) != o.ContentSHA256 {
		return 0, 0, objectErr(o, fmt.Errorf("%w: content sha256 mismatch", ErrMismatch))
	}
	if o.SHA256 != "" && fileSHA != o.SHA256 {
		return 0, 0, objectErr(o, fmt.Errorf("%w: sha256 mismatch", ErrMismatch))
	}
	return 0, n, nil
}
