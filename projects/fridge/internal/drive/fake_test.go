package drive

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
)

type fakeFile struct {
	id, name, parent, mime string
	data                   []byte
}

type fakeDrive struct {
	t        *testing.T
	mu       sync.Mutex
	files    map[string]*fakeFile
	sessions map[string]*session
	next     int
	srv      *httptest.Server
	noSHA    bool
	fail     func(r *http.Request) (int, string)
	requests int
	ranges   []string
	auth     []string
	accept   int
	cutAfter int
}

type session struct {
	file *fakeFile
	buf  []byte
}

func newFakeDrive(t *testing.T) *fakeDrive {
	f := &fakeDrive{t: t, files: map[string]*fakeFile{}, sessions: map[string]*session{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeDrive) id() string {
	f.next++
	return fmt.Sprintf("id%03d", f.next)
}

func (f *fakeDrive) add(parent, name, mime string, data []byte) *fakeFile {
	f.mu.Lock()
	defer f.mu.Unlock()
	ff := &fakeFile{id: f.id(), name: name, parent: parent, mime: mime, data: data}
	f.files[ff.id] = ff
	return ff
}

func (f *fakeDrive) meta(ff *fakeFile) map[string]any {
	m := map[string]any{"id": ff.id, "name": ff.name, "mimeType": ff.mime}
	if ff.mime != folderMime {
		m["size"] = strconv.Itoa(len(ff.data))
		md := md5.Sum(ff.data)
		m["md5Checksum"] = hex.EncodeToString(md[:])
		if !f.noSHA {
			sh := sha256.Sum256(ff.data)
			m["sha256Checksum"] = hex.EncodeToString(sh[:])
		}
	}
	return m
}

var (
	nameQ   = regexp.MustCompile(`^name = '((?:[^'\\]|\\.)*)' and '([^']*)' in parents and trashed = false$`)
	parentQ = regexp.MustCompile(`^'([^']*)' in parents and trashed = false$`)
)

func unescape(s string) string {
	return strings.NewReplacer(`\\`, `\`, `\'`, `'`).Replace(s)
}

func (f *fakeDrive) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests++
	f.auth = append(f.auth, r.Header.Get("Authorization"))
	if f.fail != nil {
		if code, reason := f.fail(r); code != 0 {
			w.WriteHeader(code)
			fmt.Fprintf(w, `{"error":{"code":%d,"message":"<script>hostile</script>","errors":[{"reason":%q,"message":"x"}]}}`, code, reason)
			return
		}
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/drive/v3/files":
		q := r.URL.Query().Get("q")
		var out []map[string]any
		if m := nameQ.FindStringSubmatch(q); m != nil {
			for _, ff := range f.sorted() {
				if ff.name == unescape(m[1]) && ff.parent == m[2] {
					out = append(out, f.meta(ff))
				}
			}
		} else if m := parentQ.FindStringSubmatch(q); m != nil {
			for _, ff := range f.sorted() {
				if ff.parent == m[1] {
					out = append(out, f.meta(ff))
				}
			}
		} else {
			http.Error(w, "bad q", 400)
			return
		}
		tok := r.URL.Query().Get("pageToken")
		start, _ := strconv.Atoi(tok)
		page := map[string]any{}
		end := len(out)
		if end-start > 2 {
			end = start + 2
			page["nextPageToken"] = strconv.Itoa(end)
		}
		page["files"] = out[start:end]
		json.NewEncoder(w).Encode(page)
	case r.Method == http.MethodPost && r.URL.Path == "/drive/v3/files":
		var m struct {
			Name     string   `json:"name"`
			MimeType string   `json:"mimeType"`
			Parents  []string `json:"parents"`
		}
		json.NewDecoder(r.Body).Decode(&m)
		ff := &fakeFile{id: f.id(), name: m.Name, parent: m.Parents[0], mime: m.MimeType}
		f.files[ff.id] = ff
		json.NewEncoder(w).Encode(map[string]string{"id": ff.id})
	case strings.HasPrefix(r.URL.Path, "/drive/v3/files/") && r.URL.Query().Get("alt") == "media":
		ff := f.files[strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")]
		if ff == nil {
			http.Error(w, `{}`, 404)
			return
		}
		rg := r.Header.Get("Range")
		f.ranges = append(f.ranges, rg)
		if rg == "" {
			w.Write(ff.data)
			return
		}
		var a, b int
		if _, err := fmt.Sscanf(rg, "bytes=%d-%d", &a, &b); err != nil {
			fmt.Sscanf(rg, "bytes=%d-", &a)
			b = len(ff.data) - 1
		}
		w.Header().Set("Content-Length", strconv.Itoa(b+1-a))
		w.WriteHeader(http.StatusPartialContent)
		if f.cutAfter > 0 && b+1-a > f.cutAfter {
			w.Write(ff.data[a : a+f.cutAfter])
			return
		}
		w.Write(ff.data[a : b+1])
	case strings.HasPrefix(r.URL.Path, "/upload/drive/v3/files") && r.URL.Query().Get("uploadType") == "resumable":
		var m struct {
			Name    string   `json:"name"`
			Parents []string `json:"parents"`
		}
		json.NewDecoder(r.Body).Decode(&m)
		var ff *fakeFile
		if r.Method == http.MethodPatch {
			ff = f.files[strings.TrimPrefix(r.URL.Path, "/upload/drive/v3/files/")]
		} else {
			ff = &fakeFile{id: f.id(), name: m.Name, parent: m.Parents[0]}
		}
		sid := f.id()
		f.sessions[sid] = &session{file: ff}
		w.Header().Set("Location", f.srv.URL+"/session/"+sid)
	case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/session/"):
		s := f.sessions[strings.TrimPrefix(r.URL.Path, "/session/")]
		body, _ := io.ReadAll(r.Body)
		cr := r.Header.Get("Content-Range")
		var a, b int
		var total string
		if strings.HasPrefix(cr, "bytes */") {
			total = strings.TrimPrefix(cr, "bytes */")
		} else {
			fmt.Sscanf(cr, "bytes %d-%d/%s", &a, &b, &total)
			if a != len(s.buf) || b-a+1 != len(body) {
				http.Error(w, "bad range", 400)
				return
			}
			if f.accept > 0 && len(body) > f.accept {
				body = body[:f.accept]
			}
			s.buf = append(s.buf, body...)
		}
		if total != "*" && strconv.Itoa(len(s.buf)) == total {
			s.file.data = s.buf
			f.files[s.file.id] = s.file
			json.NewEncoder(w).Encode(f.meta(s.file))
			return
		}
		if len(s.buf) > 0 {
			w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(s.buf)-1))
		}
		w.WriteHeader(http.StatusPermanentRedirect)
	case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		id := strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")
		if _, ok := f.files[id]; !ok {
			http.Error(w, `{}`, http.StatusNotFound)
			return
		}
		delete(f.files, id)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "unhandled "+r.Method+" "+r.URL.String(), 500)
	}
}

func (f *fakeDrive) sorted() []*fakeFile {
	var out []*fakeFile
	for i := 1; i <= f.next; i++ {
		if ff, ok := f.files[fmt.Sprintf("id%03d", i)]; ok {
			out = append(out, ff)
		}
	}
	return out
}
