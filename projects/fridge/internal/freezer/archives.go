package freezer

import (
	"io"
	"sync"
)

const maxOpenArchives = 32

type openArchives struct {
	mu   sync.Mutex
	byID map[string]*openedArchive
}

func (c *openArchives) get(id string) *openedArchive {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.byID[id]
}

func (c *openArchives) put(id string, oa *openedArchive) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.byID == nil || len(c.byID) >= maxOpenArchives {
		c.byID = map[string]*openedArchive{}
	}
	c.byID[id] = oa
}

func (c *openArchives) drop(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.byID, id)
}

type countingReader struct {
	io.ReadCloser
	n *int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.ReadCloser.Read(p)
	*c.n += int64(n)
	return n, err
}

type trackWriter struct {
	w     io.Writer
	wrote bool
}

func (t *trackWriter) Write(p []byte) (int, error) {
	n, err := t.w.Write(p)
	if n > 0 {
		t.wrote = true
	}
	return n, err
}

type cachedRemoteID struct {
	Scope      string `json:"scope"`
	RemotePath string `json:"remote_path"`
	ID         string `json:"id"`
	Size       int64  `json:"size"`
}

func remoteIDKey(objectID string) string { return "remote_id:" + objectID }
