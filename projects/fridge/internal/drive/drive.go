package drive

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/remote"
	"golang.org/x/oauth2"
)

const (
	DefaultAPI   = "https://www.googleapis.com"
	DefaultRoot  = "coldstore"
	folderMime   = "application/vnd.google-apps.folder"
	fileFields   = "id,name,mimeType,size,sha256Checksum,md5Checksum"
	defaultChunk = 8 << 20
)

var (
	ErrUnauthorized = errors.New("drive: credentials rejected")
	ErrUnavailable  = errors.New("drive: service unavailable")
	ErrIntegrity    = errors.New("drive: stored size or checksum mismatch")
	ErrAmbiguous    = errors.New("drive: multiple files match the requested path")
	ErrResponse     = errors.New("drive: unexpected response")
	ErrQuota        = errors.New("drive: download quota used up")
)

type Options struct {
	API          string
	HTTP         *http.Client
	Root         string
	RootFolderID string
	Interval     time.Duration
	RetryBase    time.Duration
	Retries      int
	ChunkSize    int
}

type Drive struct {
	opts    Options
	limit   limiter
	mu      sync.Mutex
	folders map[string][]string
}

type file struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	MimeType       string `json:"mimeType"`
	Size           string `json:"size"`
	SHA256Checksum string `json:"sha256Checksum"`
	MD5Checksum    string `json:"md5Checksum"`
}

func (f file) size() int64 {
	n, _ := strconv.ParseInt(f.Size, 10, 64)
	return n
}

func New(opts Options) *Drive {
	if opts.API == "" {
		opts.API = DefaultAPI
	}
	if opts.HTTP == nil {
		opts.HTTP = http.DefaultClient
	}
	if opts.Root == "" && opts.RootFolderID == "" {
		opts.Root = DefaultRoot
	}
	if opts.Interval == 0 {
		opts.Interval = 125 * time.Millisecond
	}
	if opts.RetryBase == 0 {
		opts.RetryBase = time.Second
	}
	if opts.Retries == 0 {
		opts.Retries = 5
	}
	if opts.ChunkSize <= 0 {
		opts.ChunkSize = defaultChunk
	}
	opts.API = strings.TrimRight(opts.API, "/")
	return &Drive{opts: opts, limit: limiter{every: opts.Interval}, folders: map[string][]string{}}
}

type limiter struct {
	mu    sync.Mutex
	next  time.Time
	every time.Duration
}

func (l *limiter) wait(ctx context.Context) error {
	l.mu.Lock()
	now := time.Now()
	at := l.next
	if at.Before(now) {
		at = now
	}
	l.next = at.Add(l.every)
	l.mu.Unlock()
	return sleep(ctx, time.Until(at))
}

func sleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

type apiError struct {
	Error struct {
		Message string `json:"message"`
		Errors  []struct {
			Reason  string `json:"reason"`
			Message string `json:"message"`
		} `json:"errors"`
	} `json:"error"`
}

type verdict int

const (
	verdictFail verdict = iota
	verdictRetry
	verdictRetryUpload
)

func classify(resp *http.Response) (verdict, error) {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var ae apiError
	json.Unmarshal(body, &ae)
	reasons := map[string]bool{}
	for _, e := range ae.Error.Errors {
		reasons[e.Reason] = true
	}
	message := strings.ToLower(ae.Error.Message)
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return verdictFail, remote.ErrNotFound
	case resp.StatusCode == http.StatusUnauthorized:
		return verdictFail, ErrUnauthorized
	case reasons["uploadLimitExceeded"], reasons["quotaExceeded"] && strings.Contains(message, "upload limit"):
		return verdictFail, remote.ErrUploadLimit
	case reasons["userRateLimitExceeded"]:
		return verdictRetryUpload, remote.ErrUploadLimit
	case resp.StatusCode == http.StatusTooManyRequests, reasons["rateLimitExceeded"], resp.StatusCode >= 500:
		return verdictRetry, ErrUnavailable
	case reasons["downloadQuotaExceeded"], reasons["quotaExceeded"], reasons["dailyLimitExceeded"]:
		return verdictFail, ErrQuota
	case resp.StatusCode == http.StatusForbidden:
		return verdictFail, ErrUnauthorized
	}
	return verdictFail, fmt.Errorf("%w: status %d", ErrResponse, resp.StatusCode)
}

