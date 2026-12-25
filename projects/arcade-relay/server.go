package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"runtime"
	"runtime/metrics"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
)

const (
	// Max size of an oversized datagram spilled onto a unidirectional WebTransport stream.
	maxUniSpillFrameBytes  = IPv412HeaderBytes + IPv412MaxPayloadBytes
	maxConcurrentUniSpills = 8
	spillAttemptTimeout    = 2 * time.Second
	// Time lost to failed spills in a row, with none succeeding in between, before the receiver is closed.
	maxSpillStall         = 3 * spillAttemptTimeout
	controlWriteTimeout   = 5 * time.Second
	closeGrace            = 500 * time.Millisecond
	DefaultMaxUnauthTotal = 64
	DefaultMaxUnauthPerIP = 8
)

var errControlFrameTooLarge = errors.New("control line exceeds limit")

type unauthLimiter struct {
	mu       sync.Mutex
	maxTotal int
	maxPerIP int
	total    int
	byIP     map[string]int
}

func newUnauthLimiter(maxTotal, maxPerIP int) *unauthLimiter {
	if maxTotal <= 0 {
		maxTotal = DefaultMaxUnauthTotal
	}
	if maxPerIP <= 0 {
		maxPerIP = DefaultMaxUnauthPerIP
	}
	return &unauthLimiter{
		maxTotal: maxTotal,
		maxPerIP: maxPerIP,
		byIP:     make(map[string]int),
	}
}

func (l *unauthLimiter) acquire(remoteAddr string) (release func(), ok bool) {
	ip := remoteAddr
	if host, _, err := net.SplitHostPort(remoteAddr); err == nil {
		ip = host
	}
	if parsed := net.ParseIP(ip); parsed != nil {
		ip = ipRateBucket(parsed)
	}
	l.mu.Lock()
	if l.total >= l.maxTotal || l.byIP[ip] >= l.maxPerIP {
		l.mu.Unlock()
		return nil, false
	}
	l.total++
	l.byIP[ip]++
	l.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			l.total--
			if l.total < 0 {
				l.total = 0
			}
			l.byIP[ip]--
			if l.byIP[ip] <= 0 {
				delete(l.byIP, ip)
			}
			l.mu.Unlock()
		})
	}, true
}

type RelayServer struct {
	hub            *Hub
	verifier       *TicketVerifier
	allowedOrigins map[string]struct{}
	adminSecret    string
	unauth         *unauthLimiter
	quicGuard      *quicConnGuard
	tcpGuard       *tcpConnGuard
	wt             *webtransport.Server
	startedAt      time.Time

	uniSpillIn            atomic.Uint64
	uniSpillOut           atomic.Uint64
	transportDroppedSends atomic.Uint64
	unauthRejections      atomic.Uint64
}

func NewRelayServer(hub *Hub, verifier *TicketVerifier, allowedOrigins []string, adminSecret string) *RelayServer {
	origins := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		o = strings.TrimSpace(o)
		if o != "" {
			origins[o] = struct{}{}
		}
	}
	return &RelayServer{
		hub:            hub,
		verifier:       verifier,
		allowedOrigins: origins,
		adminSecret:    strings.TrimSpace(adminSecret),
		unauth:         newUnauthLimiter(DefaultMaxUnauthTotal, DefaultMaxUnauthPerIP),
		quicGuard:      newQUICConnGuard(DefaultQUICGuardLimits()),
		tcpGuard:       newTCPConnGuard(DefaultTCPGuardLimits()),
		startedAt:      time.Now(),
	}
}

// checkOrigin fails closed for browser requests: non-empty Origin headers must match an explicit allowlist entry.
func (s *RelayServer) checkOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	if len(s.allowedOrigins) == 0 {
		return false
	}
	_, ok := s.allowedOrigins[origin]
	return ok
}

func (s *RelayServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/ws/", s.handleWebSocket)
	mux.HandleFunc("/wt/", s.handleWebTransport)
	return mux
}

