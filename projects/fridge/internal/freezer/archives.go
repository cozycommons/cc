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
