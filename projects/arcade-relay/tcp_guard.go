package main

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	DefaultMaxBareTCPTotal     = DefaultMaxUnauthTotal
	DefaultMaxBareTCPPerIP     = DefaultMaxUnauthPerIP
	DefaultMaxTotalTCPConns    = MaxRooms*MaxPeersPerRoom + DefaultMaxUnauthTotal
	DefaultMaxTotalTCPPerIP    = 32
	DefaultTCPReadHeaderTimout = 5 * time.Second
	DefaultTCPReadTimeout      = 10 * time.Second
	DefaultTCPWriteTimeout     = 10 * time.Second
	DefaultTCPIdleTimeout      = 15 * time.Second
	DefaultTCPMaxHeaderBytes   = 8 << 10
)

type TCPGuardLimits struct {
	MaxBareTotal      int
	MaxBarePerIP      int
	MaxTotalConns     int
	MaxTotalPerIP     int
	ReadHeaderTimeout time.Duration
	ReadTimeout       time.Duration
	WriteTimeout      time.Duration
	IdleTimeout       time.Duration
	MaxHeaderBytes    int
}

func DefaultTCPGuardLimits() TCPGuardLimits {
	return TCPGuardLimits{
		MaxBareTotal:      DefaultMaxBareTCPTotal,
		MaxBarePerIP:      DefaultMaxBareTCPPerIP,
		MaxTotalConns:     DefaultMaxTotalTCPConns,
		MaxTotalPerIP:     DefaultMaxTotalTCPPerIP,
		ReadHeaderTimeout: DefaultTCPReadHeaderTimout,
		ReadTimeout:       DefaultTCPReadTimeout,
		WriteTimeout:      DefaultTCPWriteTimeout,
		IdleTimeout:       DefaultTCPIdleTimeout,
		MaxHeaderBytes:    DefaultTCPMaxHeaderBytes,
	}
}

type TCPGuardStats struct {
	ActiveTotal int    `json:"active_total"`
	ActiveBare  int    `json:"active_bare"`
	Rejected    uint64 `json:"rejected"`
}

type tcpConnEntryKey struct{}

type tcpConnGuard struct {
	mu          sync.Mutex
	limits      TCPGuardLimits
	activeTotal int
	activeBare  int
	totalByIP   map[string]int
	bareByIP    map[string]int

	rejected atomic.Uint64
}

func newTCPConnGuard(limits TCPGuardLimits) *tcpConnGuard {
	if limits.MaxBareTotal <= 0 {
		limits.MaxBareTotal = DefaultMaxBareTCPTotal
	}
	if limits.MaxBarePerIP <= 0 {
		limits.MaxBarePerIP = DefaultMaxBareTCPPerIP
	}
	if limits.MaxTotalConns <= 0 {
		limits.MaxTotalConns = DefaultMaxTotalTCPConns
	}
	if limits.MaxTotalConns < limits.MaxBareTotal {
		limits.MaxTotalConns = limits.MaxBareTotal
	}
	if limits.MaxTotalPerIP <= 0 {
		limits.MaxTotalPerIP = DefaultMaxTotalTCPPerIP
	}
	if limits.MaxTotalPerIP < limits.MaxBarePerIP {
		limits.MaxTotalPerIP = limits.MaxBarePerIP
	}
	if limits.ReadHeaderTimeout <= 0 {
		limits.ReadHeaderTimeout = DefaultTCPReadHeaderTimout
	}
	if limits.ReadTimeout <= 0 {
		limits.ReadTimeout = DefaultTCPReadTimeout
	}
	if limits.WriteTimeout <= 0 {
		limits.WriteTimeout = DefaultTCPWriteTimeout
	}
	if limits.IdleTimeout <= 0 {
		limits.IdleTimeout = DefaultTCPIdleTimeout
	}
	if limits.MaxHeaderBytes <= 0 {
		limits.MaxHeaderBytes = DefaultTCPMaxHeaderBytes
	}
	return &tcpConnGuard{
		limits:    limits,
		totalByIP: make(map[string]int),
		bareByIP:  make(map[string]int),
	}
}

func (g *tcpConnGuard) acquire(remoteAddr net.Addr) (*tcpConnEntry, bool) {
	ip := remoteAddrIP(remoteAddr)
	g.mu.Lock()
	if g.activeTotal >= g.limits.MaxTotalConns ||
		g.totalByIP[ip] >= g.limits.MaxTotalPerIP ||
		g.activeBare >= g.limits.MaxBareTotal ||
		g.bareByIP[ip] >= g.limits.MaxBarePerIP {
		g.mu.Unlock()
		g.rejected.Add(1)
		return nil, false
	}
	g.activeTotal++
	g.totalByIP[ip]++
	g.activeBare++
	g.bareByIP[ip]++
	g.mu.Unlock()

	return &tcpConnEntry{
		guard: g,
		ip:    ip,
		bare:  true,
	}, true
}