func (s *RelayServer) AdminHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/internal/health", s.requireAdmin(s.handleHealth))
	mux.HandleFunc("/internal/stats", s.requireAdmin(s.handleStats))
	mux.HandleFunc("/internal/rooms/", s.requireAdmin(s.handleAdminRooms))
	return mux
}

type StatsResponse struct {
	OK            bool            `json:"ok"`
	UptimeSeconds float64         `json:"uptime_seconds"`
	Rooms         StatsRooms      `json:"rooms"`
	Peers         StatsPeers      `json:"peers"`
	QUIC          QUICGuardStats  `json:"quic"`
	TCP           TCPGuardStats   `json:"tcp"`
	Traffic       StatsTraffic    `json:"traffic"`
	Auth          StatsAuth       `json:"auth"`
	Runtime       StatsRuntimeMem `json:"runtime"`
}

type StatsRooms struct {
	Active int `json:"active"`
}

type StatsPeers struct {
	Active int `json:"active"`
	WT     int `json:"wt"`
	WS     int `json:"ws"`
}

type StatsTraffic struct {
	DatagramsRouted  uint64 `json:"datagrams_routed"`
	UniSpillRouted   uint64 `json:"uni_spill_routed"`
	UniSpillIn       uint64 `json:"uni_spill_in"`
	UniSpillOut      uint64 `json:"uni_spill_out"`
	DroppedSends     uint64 `json:"dropped_sends"`
	RateLimitedDrops uint64 `json:"rate_limited_drops"`
}

type StatsAuth struct {
	UnauthRejections uint64 `json:"unauth_rejections"`
}

type StatsRuntimeMem struct {
	Goroutines     int    `json:"goroutines"`
	HeapAllocBytes uint64 `json:"heap_alloc_bytes"`
	HeapInuseBytes uint64 `json:"heap_inuse_bytes"`
	HeapSysBytes   uint64 `json:"heap_sys_bytes"`
	SysBytes       uint64 `json:"sys_bytes"`
	RSSBytes       uint64 `json:"rss_bytes"`
	NumGC          uint32 `json:"num_gc"`
}

func readNonSTWRuntimeMem() StatsRuntimeMem {
	samples := []metrics.Sample{
		{Name: "/memory/classes/heap/objects:bytes"},
		{Name: "/memory/classes/heap/unused:bytes"},
		{Name: "/memory/classes/heap/free:bytes"},
		{Name: "/memory/classes/heap/released:bytes"},
		{Name: "/memory/classes/total:bytes"},
		{Name: "/gc/cycles/total:gc-cycles"},
	}
	metrics.Read(samples)
	val := func(i int) uint64 {
		if samples[i].Value.Kind() == metrics.KindUint64 {
			return samples[i].Value.Uint64()
		}
		return 0
	}
	heapObjects := val(0)
	heapUnused := val(1)
	heapFree := val(2)
	heapReleased := val(3)
	heapInuse := heapObjects + heapUnused
	heapSys := heapInuse + heapFree + heapReleased
	return StatsRuntimeMem{
		Goroutines:     runtime.NumGoroutine(),
		HeapAllocBytes: heapObjects,
		HeapInuseBytes: heapInuse,
		HeapSysBytes:   heapSys,
		SysBytes:       val(4),
		RSSBytes:       currentRSSBytes(),
		NumGC:          uint32(val(5)),
	}
}

