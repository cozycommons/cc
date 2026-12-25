package main

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

const (
	DefaultMaxBareQUICTotal     = DefaultMaxUnauthTotal
	DefaultMaxBareQUICPerIP     = DefaultMaxUnauthPerIP
	DefaultMaxTotalQUICConns    = MaxRooms*MaxPeersPerRoom + DefaultMaxBareQUICTotal
	DefaultMaxTotalQUICPerIP    = 32
	DefaultQUICRetryThreshold   = 16
	DefaultQUICHandshakeTimeout = 3 * time.Second
	DefaultBareQUICTimeout      = 10 * time.Second
	postAuthIdleDrainTimeout    = 250 * time.Millisecond
)

var errQUICConnLimitExceeded = errors.New("quic connection limit exceeded")

type QUICGuardLimits struct {
	MaxBareTotal     int
	MaxBarePerIP     int
	MaxTotalConns    int
	MaxTotalPerIP    int
	RetryThreshold   int
	HandshakeTimeout time.Duration
	BareTimeout      time.Duration
}

func DefaultQUICGuardLimits() QUICGuardLimits {
	return QUICGuardLimits{
		MaxBareTotal:     DefaultMaxBareQUICTotal,
		MaxBarePerIP:     DefaultMaxBareQUICPerIP,
		MaxTotalConns:    DefaultMaxTotalQUICConns,
		MaxTotalPerIP:    DefaultMaxTotalQUICPerIP,
		RetryThreshold:   DefaultQUICRetryThreshold,
		HandshakeTimeout: DefaultQUICHandshakeTimeout,
		BareTimeout:      DefaultBareQUICTimeout,
	}
}

type QUICGuardStats struct {
	ActiveTotal    int    `json:"active_total"`
	ActiveBare     int    `json:"active_bare"`
	Rejected       uint64 `json:"rejected"`
	BareTimeouts   uint64 `json:"bare_timeouts"`
	RetryTriggered uint64 `json:"retry_triggered"`
}

type quicConnEntryKey struct{}

type quicConnGuard struct {
	mu          sync.Mutex
	limits      QUICGuardLimits
	activeTotal int
	activeBare  int
	totalByIP   map[string]int
	bareByIP    map[string]int

	activeBareAtomic atomic.Int64
	rejected         atomic.Uint64
	bareTimeouts     atomic.Uint64
	retryTriggered   atomic.Uint64
}

func newQUICConnGuard(limits QUICGuardLimits) *quicConnGuard {
	if limits.MaxBareTotal <= 0 {
		limits.MaxBareTotal = DefaultMaxBareQUICTotal
	}
	if limits.MaxBarePerIP <= 0 {
		limits.MaxBarePerIP = DefaultMaxBareQUICPerIP
	}
	if limits.MaxTotalConns <= 0 {
		limits.MaxTotalConns = DefaultMaxTotalQUICConns
	}
	if limits.MaxTotalConns < limits.MaxBareTotal {
		limits.MaxTotalConns = limits.MaxBareTotal
	}
	if limits.MaxTotalPerIP <= 0 {
		limits.MaxTotalPerIP = DefaultMaxTotalQUICPerIP
	}
	if limits.MaxTotalPerIP < limits.MaxBarePerIP {
		limits.MaxTotalPerIP = limits.MaxBarePerIP
	}
	if limits.RetryThreshold <= 0 {
		limits.RetryThreshold = DefaultQUICRetryThreshold
	}
	if limits.HandshakeTimeout <= 0 {
		limits.HandshakeTimeout = DefaultQUICHandshakeTimeout
	}
	if limits.BareTimeout <= 0 {
		limits.BareTimeout = DefaultBareQUICTimeout
	}
	return &quicConnGuard{
		limits:    limits,
		totalByIP: make(map[string]int),
		bareByIP:  make(map[string]int),
	}
}

