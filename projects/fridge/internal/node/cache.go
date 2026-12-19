package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	MaxChunk    = 64 << 20
	firstChunk  = 256 << 10
	steadyChunk = 16 << 20
)

var (
	ErrReplicaMismatch = errors.New("node: uploaded bytes do not match the library sha256")
	ErrSizeMismatch    = errors.New("node: member size differs from the task")
	ErrBadTask         = errors.New("node: task parameters are invalid")
)

var itemID = regexp.MustCompile(`^[0-9a-f]{32}$`)

type ResumeError struct {
	Ready int64
}

func (e *ResumeError) Error() string { return fmt.Sprintf("node: upload must resume at %d", e.Ready) }

type CacheAnswer struct {
	BytesReady int64  `json:"bytes_ready"`
	State      string `json:"state"`
}

type errorBody struct {
	Error struct {
		Code   string `json:"code"`
		Detail *int64 `json:"detail"`
	} `json:"error"`
}

func (c *Client) PutCache(ctx context.Context, item string, start, total int64, body io.Reader, n int64) (CacheAnswer, error) {
	if !itemID.MatchString(item) {
		return CacheAnswer{}, ErrBadTask
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, strings.TrimRight(c.Server, "/")+"/fridge/node/cache/"+url.PathEscape(item), body)
	if err != nil {
		return CacheAnswer{}, ErrUnavailable
	}
	req.ContentLength = n
	if n == 0 {
		req.Body = http.NoBody
		req.Header.Set("Content-Range", fmt.Sprintf("bytes */%d", total))
	} else {
		req.Header.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+n-1, total))
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.Token)
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{}
	}
	resp, err := hc.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return CacheAnswer{}, ctx.Err()
		}
		return CacheAnswer{}, ErrUnavailable
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 == 2 {
		var a CacheAnswer
		if json.Unmarshal(data, &a) != nil || a.BytesReady < 0 || a.BytesReady > total {
			return CacheAnswer{}, ErrResponse
		}
		return a, nil
	}
	var e errorBody
	json.Unmarshal(data, &e)
	switch {
	case resp.StatusCode == http.StatusConflict && e.Error.Code == "conflict" && e.Error.Detail != nil:
		if *e.Error.Detail < 0 || *e.Error.Detail > total {
			return CacheAnswer{}, ErrResponse
		}
		return CacheAnswer{}, &ResumeError{Ready: *e.Error.Detail}
	case resp.StatusCode == http.StatusConflict && e.Error.Code == "replica_mismatch":
		return CacheAnswer{}, ErrReplicaMismatch
	case resp.StatusCode == http.StatusConflict:
		return CacheAnswer{}, ErrConflict
	case resp.StatusCode == http.StatusUnauthorized, resp.StatusCode == http.StatusForbidden:
		return CacheAnswer{}, ErrUnauthorized
	case resp.StatusCode == http.StatusNotFound:
		return CacheAnswer{}, ErrNotFound
	case resp.StatusCode == http.StatusTooManyRequests:
		return CacheAnswer{}, ErrRateLimited
	case resp.StatusCode >= 500:
		return CacheAnswer{}, ErrUnavailable
	}
	return CacheAnswer{}, ErrResponse
}

type MemberStream func(ctx context.Context, w io.Writer) error

type Upload struct {
	Client   *Client
	Item     string
	Size     int64
	Chunk    int64
	Stream   MemberStream
	Attempts int
	Backoff  time.Duration
}

func (u Upload) Run(ctx context.Context) (CacheAnswer, error) {
	if u.Chunk <= 0 || u.Chunk > MaxChunk {
		u.Chunk = steadyChunk
	}
	if u.Attempts == 0 {
		u.Attempts = 6
	}
	if u.Backoff == 0 {
		u.Backoff = 2 * time.Second
	}
	if u.Size < 0 || !itemID.MatchString(u.Item) {
		return CacheAnswer{}, ErrBadTask
	}
	start, stalled := int64(0), 0
	for {
		ans, reached, err := u.from(ctx, start)
		if err == nil {
			return ans, nil
		}
		var resume *ResumeError
		switch {
		case errors.As(err, &resume):
			if resume.Ready == u.Size {
				return CacheAnswer{BytesReady: u.Size, State: "hot"}, nil
			}
			reached = resume.Ready
		case errors.Is(err, ErrUnavailable), errors.Is(err, ErrRateLimited):
			if werr := wait(ctx, u.Backoff); werr != nil {
				return CacheAnswer{}, werr
			}
		default:
			return CacheAnswer{}, err
		}
		if reached > start {
			stalled = 0
		} else if stalled++; stalled >= u.Attempts {
			return CacheAnswer{}, err
		}
		start = reached
	}
}

func (u Upload) from(ctx context.Context, start int64) (CacheAnswer, int64, error) {
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := u.Stream(sctx, pw)
		pw.CloseWithError(err)
		done <- err
	}()
	fail := func(err error) error {
		cancel()
		pr.CloseWithError(err)
		if serr := <-done; serr != nil && !errors.Is(serr, io.ErrClosedPipe) && !errors.Is(serr, err) && !errors.Is(serr, context.Canceled) {
			return serr
		}
		return err
	}
	if _, err := io.CopyN(io.Discard, pr, start); err != nil {
		return CacheAnswer{}, start, fail(sizeErr(err))
	}
	pos := start
	var ans CacheAnswer
	if u.Size == 0 {
		a, err := u.Client.PutCache(ctx, u.Item, 0, 0, nil, 0)
		if err != nil {
			return CacheAnswer{}, 0, fail(err)
		}
		ans = a
	}
	for pos < u.Size {
		n := min(max(firstChunk, pos), u.Chunk, u.Size-pos)
		a, err := u.Client.PutCache(ctx, u.Item, pos, u.Size, io.LimitReader(pr, n), n)
		if err != nil {
			return CacheAnswer{}, pos, fail(err)
		}
		pos += n
		if a.BytesReady != pos {
			return CacheAnswer{}, pos, fail(&ResumeError{Ready: a.BytesReady})
		}
		ans = a
	}
	var extra [1]byte
	n, err := pr.Read(extra[:])
	if n > 0 {
		return CacheAnswer{}, pos, fail(ErrSizeMismatch)
	}
	if !errors.Is(err, io.EOF) {
		return CacheAnswer{}, pos, fail(err)
	}
	if err := <-done; err != nil {
		return CacheAnswer{}, pos, err
	}
	return ans, pos, nil
}

func sizeErr(err error) error {
	if errors.Is(err, io.EOF) {
		return ErrSizeMismatch
	}
	return err
}