func (s *RelayServer) StatsSnapshot() StatsResponse {
	hm := s.hub.Metrics()
	qm := s.quicGuard.Snapshot()
	tm := s.tcpGuard.Snapshot()
	uniIn := s.uniSpillIn.Load()
	uniOut := s.uniSpillOut.Load()
	return StatsResponse{
		OK:            true,
		UptimeSeconds: time.Since(s.startedAt).Seconds(),
		Rooms: StatsRooms{
			Active: hm.ActiveRooms,
		},
		Peers: StatsPeers{
			Active: hm.ActivePeers,
			WT:     hm.WTPeers,
			WS:     hm.WSPeers,
		},
		QUIC: qm,
		TCP:  tm,
		Traffic: StatsTraffic{
			DatagramsRouted:  hm.DatagramsRouted,
			UniSpillRouted:   uniIn + uniOut,
			UniSpillIn:       uniIn,
			UniSpillOut:      uniOut,
			DroppedSends:     hm.DroppedSends + s.transportDroppedSends.Load(),
			RateLimitedDrops: hm.RateLimitedDrops,
		},
		Auth: StatsAuth{
			UnauthRejections: s.unauthRejections.Load() + hm.AuthRejections,
		},
		Runtime: readNonSTWRuntimeMem(),
	}
}

func (s *RelayServer) handleStats(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s.StatsSnapshot())
}

func (s *RelayServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	rooms, peers, _ := s.hub.Stats()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "rooms": rooms, "peers": peers})
}

func (s *RelayServer) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.adminSecret == "" {
			http.Error(w, "admin disabled", http.StatusForbidden)
			return
		}
		auth := r.Header.Get("Authorization")
		token := strings.TrimPrefix(auth, "Bearer ")
		if auth == token || subtle.ConstantTimeCompare([]byte(token), []byte(s.adminSecret)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *RelayServer) handleAdminRooms(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/internal/rooms/")
	code, action, ok := strings.Cut(rest, "/")
	if !ok || !roomCodeRE.MatchString(code) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")

	if action == "peers" && r.Method == http.MethodGet {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "user_ids": s.hub.RoomPeerUserIDs(code)})
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	switch action {
	case "close":
		var body struct {
			Reason string `json:"reason"`
		}
		if r.Body != nil {
			_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		}
		closed := s.hub.CloseRoom(code, body.Reason)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "closed_peers": closed})
	case "kick":
		var body struct {
			UserID        string `json:"user_id"`
			Reason        string `json:"reason"`
			MembershipSeq uint64 `json:"membership_seq"`
		}
		if r.Body != nil {
			_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		}
		if body.UserID == "" {
			http.Error(w, "user_id required", http.StatusBadRequest)
			return
		}
		kicked := s.hub.KickUserSeq(code, body.UserID, body.Reason, body.MembershipSeq)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "kicked": kicked})
	case "start":
		var payload map[string]any
		if r.Body == nil || json.NewDecoder(io.LimitReader(r.Body, MaxControlFrameBytes)).Decode(&payload) != nil || payload == nil {
			http.Error(w, "start payload required", http.StatusBadRequest)
			return
		}
		notified := s.hub.BroadcastStart(code, payload)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "notified": notified})
	default:
		http.NotFound(w, r)
	}
}

func parseRelayPath(path, prefix string) (profile, code string, ok bool) {
	rest := strings.TrimPrefix(path, prefix)
	profile, code, ok = strings.Cut(rest, "/")
	if !ok || !validProfile(profile) || !roomCodeRE.MatchString(code) {
		return "", "", false
	}
	return profile, code, true
}