// ipRateBucket normalizes client IPs for per-client rate/connection limits:
// IPv4 addresses key on the exact IP; non-loopback IPv6 addresses bucket by /64
// so a single /64 allocation cannot trivially bypass per-IP caps.
func ipRateBucket(ip net.IP) string {
	if ip == nil {
		return ""
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	if ip.IsLoopback() {
		return ip.String()
	}
	v6 := ip.To16()
	if v6 == nil {
		return ip.String()
	}
	masked := make(net.IP, net.IPv6len)
	copy(masked[:8], v6[:8])
	return masked.String() + "/64"
}

func remoteAddrIP(addr net.Addr) string {
	if addr == nil {
		return ""
	}
	switch a := addr.(type) {
	case *net.UDPAddr:
		if a.IP != nil {
			return ipRateBucket(a.IP)
		}
	case *net.TCPAddr:
		if a.IP != nil {
			return ipRateBucket(a.IP)
		}
	}
	raw := addr.String()
	if host, _, err := net.SplitHostPort(raw); err == nil {
		raw = host
	}
	if parsed := net.ParseIP(raw); parsed != nil {
		return ipRateBucket(parsed)
	}
	return raw
}

// VerifySourceAddress triggers stateless QUIC Retry address validation under load
// so spoofed-IP QUIC Initial floods cannot allocate handshake or TLS state.
func (g *quicConnGuard) VerifySourceAddress(addr net.Addr) bool {
	if g.activeBareAtomic.Load() >= int64(g.limits.RetryThreshold) {
		g.retryTriggered.Add(1)
		return true
	}
	perIPThreshold := g.limits.MaxBarePerIP / 2
	if perIPThreshold < 2 {
		perIPThreshold = 2
	}
	if g.activeBareAtomic.Load() < int64(perIPThreshold) {
		return false
	}
	ip := remoteAddrIP(addr)
	g.mu.Lock()
	trigger := g.activeBare >= g.limits.RetryThreshold || g.bareByIP[ip] >= perIPThreshold
	g.mu.Unlock()
	if trigger {
		g.retryTriggered.Add(1)
	}
	return trigger
}

// ConnContext enforces bare-QUIC (total + per-IP) and total-QUIC (total + per-IP)
// ceilings before TLS/HTTP3 state is allocated. Slots are deterministically released when ctx closes.
func (g *quicConnGuard) ConnContext(ctx context.Context, info *quic.ClientInfo) (context.Context, error) {
	var ip string
	if info != nil {
		ip = remoteAddrIP(info.RemoteAddr)
	}
	g.mu.Lock()
	if g.activeTotal >= g.limits.MaxTotalConns ||
		g.totalByIP[ip] >= g.limits.MaxTotalPerIP ||
		g.activeBare >= g.limits.MaxBareTotal ||
		g.bareByIP[ip] >= g.limits.MaxBarePerIP {
		g.mu.Unlock()
		g.rejected.Add(1)
		return nil, errQUICConnLimitExceeded
	}
	g.activeTotal++
	g.totalByIP[ip]++
	g.activeBare++
	g.bareByIP[ip]++
	g.activeBareAtomic.Store(int64(g.activeBare))
	g.mu.Unlock()

	entry := &quicConnEntry{
		guard: g,
		ip:    ip,
		bare:  true,
	}
	context.AfterFunc(ctx, entry.onConnClosed)
	return context.WithValue(ctx, quicConnEntryKey{}, entry), nil
}

func quicConnEntryFromContext(ctx context.Context) *quicConnEntry {
	if ctx == nil {
		return nil
	}
	entry, _ := ctx.Value(quicConnEntryKey{}).(*quicConnEntry)
	return entry
}

// AttachConn binds an accepted QUIC connection to its guard entry and starts the
// bare-session deadline so idle QUIC connections that never authenticate are evicted
// even if they send QUIC PINGs to defeat MaxIdleTimeout.
func (g *quicConnGuard) AttachConn(conn *quic.Conn) {
	if conn == nil {
		return
	}
	if entry := quicConnEntryFromContext(conn.Context()); entry != nil {
		entry.attachConn(conn)
	}
}

func (g *quicConnGuard) Snapshot() QUICGuardStats {
	g.mu.Lock()
	activeTotal := g.activeTotal
	activeBare := g.activeBare
	g.mu.Unlock()
	return QUICGuardStats{
		ActiveTotal:    activeTotal,
		ActiveBare:     activeBare,
		Rejected:       g.rejected.Load(),
		BareTimeouts:   g.bareTimeouts.Load(),
		RetryTriggered: g.retryTriggered.Load(),
	}
}

func (g *quicConnGuard) releaseBareSlot(ip string) {
	g.mu.Lock()
	g.activeBare--
	if g.activeBare < 0 {
		g.activeBare = 0
	}
	g.bareByIP[ip]--
	if g.bareByIP[ip] <= 0 {
		delete(g.bareByIP, ip)
	}
	g.activeBareAtomic.Store(int64(g.activeBare))
	g.mu.Unlock()
}

func (g *quicConnGuard) releaseTotalSlot(ip string, wasBare bool) {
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
		g.activeBareAtomic.Store(int64(g.activeBare))
	}
	g.mu.Unlock()
}

type quicConnEntry struct {
	guard *quicConnGuard
	ip    string

	mu                sync.Mutex
	conn              *quic.Conn
	bare              bool
	everAuthenticated bool
	releasedTotal     bool
	activePeers       int
	bareTimer         *time.Timer
}

func (e *quicConnEntry) attachConn(conn *quic.Conn) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.releasedTotal {
		return
	}
	e.conn = conn
	if e.activePeers == 0 && e.bareTimer == nil {
		e.bareTimer = time.AfterFunc(e.guard.limits.BareTimeout, e.onBareTimeout)
	}
}

func (e *quicConnEntry) onBareTimeout() {
	e.mu.Lock()
	if e.releasedTotal || e.activePeers > 0 || e.conn == nil {
		e.mu.Unlock()
		return
	}
	conn := e.conn
	wasNeverAuth := !e.everAuthenticated
	e.bareTimer = nil
	e.mu.Unlock()

	if wasNeverAuth {
		e.guard.bareTimeouts.Add(1)
	}
	_ = conn.CloseWithError(0x100, "webtransport session required")
}