const maxRetryDelay = 2 * time.Minute

func retryAfter(raw string, now time.Time) time.Duration {
	raw = strings.TrimSpace(raw)
	if sec, err := strconv.ParseUint(raw, 10, 64); err == nil || errors.Is(err, strconv.ErrRange) {
		const maxSec = uint64(maxRetryDelay / time.Second)
		if sec >= maxSec {
			return maxRetryDelay
		}
		return time.Duration(sec) * time.Second
	}
	if date, err := http.ParseTime(raw); err == nil {
		return min(maxRetryDelay, max(0, date.Sub(now)))
	}
	return 0
}

func (d *Drive) do(ctx context.Context, build func() (*http.Request, error), ok ...int) (*http.Response, error) {
	var last error
	var retry time.Duration
	backoff := min(maxRetryDelay, max(0, d.opts.RetryBase))
	for attempt := 0; attempt <= d.opts.Retries; attempt++ {
		if attempt > 0 {
			jitter := rand.N(max(time.Nanosecond, backoff/5))
			delay := min(maxRetryDelay, max(retry, backoff)+jitter)
			backoff = min(maxRetryDelay, 2*backoff)
			retry = 0
			if err := sleep(ctx, delay); err != nil {
				return nil, err
			}
		}
		if err := d.limit.wait(ctx); err != nil {
			return nil, err
		}
		req, err := build()
		if err != nil {
			return nil, err
		}
		resp, err := d.opts.HTTP.Do(req.WithContext(ctx))
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			var re *oauth2.RetrieveError
			if errors.As(err, &re) {
				return nil, ErrUnauthorized
			}
			last = ErrUnavailable
			continue
		}
		if resp.StatusCode/100 == 2 || containsCode(ok, resp.StatusCode) {
			return resp, nil
		}
		retry = retryAfter(resp.Header.Get("Retry-After"), time.Now())
		v, err := classify(resp)
		resp.Body.Close()
		if v == verdictFail {
			return nil, err
		}
		last = err
	}
	return nil, last
}

func containsCode(codes []int, c int) bool {
	for _, x := range codes {
		if x == c {
			return true
		}
	}
	return false
}

func (d *Drive) getJSON(ctx context.Context, u string, v any) error {
	resp, err := d.do(ctx, func() (*http.Request, error) { return http.NewRequest(http.MethodGet, u, nil) })
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(v); err != nil {
		return ErrResponse
	}
	return nil
}

func escape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(s)
}

func (d *Drive) query(ctx context.Context, q string, each func(file)) error {
	token := ""
	for {
		v := url.Values{}
		v.Set("q", q)
		v.Set("fields", "nextPageToken,files("+fileFields+")")
		v.Set("pageSize", "1000")
		v.Set("spaces", "drive")
		if token != "" {
			v.Set("pageToken", token)
		}
		var page struct {
			NextPageToken string `json:"nextPageToken"`
			Files         []file `json:"files"`
		}
		if err := d.getJSON(ctx, d.opts.API+"/drive/v3/files?"+v.Encode(), &page); err != nil {
			return err
		}
		for _, f := range page.Files {
			each(f)
		}
		if page.NextPageToken == "" {
			return nil
		}
		token = page.NextPageToken
	}
}

func (d *Drive) named(ctx context.Context, parents []string, name string) ([]file, error) {
	var found []file
	for _, parent := range parents {
		q := fmt.Sprintf("name = '%s' and '%s' in parents and trashed = false", escape(name), escape(parent))
		if err := d.query(ctx, q, func(f file) { found = append(found, f) }); err != nil {
			return nil, err
		}
	}
	if len(found) == 0 {
		return nil, remote.ErrNotFound
	}
	sort.SliceStable(found, func(i, j int) bool { return found[i].ID < found[j].ID })
	return found, nil
}