func (s *RelayServer) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	profile, code, ok := parseRelayPath(r.URL.Path, "/ws/")
	if !ok {
		http.NotFound(w, r)
		return
	}
	if !s.checkOrigin(r) {
		s.unauthRejections.Add(1)
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}

	var preVerified *TicketClaims
	if qTicket := r.URL.Query().Get("ticket"); qTicket != "" {
		claims, err := s.verifier.Verify(qTicket, profile, code)
		if err != nil {
			s.unauthRejections.Add(1)
			http.Error(w, "relay ticket required", http.StatusUnauthorized)
			return
		}
		preVerified = &claims
	}

	// Always hold an unauthLimiter slot until hub.Register succeeds (including ?ticket=),
	// so revoked/stale query tickets cannot bypass pending connection caps or flood authorize.
	releaseUnauth, allowed := s.unauth.acquire(r.RemoteAddr)
	if !allowed {
		s.unauthRejections.Add(1)
		http.Error(w, "too many pending connections", http.StatusTooManyRequests)
		return
	}
	defer releaseUnauth()

	var originPatterns []string
	if len(s.allowedOrigins) > 0 {
		originPatterns = make([]string, 0, len(s.allowedOrigins))
		for o := range s.allowedOrigins {
			o = strings.TrimPrefix(o, "https://")
			o = strings.TrimPrefix(o, "http://")
			originPatterns = append(originPatterns, o)
		}
	}
	// Clear HTTP server ReadTimeout/WriteTimeout deadlines before hijacking for WebSocket
	// so long-lived gameplay sockets are never cut off by HTTP request timeouts.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Time{})
	_ = rc.SetWriteDeadline(time.Time{})

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: originPatterns,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(int64(maxUniSpillFrameBytes + 64))

	ctx := r.Context()
	var claims TicketClaims
	if preVerified != nil {
		claims = *preVerified
	} else {
		claims, err = s.authenticateWS(ctx, conn, profile, code)
		if err != nil {
			s.unauthRejections.Add(1)
			_ = conn.Close(websocket.StatusCode(4401), "relay ticket required")
			return
		}
	}

	peer := NewPeer(claims, "ws", s.hub.limits)
	if ok, closeCode, closeReason := s.hub.Register(peer); !ok {
		_ = conn.Close(websocket.StatusCode(closeCode), closeReason)
		return
	}
	releaseUnauth()
	if tcpEntry := tcpConnEntryFromContext(ctx); tcpEntry != nil {
		tcpEntry.onPeerAuthenticated()
	}
	defer s.hub.Unregister(peer)

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	doneWrite := make(chan struct{})
	go func() {
		defer close(doneWrite)
		s.wsWriteLoop(runCtx, conn, peer)
		cancel()
	}()

	s.wsReadLoop(runCtx, conn, peer)
	peer.Close(int(websocket.StatusNormalClosure), "")
	<-doneWrite
}

func (s *RelayServer) authenticateWS(ctx context.Context, conn *websocket.Conn, profile, code string) (TicketClaims, error) {
	helloCtx, cancel := context.WithTimeout(ctx, s.hub.limits.HelloTimeout)
	defer cancel()
	msgType, raw, err := conn.Read(helloCtx)
	if err != nil || msgType != websocket.MessageText || len(raw) > MaxControlFrameBytes {
		return TicketClaims{}, ErrInvalidTicket
	}
	return s.verifyHelloPayload(raw, profile, code)
}

func (s *RelayServer) verifyHelloPayload(raw []byte, profile, code string) (TicketClaims, error) {
	var hello struct {
		T      string `json:"t"`
		Type   string `json:"type"`
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(raw, &hello); err != nil {
		return TicketClaims{}, ErrInvalidTicket
	}
	if hello.T != "hello" && hello.Type != "hello" {
		return TicketClaims{}, ErrInvalidTicket
	}
	return s.verifier.Verify(hello.Ticket, profile, code)
}

func (s *RelayServer) wsReadLoop(ctx context.Context, conn *websocket.Conn, peer *Peer) {
	for {
		if peer.IsClosed() {
			return
		}
		readCtx, cancel := context.WithTimeout(ctx, s.hub.limits.IdleTimeout)
		msgType, data, err := conn.Read(readCtx)
		cancel()
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				peer.Close(4408, "idle")
			}
			return
		}
		if peer.IsClosed() {
			return
		}
		if msgType == websocket.MessageBinary {
			s.hub.RouteDatagram(peer, data)
		} else if msgType == websocket.MessageText {
			s.hub.HandleControl(peer, data)
		}
	}
}

