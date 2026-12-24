package remote

import (
	"context"
	"errors"
	"io"
)

var (
	ErrIntegrity   = errors.New("remote: stored size or sha256 mismatch")
	ErrNotFound    = errors.New("remote: not found")
	ErrUploadLimit = errors.New("remote: upload limit reached")
	ErrBadPath     = errors.New("remote: path escapes the freezer")
)

type Info struct {
	Path   string
	Size   int64
	SHA256 string
}

type Object interface {
	io.ReaderAt
	io.Closer
	Size() int64
}

type Streamer interface {
	Stream(ctx context.Context, off, length int64) io.ReadCloser
}

type Locator interface {
	ObjectID(obj Object) string
	OpenID(ctx context.Context, id string, size int64) Object
	Scope() string
}

type Remote interface {
	Put(ctx context.Context, rel string, r io.Reader, size int64) (Info, error)
	Open(ctx context.Context, rel string) (Object, error)
	Stat(ctx context.Context, rel string) (Info, error)
	List(ctx context.Context, prefix string) ([]Info, error)
}

type Deleter interface {
	DeleteVerified(ctx context.Context, rel string, size int64, sha256 string) (removed bool, err error)
}