func (d *Drive) child(ctx context.Context, parents []string, name string) (file, error) {
	found, err := d.named(ctx, parents, name)
	if err != nil {
		return file{}, err
	}
	return found[0], nil
}

func folderIDs(found []file) []string {
	var ids []string
	for _, f := range found {
		if f.MimeType == folderMime {
			ids = append(ids, f.ID)
		}
	}
	return ids
}

func (d *Drive) mkdir(ctx context.Context, parent, name string) (string, error) {
	body, err := json.Marshal(map[string]any{"name": name, "mimeType": folderMime, "parents": []string{parent}})
	if err != nil {
		return "", err
	}
	resp, err := d.do(ctx, func() (*http.Request, error) {
		req, err := http.NewRequest(http.MethodPost, d.opts.API+"/drive/v3/files?fields=id", bytes.NewReader(body))
		if req != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		return req, err
	})
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var f file
	if err := json.NewDecoder(resp.Body).Decode(&f); err != nil || f.ID == "" {
		return "", ErrResponse
	}
	return f.ID, nil
}

func segments(rel string) ([]string, error) {
	clean := path.Clean("/" + filepath.ToSlash(rel))
	if clean == "/" || strings.Contains(rel, "..") {
		return nil, remote.ErrBadPath
	}
	return strings.Split(clean[1:], "/"), nil
}

func (d *Drive) folder(ctx context.Context, segs []string, create bool) ([]string, error) {
	key := strings.Join(segs, "/")
	d.mu.Lock()
	ids, ok := d.folders[key]
	d.mu.Unlock()
	if ok {
		return ids, nil
	}
	if len(segs) == 0 {
		if d.opts.RootFolderID != "" {
			ids = []string{d.opts.RootFolderID}
		} else {
			ids = []string{"root"}
			for _, name := range strings.Split(strings.Trim(d.opts.Root, "/"), "/") {
				found, err := d.named(ctx, ids, name)
				if err != nil {
					return nil, err
				}
				if ids = folderIDs(found); len(ids) == 0 {
					return nil, remote.ErrNotFound
				}
			}
		}
	} else {
		parents, err := d.folder(ctx, segs[:len(segs)-1], create)
		if err != nil {
			return nil, err
		}
		found, err := d.named(ctx, parents, segs[len(segs)-1])
		switch {
		case errors.Is(err, remote.ErrNotFound) && create:
			id, err := d.mkdir(ctx, parents[0], segs[len(segs)-1])
			if err != nil {
				return nil, err
			}
			ids = []string{id}
		case err != nil:
			return nil, err
		default:
			if ids = folderIDs(found); len(ids) == 0 {
				return nil, remote.ErrBadPath
			}
		}
	}
	d.mu.Lock()
	d.folders[key] = ids
	d.mu.Unlock()
	return ids, nil
}

func (d *Drive) Ping(ctx context.Context) error {
	_, err := d.folder(ctx, nil, false)
	return err
}

func (d *Drive) lookup(ctx context.Context, rel string) (file, error) {
	segs, err := segments(rel)
	if err != nil {
		return file{}, err
	}
	parents, err := d.folder(ctx, segs[:len(segs)-1], false)
	if err != nil {
		return file{}, err
	}
	f, err := d.child(ctx, parents, segs[len(segs)-1])
	if err != nil {
		return file{}, err
	}
	if f.MimeType == folderMime {
		return file{}, remote.ErrNotFound
	}
	return f, nil
}