func (s *RelayServer) wsWriteLoop(ctx context.Context, conn *websocket.Conn, peer *Peer) {
	writeCtx, cancelWrites := context.WithCancel(ctx)
	defer cancelWrites()
	go func() {
		select {
		case <-peer.Done():
			cancelWrites()
		case <-writeCtx.Done():
		}
	}()

	for {
		controls, datagrams, closed, sig := peer.DrainOutgoing()
		for _, msg := range controls {
			wctx, cancel := context.WithTimeout(ctx, controlWriteTimeout)
			err := conn.Write(wctx, websocket.MessageText, msg)
			cancel()
			if err != nil {
				peer.Close(4408, "control write failed")
				_ = conn.Close(websocket.StatusCode(4408), "control write failed")
				return
			}
		}
		if !closed {
			for _, frame := range datagrams {
				if peer.IsClosed() || ctx.Err() != nil {
					break
				}
				wctx, cancel := context.WithTimeout(writeCtx, controlWriteTimeout)
				err := conn.Write(wctx, websocket.MessageBinary, frame)
				cancel()
				if err != nil {
					s.transportDroppedSends.Add(1)
					if peer.IsClosed() {
						break
					}
					peer.Close(4408, "write failed")
					_ = conn.Close(websocket.StatusCode(4408), "write failed")
					return
				}
			}
		}
		if closed || peer.IsClosed() {
			if !closed {
				moreControls, _, _, latestSig := peer.DrainOutgoing()
				sig = latestSig
				for _, msg := range moreControls {
					wctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
					err := conn.Write(wctx, websocket.MessageText, msg)
					cancel()
					if err != nil {
						break
					}
				}
			}
			code := websocket.StatusNormalClosure
			if sig.Code >= 1000 && sig.Code <= 4999 {
				code = websocket.StatusCode(sig.Code)
			}
			_ = conn.Close(code, sig.Reason)
			return
		}
		select {
		case <-peer.Notify():
		case <-peer.Done():
		case <-ctx.Done():
			_ = conn.Close(websocket.StatusNormalClosure, "")
			return
		}
	}
}

func (s *RelayServer) handleWebTransport(w http.ResponseWriter, r *http.Request) {
	if s.wt == nil {
		http.Error(w, "webtransport not configured", http.StatusServiceUnavailable)
		return
	}
	profile, code, ok := parseRelayPath(r.URL.Path, "/wt/")
	if !ok {
		http.NotFound(w, r)
		return
	}
	if !s.checkOrigin(r) {
		s.unauthRejections.Add(1)
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}

	var preVerified *TicketClaims
	if qTicket := r.URL.Query().Get("ticket"); qTicket != "" {
		claims, err := s.verifier.Verify(qTicket, profile, code)
		if err != nil {
			s.unauthRejections.Add(1)
			http.Error(w, "relay ticket required", http.StatusUnauthorized)
			return
		}
		preVerified = &claims
	}

	releaseUnauth, allowed := s.unauth.acquire(r.RemoteAddr)
	if !allowed {
		s.unauthRejections.Add(1)
		http.Error(w, "too many pending connections", http.StatusTooManyRequests)
		return
	}

	quicEntry := quicConnEntryFromContext(r.Context())
	sess, err := s.wt.Upgrade(w, r)
	if err != nil {
		releaseUnauth()
		profileLabel := ProfileIPv412
		if profile == ProfilePeer16 {
			profileLabel = ProfilePeer16
		}
		log.Printf("arcade-relay: wt upgrade failed (profile=%s)", profileLabel)
		return
	}
	go s.serveWTSession(sess, profile, code, preVerified, releaseUnauth, quicEntry)
}