func (g *tcpConnGuard) releaseBareSlot(ip string) {
	g.mu.Lock()
	g.activeBare--
	if g.activeBare < 0 {
		g.activeBare = 0
	}
	g.bareByIP[ip]--
	if g.bareByIP[ip] <= 0 {
		delete(g.bareByIP, ip)
	}
	g.mu.Unlock()
}

func (g *tcpConnGuard) releaseTotalSlot(ip string, wasBare bool) {
	g.mu.Lock()
	g.activeTotal--
	if g.activeTotal < 0 {
		g.activeTotal = 0
	}
	g.totalByIP[ip]--
	if g.totalByIP[ip] <= 0 {
		delete(g.totalByIP, ip)
	}
	if wasBare {
		g.activeBare--
		if g.activeBare < 0 {
			g.activeBare = 0
		}
		g.bareByIP[ip]--
		if g.bareByIP[ip] <= 0 {
			delete(g.bareByIP, ip)
		}
	}
	g.mu.Unlock()
}

func (g *tcpConnGuard) Snapshot() TCPGuardStats {
	g.mu.Lock()
	activeTotal := g.activeTotal
	activeBare := g.activeBare
	g.mu.Unlock()
	return TCPGuardStats{
		ActiveTotal: activeTotal,
		ActiveBare:  activeBare,
		Rejected:    g.rejected.Load(),
	}
}

type tcpConnEntry struct {
	guard *tcpConnGuard
	ip    string

	mu            sync.Mutex
	bare          bool
	releasedTotal bool
}

func (e *tcpConnEntry) onPeerAuthenticated() {
	e.mu.Lock()
	if e.releasedTotal || !e.bare {
		e.mu.Unlock()
		return
	}
	e.bare = false
	e.mu.Unlock()
	e.guard.releaseBareSlot(e.ip)
}

func (e *tcpConnEntry) onConnClosed() {
	e.mu.Lock()
	if e.releasedTotal {
		e.mu.Unlock()
		return
	}
	e.releasedTotal = true
	wasBare := e.bare
	e.bare = false
	e.mu.Unlock()
	e.guard.releaseTotalSlot(e.ip, wasBare)
}

type trackedTCPConn struct {
	net.Conn
	entry *tcpConnEntry
	once  sync.Once
}

func (c *trackedTCPConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.entry.onConnClosed)
	return err
}

func unwrapTCPConnEntry(c net.Conn) *tcpConnEntry {
	for c != nil {
		if tc, ok := c.(*trackedTCPConn); ok {
			return tc.entry
		}
		type netConnUnwrapper interface {
			NetConn() net.Conn
		}
		u, ok := c.(netConnUnwrapper)
		if !ok {
			return nil
		}
		next := u.NetConn()
		if next == c {
			return nil
		}
		c = next
	}
	return nil
}

func tcpConnEntryFromContext(ctx context.Context) *tcpConnEntry {
	if ctx == nil {
		return nil
	}
	entry, _ := ctx.Value(tcpConnEntryKey{}).(*tcpConnEntry)
	return entry
}

type tcpLimitListener struct {
	net.Listener
	guard *tcpConnGuard
}

func (l *tcpLimitListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		entry, ok := l.guard.acquire(c.RemoteAddr())
		if !ok {
			_ = c.Close()
			continue
		}
		return &trackedTCPConn{Conn: c, entry: entry}, nil
	}
}

func (s *RelayServer) WrapTCPListener(ln net.Listener) net.Listener {
	return &tcpLimitListener{Listener: ln, guard: s.tcpGuard}
}

func (s *RelayServer) NewTCPServer(addr string, tlsCfg *tls.Config) *http.Server {
	lim := s.tcpGuard.limits
	return &http.Server{
		Addr:              addr,
		Handler:           s.Handler(),
		TLSConfig:         tlsCfg,
		ReadHeaderTimeout: lim.ReadHeaderTimeout,
		ReadTimeout:       lim.ReadTimeout,
		WriteTimeout:      lim.WriteTimeout,
		IdleTimeout:       lim.IdleTimeout,
		MaxHeaderBytes:    lim.MaxHeaderBytes,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			if entry := unwrapTCPConnEntry(c); entry != nil {
				return context.WithValue(ctx, tcpConnEntryKey{}, entry)
			}
			return ctx
		},
	}
}