func (e *quicConnEntry) onPeerAuthenticated() {
	e.mu.Lock()
	if e.releasedTotal {
		e.mu.Unlock()
		return
	}
	e.activePeers++
	e.everAuthenticated = true
	if e.bareTimer != nil {
		e.bareTimer.Stop()
		e.bareTimer = nil
	}
	releaseBare := e.bare
	e.bare = false
	e.mu.Unlock()

	if releaseBare {
		e.guard.releaseBareSlot(e.ip)
	}
}

func (e *quicConnEntry) onPeerDisconnected() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.activePeers > 0 {
		e.activePeers--
	}
	// Once an authenticated WT session ends, drain briefly and close the underlying QUIC conn
	// so a single-ticket auth-then-replace loop cannot accumulate idle QUIC stacks past bare caps.
	if e.activePeers == 0 && !e.releasedTotal && e.conn != nil && e.bareTimer == nil {
		drain := postAuthIdleDrainTimeout
		if e.guard.limits.BareTimeout < drain {
			drain = e.guard.limits.BareTimeout
		}
		e.bareTimer = time.AfterFunc(drain, e.onBareTimeout)
	}
}

func (e *quicConnEntry) onConnClosed() {
	e.mu.Lock()
	if e.releasedTotal {
		e.mu.Unlock()
		return
	}
	e.releasedTotal = true
	if e.bareTimer != nil {
		e.bareTimer.Stop()
		e.bareTimer = nil
	}
	releaseBare := e.bare
	e.bare = false
	e.mu.Unlock()

	e.guard.releaseTotalSlot(e.ip, releaseBare)
}

func (s *RelayServer) newQUICConfig() *quic.Config {
	idleTimeout := s.hub.limits.IdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = DefaultIdleTimeout
	}
	handshakeTimeout := s.quicGuard.limits.HandshakeTimeout
	if handshakeTimeout <= 0 {
		handshakeTimeout = DefaultQUICHandshakeTimeout
	}
	keepAlive := 15 * time.Second
	if keepAlive > idleTimeout/2 {
		keepAlive = idleTimeout / 2
	}
	return &quic.Config{
		EnableDatagrams:                  true,
		EnableStreamResetPartialDelivery: true,
		RequireStreamCreditRelease:       true,
		HandshakeIdleTimeout:             handshakeTimeout,
		MaxIdleTimeout:                   idleTimeout,
		KeepAlivePeriod:                  keepAlive,
		InitialStreamReceiveWindow:       16 * 1024,
		MaxStreamReceiveWindow:           64 * 1024,
		InitialConnectionReceiveWindow:   64 * 1024,
		MaxConnectionReceiveWindow:       256 * 1024,
		MaxIncomingStreams:               4,
		MaxIncomingUniStreams:            64,
	}
}

type wtServerRunner struct {
	tr *quic.Transport
	ln *quic.EarlyListener
	wt *webtransport.Server

	done chan error
	once sync.Once
}

func (r *wtServerRunner) Close() error {
	var err error
	r.once.Do(func() {
		err = r.wt.Close()
		_ = r.ln.Close()
		_ = r.tr.Close()
	})
	return err
}

func (r *wtServerRunner) Wait() error {
	return <-r.done
}

// StartWTPacketConn binds a guarded QUIC + HTTP/3 + WebTransport listener onto conn.
// The returned runner's Close() shuts down the listener, transport, and WebTransport server cleanly.
func (s *RelayServer) StartWTPacketConn(ctx context.Context, conn net.PacketConn, tlsCfg *tls.Config) (*wtServerRunner, error) {
	h3TLS := http3.ConfigureTLSConfig(tlsCfg)
	quicConf := s.newQUICConfig()

	h3Server := &http3.Server{
		Handler:           s.Handler(),
		TLSConfig:         h3TLS,
		EnableDatagrams:   true,
		ReadHeaderTimeout: 5 * time.Second,
		QUICConfig:        quicConf,
	}
	webtransport.ConfigureHTTP3Server(h3Server)

	wtServer := &webtransport.Server{
		H3:          h3Server,
		CheckOrigin: s.checkOrigin,
	}
	s.wt = wtServer

	tr := &quic.Transport{
		Conn:                conn,
		VerifySourceAddress: s.quicGuard.VerifySourceAddress,
		ConnContext:         s.quicGuard.ConnContext,
	}
	ln, err := tr.ListenEarly(h3TLS, quicConf)
	if err != nil {
		_ = tr.Close()
		return nil, err
	}

	runner := &wtServerRunner{
		tr:   tr,
		ln:   ln,
		wt:   wtServer,
		done: make(chan error, 1),
	}

	go func() {
		var wg sync.WaitGroup
		defer func() {
			wg.Wait()
			_ = wtServer.Close()
			_ = ln.Close()
			_ = tr.Close()
		}()
		for {
			qconn, err := ln.Accept(ctx)
			if err != nil {
				runner.done <- err
				return
			}
			s.quicGuard.AttachConn(qconn)
			wg.Add(1)
			go func(c *quic.Conn) {
				defer wg.Done()
				_ = wtServer.ServeQUICConn(c)
			}(qconn)
		}
	}()

	return runner, nil
}