func (s *RelayServer) serveWTSession(sess *webtransport.Session, profile, code string, preVerified *TicketClaims, releaseUnauth func(), quicEntry *quicConnEntry) {
	defer releaseUnauth()
	defer func() {
		_ = sess.CloseWithError(1000, "")
	}()
	ctx, cancel := context.WithCancel(sess.Context())
	defer cancel()

	helloCtx, helloCancel := context.WithTimeout(ctx, s.hub.limits.HelloTimeout)
	ctrlStream, err := sess.AcceptStream(helloCtx)
	helloCancel()
	if err != nil {
		s.unauthRejections.Add(1)
		_ = sess.CloseWithError(4408, "control stream timeout")
		return
	}
	defer ctrlStream.Close()

	reader := bufio.NewReaderSize(ctrlStream, MaxControlFrameBytes+16)
	var pending []byte
	var claims TicketClaims
	if preVerified != nil {
		claims = *preVerified
	} else {
		_ = ctrlStream.SetReadDeadline(time.Now().Add(s.hub.limits.HelloTimeout))
		line, err := readLineBoundedInto(reader, &pending, MaxControlFrameBytes)
		_ = ctrlStream.SetReadDeadline(time.Time{})
		if err != nil {
			s.unauthRejections.Add(1)
			if errors.Is(err, errControlFrameTooLarge) {
				_ = sess.CloseWithError(4413, "control frame too large")
			} else {
				_ = sess.CloseWithError(4401, "relay ticket required")
			}
			return
		}
		claims, err = s.verifyHelloPayload(line, profile, code)
		if err != nil {
			s.unauthRejections.Add(1)
			_ = sess.CloseWithError(4401, "relay ticket required")
			return
		}
	}

	peer := NewPeer(claims, "wt", s.hub.limits)
	if ok, closeCode, closeReason := s.hub.Register(peer); !ok {
		_ = sess.CloseWithError(webtransport.SessionErrorCode(closeCode), closeReason)
		return
	}
	releaseUnauth()
	if quicEntry != nil {
		quicEntry.onPeerAuthenticated()
		defer quicEntry.onPeerDisconnected()
	}
	defer s.hub.Unregister(peer)

	readCtx, cancelReads := context.WithCancel(ctx)
	defer cancelReads()
	go func() {
		select {
		case <-peer.Done():
			cancelReads()
		case <-ctx.Done():
		}
	}()

	doneWrite := make(chan struct{})
	go func() {
		defer close(doneWrite)
		s.wtWriteLoop(ctx, sess, ctrlStream, peer)
		cancel()
	}()

	go s.wtDatagramReadLoop(readCtx, sess, peer)
	if peer.Claims.Profile == ProfileIPv412 {
		go s.wtUniSpillReadLoop(readCtx, sess, peer)
	}
	s.wtControlReadLoop(readCtx, ctrlStream, reader, &pending, peer)

	peer.Close(1000, "")
	<-doneWrite
}

// readLineBoundedInto appends bytes into *pending until '\n' or limit+1 bytes without discarding
// partial lines on poll read timeouts.
func readLineBoundedInto(r *bufio.Reader, pending *[]byte, limit int) ([]byte, error) {
	for {
		chunk, err := r.ReadSlice('\n')
		if len(*pending)+len(chunk) > limit+1 {
			*pending = (*pending)[:0]
			return nil, errControlFrameTooLarge
		}
		if len(chunk) > 0 {
			*pending = append(*pending, chunk...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			if len(*pending) > limit {
				*pending = (*pending)[:0]
				return nil, errControlFrameTooLarge
			}
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(*pending) > 0 {
				line := append([]byte(nil), bytes.TrimSpace(*pending)...)
				*pending = (*pending)[:0]
				if len(line) == 0 {
					return nil, io.EOF
				}
				return line, nil
			}
			// Preserve *pending on temporary timeout so split lines finish cleanly on the next poll.
			return nil, err
		}
		line := append([]byte(nil), bytes.TrimSpace(*pending)...)
		*pending = (*pending)[:0]
		if len(line) > limit {
			return nil, errControlFrameTooLarge
		}
		if len(line) == 0 {
			return nil, errors.New("empty control line")
		}
		return line, nil
	}
}

func (s *RelayServer) wtControlReadLoop(ctx context.Context, stream *webtransport.Stream, reader *bufio.Reader, pending *[]byte, peer *Peer) {
	pollStep := s.hub.limits.IdleTimeout / 2
	if pollStep <= 0 || pollStep > 2*time.Second {
		pollStep = 2 * time.Second
	}
	if pollStep < 100*time.Millisecond {
		pollStep = 100 * time.Millisecond
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-peer.Done():
			return
		default:
		}
		_ = stream.SetReadDeadline(time.Now().Add(pollStep))
		line, err := readLineBoundedInto(reader, pending, MaxControlFrameBytes)
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				if time.Since(peer.LastActivity()) >= s.hub.limits.IdleTimeout {
					peer.Close(4408, "idle")
					return
				}
				continue
			}
			if errors.Is(err, errControlFrameTooLarge) {
				peer.Close(4413, "control frame too large")
			}
			return
		}
		s.hub.HandleControl(peer, line)
	}
}

