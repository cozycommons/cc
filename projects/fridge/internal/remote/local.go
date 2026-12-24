package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

type Local struct {
	Root string
}

type localObject struct {
	*os.File
	size int64
}

func (o localObject) Size() int64 { return o.size }

func (l Local) resolve(rel string) (string, error) {
	clean := path.Clean("/" + filepath.ToSlash(rel))
	if clean == "/" || strings.Contains(rel, "..") {
		return "", ErrBadPath
	}
	return filepath.Join(l.Root, filepath.FromSlash(clean[1:])), nil
}

func (l Local) Put(ctx context.Context, rel string, r io.Reader, size int64) (Info, error) {
	dst, err := l.resolve(rel)
	if err != nil {
		return Info{}, err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return Info{}, err
	}
	tmp := dst + ".part"
	f, err := os.Create(tmp)
	if err != nil {
		return Info{}, err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), r)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && size >= 0 && n != size {
		err = io.ErrUnexpectedEOF
	}
	if err != nil {
		os.Remove(tmp)
		return Info{}, err
	}
	if err := os.Rename(tmp, dst); err != nil {
		return Info{}, err
	}
	return Info{Path: rel, Size: n, SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}

func (l Local) Open(ctx context.Context, rel string) (Object, error) {
	p, err := l.resolve(rel)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(p)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	return localObject{f, st.Size()}, nil
}

func (l Local) Stat(ctx context.Context, rel string) (Info, error) {
	o, err := l.Open(ctx, rel)
	if err != nil {
		return Info{}, err
	}
	defer o.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.NewSectionReader(o, 0, o.Size())); err != nil {
		return Info{}, err
	}
	return Info{Path: rel, Size: o.Size(), SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}

func (l Local) DeleteVerified(ctx context.Context, rel string, size int64, sha string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	info, err := l.Stat(ctx, rel)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if info.Size != size || info.SHA256 != sha {
		return false, ErrIntegrity
	}
	p, err := l.resolve(rel)
	if err != nil {
		return false, err
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	err = os.Remove(p)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func (l Local) List(ctx context.Context, prefix string) ([]Info, error) {
	base, err := l.resolve(prefix)
	if err != nil {
		return nil, err
	}
	var out []Info
	err = filepath.WalkDir(base, func(p string, d fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) {
			return fs.SkipAll
		}
		if err != nil || d.IsDir() || strings.HasSuffix(p, ".part") {
			return err
		}
		st, err := d.Info()
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(l.Root, p)
		if err != nil {
			return err
		}
		out = append(out, Info{Path: filepath.ToSlash(rel), Size: st.Size()})
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, err
}