func (d *Drive) Stat(ctx context.Context, rel string) (remote.Info, error) {
	f, err := d.lookup(ctx, rel)
	if err != nil {
		return remote.Info{}, err
	}
	info := remote.Info{Path: rel, Size: f.size(), SHA256: f.SHA256Checksum}
	if info.SHA256 != "" {
		return info, nil
	}
	body, err := d.download(ctx, f.ID, 0, -1)
	if err != nil {
		return remote.Info{}, err
	}
	defer body.Close()
	h := sha256.New()
	if _, err := io.Copy(h, body); err != nil {
		return remote.Info{}, ErrUnavailable
	}
	info.SHA256 = hex.EncodeToString(h.Sum(nil))
	return info, nil
}

func (d *Drive) List(ctx context.Context, prefix string) ([]remote.Info, error) {
	segs, err := segments(prefix)
	if err != nil {
		return nil, err
	}
	ids, err := d.folder(ctx, segs, false)
	if errors.Is(err, remote.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []remote.Info
	type dir struct{ id, path string }
	var queue []dir
	for _, id := range ids {
		queue = append(queue, dir{id, strings.Join(segs, "/")})
	}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		q := fmt.Sprintf("'%s' in parents and trashed = false", escape(cur.id))
		err := d.query(ctx, q, func(f file) {
			p := cur.path + "/" + f.Name
			if f.MimeType == folderMime {
				queue = append(queue, dir{f.ID, p})
				return
			}
			out = append(out, remote.Info{Path: p, Size: f.size(), SHA256: f.SHA256Checksum})
		})
		if err != nil {
			return nil, err
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

func (d *Drive) download(ctx context.Context, id string, off, length int64) (io.ReadCloser, error) {
	u := d.opts.API + "/drive/v3/files/" + url.PathEscape(id) + "?alt=media"
	resp, err := d.do(ctx, func() (*http.Request, error) {
		req, err := http.NewRequest(http.MethodGet, u, nil)
		if err == nil && (off > 0 || length >= 0) {
			r := fmt.Sprintf("bytes=%d-", off)
			if length >= 0 {
				r += strconv.FormatInt(off+length-1, 10)
			}
			req.Header.Set("Range", r)
		}
		return req, err
	})
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusOK && off > 0 {
		if _, err := io.CopyN(io.Discard, resp.Body, off); err != nil {
			resp.Body.Close()
			return nil, ErrUnavailable
		}
	}
	return resp.Body, nil
}

type object struct {
	ctx  context.Context
	d    *Drive
	id   string
	size int64
}

func (o *object) Size() int64  { return o.size }
func (o *object) Close() error { return nil }

func (o *object) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, remote.ErrBadPath
	}
	if off >= o.size {
		return 0, io.EOF
	}
	want := int64(len(p))
	if off+want > o.size {
		want = o.size - off
	}
	if want == 0 {
		return 0, nil
	}
	body, err := o.d.download(o.ctx, o.id, off, want)
	if err != nil {
		return 0, err
	}
	defer body.Close()
	n, err := io.ReadFull(body, p[:want])
	if err != nil {
		return n, ErrUnavailable
	}
	if int(want) < len(p) {
		return n, io.EOF
	}
	return n, nil
}

type stream struct {
	ctx    context.Context
	o      *object
	pos    int64
	end    int64
	body   io.ReadCloser
	stalls int
}

func (o *object) Stream(ctx context.Context, off, length int64) io.ReadCloser {
	return &stream{ctx: ctx, o: o, pos: off, end: min(off+length, o.size)}
}

func (s *stream) Read(p []byte) (int, error) {
	for s.pos < s.end {
		if s.body == nil {
			body, err := s.o.d.download(s.ctx, s.o.id, s.pos, s.end-s.pos)
			if err != nil {
				return 0, err
			}
			s.body = body
		}
		n, err := s.body.Read(p[:min(int64(len(p)), s.end-s.pos)])
		s.pos += int64(n)
		if err != nil {
			s.Close()
		}
		if n > 0 {
			s.stalls = 0
			return n, nil
		}
		if err == nil {
			continue
		}
		if s.ctx.Err() != nil {
			return 0, s.ctx.Err()
		}
		if s.stalls++; s.stalls > s.o.d.opts.Retries {
			return 0, ErrUnavailable
		}
	}
	return 0, io.EOF
}

func (s *stream) Close() error {
	if s.body == nil {
		return nil
	}
	body := s.body
	s.body = nil
	return body.Close()
}

func (d *Drive) Open(ctx context.Context, rel string) (remote.Object, error) {
	f, err := d.lookup(ctx, rel)
	if err != nil {
		return nil, err
	}
	return &object{ctx: ctx, d: d, id: f.ID, size: f.size()}, nil
}

func (d *Drive) Scope() string {
	return d.opts.API + "\x00" + d.opts.RootFolderID + "\x00" + strings.Trim(d.opts.Root, "/")
}

func (d *Drive) ObjectID(obj remote.Object) string {
	if o, ok := obj.(*object); ok && o.d == d {
		return o.id
	}
	return ""
}

func (d *Drive) OpenID(ctx context.Context, id string, size int64) remote.Object {
	return &object{ctx: ctx, d: d, id: id, size: size}
}

func (d *Drive) Put(ctx context.Context, rel string, r io.Reader, size int64) (remote.Info, error) {
	segs, err := segments(rel)
	if err != nil {
		return remote.Info{}, err
	}
	parents, err := d.folder(ctx, segs[:len(segs)-1], true)
	if err != nil {
		return remote.Info{}, err
	}
	name := segs[len(segs)-1]
	existing, err := d.child(ctx, parents, name)
	if err != nil && !errors.Is(err, remote.ErrNotFound) {
		return remote.Info{}, err
	}
	if err == nil && existing.MimeType == folderMime {
		return remote.Info{}, remote.ErrBadPath
	}
	session, err := d.startUpload(ctx, parents[0], name, existing.ID, size)
	if err != nil {
		return remote.Info{}, err
	}
	sh, mh := sha256.New(), md5.New()
	f, n, err := d.sendChunks(ctx, session, io.TeeReader(r, io.MultiWriter(sh, mh)), size)
	if err != nil {
		return remote.Info{}, err
	}
	local := hex.EncodeToString(sh.Sum(nil))
	switch {
	case f.SHA256Checksum != "":
		if !strings.EqualFold(f.SHA256Checksum, local) {
			return remote.Info{}, ErrIntegrity
		}
	case f.MD5Checksum != "":
		if !strings.EqualFold(f.MD5Checksum, hex.EncodeToString(mh.Sum(nil))) {
			return remote.Info{}, ErrIntegrity
		}
	default:
		return remote.Info{}, ErrIntegrity
	}
	if f.Size != "" && f.size() != n {
		return remote.Info{}, ErrIntegrity
	}
	return remote.Info{Path: rel, Size: n, SHA256: local}, nil
}

func (d *Drive) startUpload(ctx context.Context, parent, name, existingID string, size int64) (string, error) {
	method, u := http.MethodPost, d.opts.API+"/upload/drive/v3/files?uploadType=resumable&fields="+url.QueryEscape(fileFields)
	meta := map[string]any{"name": name, "parents": []string{parent}}
	if existingID != "" {
		method = http.MethodPatch
		u = d.opts.API + "/upload/drive/v3/files/" + url.PathEscape(existingID) + "?uploadType=resumable&fields=" + url.QueryEscape(fileFields)
		meta = map[string]any{}
	}
	body, err := json.Marshal(meta)
	if err != nil {
		return "", err
	}
	resp, err := d.do(ctx, func() (*http.Request, error) {
		req, err := http.NewRequest(method, u, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json; charset=UTF-8")
		req.Header.Set("X-Upload-Content-Type", "application/octet-stream")
		if size >= 0 {
			req.Header.Set("X-Upload-Content-Length", strconv.FormatInt(size, 10))
		}
		return req, nil
	})
	if err != nil {
		return "", err
	}
	resp.Body.Close()
	loc := resp.Header.Get("Location")
	if loc == "" {
		return "", ErrResponse
	}
	return loc, nil
}

func (d *Drive) sendChunks(ctx context.Context, session string, r io.Reader, size int64) (file, int64, error) {
	buf := make([]byte, d.opts.ChunkSize)
	var off int64
	have := 0
	eof := false
	stalls := 0
	for {
		if !eof && have < len(buf) {
			n, err := io.ReadFull(r, buf[have:])
			have += n
			switch {
			case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
				eof = true
			case err != nil:
				return file{}, 0, err
			}
		}
		end := off + int64(have)
		if size >= 0 && (end > size || eof && end != size) {
			return file{}, 0, io.ErrUnexpectedEOF
		}
		total := "*"
		if eof {
			total = strconv.FormatInt(end, 10)
		}
		cr := "bytes */" + total
		if have > 0 {
			cr = fmt.Sprintf("bytes %d-%d/%s", off, end-1, total)
		}
		chunk := buf[:have]
		resp, err := d.do(ctx, func() (*http.Request, error) {
			req, err := http.NewRequest(http.MethodPut, session, bytes.NewReader(chunk))
			if err == nil {
				req.Header.Set("Content-Range", cr)
				req.ContentLength = int64(len(chunk))
			}
			return req, err
		}, http.StatusPermanentRedirect)
		if err != nil {
			return file{}, 0, err
		}
		if resp.StatusCode != http.StatusPermanentRedirect {
			var f file
			err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&f)
			resp.Body.Close()
			if err != nil || !eof {
				return file{}, 0, ErrResponse
			}
			return f, end, nil
		}
		resp.Body.Close()
		committed := int64(0)
		if rg := resp.Header.Get("Range"); rg != "" {
			_, last, found := strings.Cut(strings.TrimPrefix(rg, "bytes="), "-")
			v, perr := strconv.ParseInt(last, 10, 64)
			if !found || perr != nil {
				return file{}, 0, ErrResponse
			}
			committed = v + 1
		}
		accepted := committed - off
		if accepted < 0 || accepted > int64(have) || (eof && have == 0) {
			return file{}, 0, ErrResponse
		}
		if accepted == 0 && have == len(buf) {
			stalls++
			if stalls > d.opts.Retries {
				return file{}, 0, ErrUnavailable
			}
		} else {
			stalls = 0
		}
		copy(buf, buf[accepted:have])
		have -= int(accepted)
		off = committed
	}
}

func (d *Drive) DeleteVerified(ctx context.Context, rel string, size int64, sha string) (bool, error) {
	segs, err := segments(rel)
	if err != nil {
		return false, err
	}
	parents, err := d.folder(ctx, segs[:len(segs)-1], false)
	if errors.Is(err, remote.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	name := segs[len(segs)-1]
	found, err := d.named(ctx, parents, name)
	if errors.Is(err, remote.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if len(found) != 1 {
		return false, ErrAmbiguous
	}
	f := found[0]
	if f.Name != name || f.ID == "" || f.MimeType == folderMime {
		return false, remote.ErrBadPath
	}
	if size < 0 || f.Size != strconv.FormatInt(size, 10) || len(sha) != 64 || len(f.SHA256Checksum) != 64 || !strings.EqualFold(f.SHA256Checksum, sha) {
		return false, ErrIntegrity
	}
	u := d.opts.API + "/drive/v3/files/" + url.PathEscape(f.ID)
	resp, err := d.do(ctx, func() (*http.Request, error) { return http.NewRequest(http.MethodDelete, u, nil) }, http.StatusNotFound)
	if err != nil {
		return false, err
	}
	resp.Body.Close()
	return resp.StatusCode != http.StatusNotFound, nil
}

var (
	_ remote.Remote  = (*Drive)(nil)
	_ remote.Deleter = (*Drive)(nil)
	_ remote.Locator = (*Drive)(nil)
)