func (s *RelayServer) wtDatagramReadLoop(ctx context.Context, sess *webtransport.Session, peer *Peer) {
	for {
		data, err := sess.ReceiveDatagram(ctx)
		if err != nil {
			return
		}
		s.hub.RouteDatagram(peer, data)
	}
}

// wtUniSpillReadLoop accepts fire-and-forget unidirectional streams used for rare oversized
// ipv4_12 frames (> QUIC maxDatagramSize, <= 4096 B payload), framed as [u16 BE len][frame].
// Concurrency is bounded per peer and rate-limited before payload allocation; CancelRead
// always runs so QUIC stream slots never leak.
func (s *RelayServer) wtUniSpillReadLoop(ctx context.Context, sess *webtransport.Session, peer *Peer) {
	sem := make(chan struct{}, maxConcurrentUniSpills)
	for {
		stream, err := sess.AcceptUniStream(ctx)
		if err != nil {
			return
		}
		select {
		case sem <- struct{}{}:
		default:
			stream.CancelRead(0)
			continue
		}
		go func(st *webtransport.ReceiveStream) {
			defer func() {
				st.CancelRead(0)
				<-sem
			}()
			if peer.IsClosed() {
				return
			}
			_ = st.SetReadDeadline(time.Now().Add(5 * time.Second))
			var hdr [2]byte
			if _, err := io.ReadFull(st, hdr[:]); err != nil {
				return
			}
			n := int(binary.BigEndian.Uint16(hdr[:]))
			if n == 0 || n > maxUniSpillFrameBytes {
				peer.Close(4413, "oversized spill frame")
				return
			}
			allowed, kick := peer.AllowDatagram(s.hub.now())
			if !allowed {
				s.hub.rateLimitedDrops.Add(1)
				if kick {
					peer.Close(4429, "rate limit exceeded")
				}
				return
			}
			buf := make([]byte, n)
			if _, err := io.ReadFull(st, buf); err != nil {
				return
			}
			s.uniSpillIn.Add(1)
			s.hub.routePrecheckedDatagram(peer, buf)
			// Consume trailing FIN briefly when the client closes right after writing.
			_ = st.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
			var extra [1]byte
			_, _ = st.Read(extra[:])
		}(stream)
	}
}

func (s *RelayServer) wtWriteLoop(ctx context.Context, sess *webtransport.Session, ctrl *webtransport.Stream, peer *Peer) {
	spillCtx, cancelSpill := context.WithCancel(ctx)
	defer cancelSpill()
	go func() {
		select {
		case <-peer.Done():
			cancelSpill()
		case <-spillCtx.Done():
		}
	}()

	var spillStalled time.Duration
	for {
		controls, datagrams, closed, sig := peer.DrainOutgoing()
		for _, msg := range controls {
			line := append(msg, '\n')
			_ = ctrl.SetWriteDeadline(time.Now().Add(controlWriteTimeout))
			if _, err := ctrl.Write(line); err != nil {
				peer.Close(4408, "control write failed")
				_ = sess.CloseWithError(4408, "control write failed")
				return
			}
		}
		if !closed {
			for i, frame := range datagrams {
				if peer.IsClosed() || ctx.Err() != nil {
					break
				}
				err := sess.SendDatagram(frame)
				if err == nil {
					continue
				}
				if peer.IsClosed() || ctx.Err() != nil {
					break
				}
				var tooLarge *quic.DatagramTooLargeError
				if !errors.As(err, &tooLarge) {
					s.transportDroppedSends.Add(1)
					peer.Close(4408, "datagram write failed")
					_ = sess.CloseWithError(4408, "datagram write failed")
					return
				}
				// Another player chose this frame's size, so it must never cost the receiver its connection.
				if peer.Claims.Profile != ProfileIPv412 || len(frame) > maxUniSpillFrameBytes {
					s.transportDroppedSends.Add(1)
					continue
				}
				started := time.Now()
				if s.sendWTUniSpill(spillCtx, sess, frame) {
					s.uniSpillOut.Add(1)
					spillStalled = 0
					continue
				}
				if peer.IsClosed() || ctx.Err() != nil {
					break
				}
				spillStalled += time.Since(started)
				s.transportDroppedSends.Add(uint64(len(datagrams) - i))
				if spillStalled >= maxSpillStall {
					peer.Close(4408, "spill write stalled")
					_ = sess.CloseWithError(4408, "spill write stalled")
					return
				}
				// Drop the rest of the batch so waiting control messages go out before the next try.
				break
			}
		}
		if closed || peer.IsClosed() {
			if !closed {
				moreControls, _, _, latestSig := peer.DrainOutgoing()
				sig = latestSig
				for _, msg := range moreControls {
					line := append(msg, '\n')
					_ = ctrl.SetWriteDeadline(time.Now().Add(250 * time.Millisecond))
					if _, err := ctrl.Write(line); err != nil {
						break
					}
				}
			}
			code := webtransport.SessionErrorCode(1000)
			if sig.Code >= 0 {
				code = webtransport.SessionErrorCode(sig.Code)
			}
			endWTSession(ctx, sess, ctrl, peer.Claims.Profile, code, sig.Reason)
			return
		}
		select {
		case <-peer.Notify():
		case <-peer.Done():
		case <-ctx.Done():
			_ = sess.CloseWithError(1000, "")
			return
		}
	}
}

// endWTSession says why on the control stream and lets the player's page hang up. CloseWithError resets the
// session's streams along with its close code, and Chrome often reports that as a lost connection without a code,
// so a replaced tab or a kicked player would connect again.
func endWTSession(ctx context.Context, sess *webtransport.Session, ctrl *webtransport.Stream, profile string, code webtransport.SessionErrorCode, reason string) {
	kind := "t"
	if profile == ProfileIPv412 {
		kind = "type"
	}
	line, _ := json.Marshal(map[string]any{kind: "closed", "code": code, "reason": reason})
	_ = ctrl.SetWriteDeadline(time.Now().Add(closeGrace))
	if _, err := ctrl.Write(append(line, '\n')); err == nil {
		select {
		case <-ctx.Done():
		case <-time.After(closeGrace):
		}
	}
	_ = sess.CloseWithError(code, reason)
}

func (s *RelayServer) sendWTUniSpill(ctx context.Context, sess *webtransport.Session, frame []byte) bool {
	uCtx, cancel := context.WithTimeout(ctx, spillAttemptTimeout)
	defer cancel()
	st, err := sess.OpenUniStreamSync(uCtx)
	if err != nil {
		return false
	}
	stopAbort := context.AfterFunc(uCtx, func() {
		st.CancelWrite(0)
		_ = st.SetWriteDeadline(time.Now())
	})
	defer stopAbort()
	_ = st.SetWriteDeadline(time.Now().Add(spillAttemptTimeout))
	buf := make([]byte, 2+len(frame))
	binary.BigEndian.PutUint16(buf[:2], uint16(len(frame)))
	copy(buf[2:], frame)
	if _, err := st.Write(buf); err != nil {
		st.CancelWrite(0)
		return false
	}
	if err := st.Close(); err != nil {
		return false
	}
	return true
}
