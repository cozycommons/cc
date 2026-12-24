package main

import (
	"encoding/binary"
	"encoding/json"
	"sync"
	"time"
)

const (
	MaxRooms                = 64
	MaxPeersPerRoom         = 18
	Peer16HeaderBytes       = 2
	Peer16MaxPayloadBytes   = 1200
	IPv412HeaderBytes       = 12
	IPv412MaxPayloadBytes   = 4096
	MaxControlFrameBytes    = 4096
	DefaultQueueCap         = 128
	DefaultRatePerSec       = 500.0
	DefaultRateBurst        = 1000.0
	DefaultMaxRateDrops     = 2000
	DefaultHelloTimeout     = 5 * time.Second
	DefaultIdleTimeout      = 60 * time.Second
	HostPeerID              = uint16(0)
)

type RelayLimits struct {
	MaxRooms         int
	MaxPeersPerRoom  int
	QueueCap         int
	RatePerSec       float64
	RateBurst        float64
	MaxRateDrops     int
	HelloTimeout     time.Duration
	IdleTimeout      time.Duration
}

func DefaultLimits() RelayLimits {
	return RelayLimits{
		MaxRooms:        MaxRooms,
		MaxPeersPerRoom: MaxPeersPerRoom,
		QueueCap:        DefaultQueueCap,
		RatePerSec:      DefaultRatePerSec,
		RateBurst:       DefaultRateBurst,
		MaxRateDrops:    DefaultMaxRateDrops,
		HelloTimeout:    DefaultHelloTimeout,
		IdleTimeout:     DefaultIdleTimeout,
	}
}

type CloseSignal struct {
	Code   int
	Reason string
}

type Peer struct {
	Claims    TicketClaims
	Transport string // "wt" or "ws"
	IP        uint32
	IPBytes   [4]byte
	IPText    string

	mu            sync.Mutex
	closed        bool
	closeSig      CloseSignal
	warnedPeer    bool
	tokens        float64
	lastRefill    time.Time
	rateDrops     int
	dropped       int
	controlQueue  [][]byte
	datagramQueue [][]byte
	notifyCh      chan struct{}
	closeCh       chan struct{}
	limits        RelayLimits
}

func NewPeer(claims TicketClaims, transport string, limits RelayLimits) *Peer {
	if limits.QueueCap <= 0 {
		limits.QueueCap = DefaultQueueCap
	}
	if limits.RatePerSec <= 0 {
		limits.RatePerSec = DefaultRatePerSec
	}
	if limits.RateBurst <= 0 {
		limits.RateBurst = DefaultRateBurst
	}
	if limits.MaxRateDrops <= 0 {
		limits.MaxRateDrops = DefaultMaxRateDrops
	}
	p := &Peer{
		Claims:     claims,
		Transport:  transport,
		tokens:     limits.RateBurst,
		lastRefill: time.Now(),
		notifyCh:   make(chan struct{}, 1),
		closeCh:    make(chan struct{}),
		limits:     limits,
	}
	if claims.Profile == ProfileIPv412 {
		p.IP = claims.IPv4()
		p.IPBytes = claims.IPv4Bytes()
		p.IPText = claims.IPv4Text()
	}
	return p
}

func (p *Peer) AllowDatagram(now time.Time) (allowed bool, kick bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	elapsed := now.Sub(p.lastRefill).Seconds()
	if elapsed < 0 {
		elapsed = 0
	}
	p.lastRefill = now
	p.tokens += elapsed * p.limits.RatePerSec
	if p.tokens > p.limits.RateBurst {
		p.tokens = p.limits.RateBurst
	}
	if p.tokens >= 1.0 {
		p.tokens -= 1.0
		return true, false
	}
	p.rateDrops++
	return false, p.rateDrops > p.limits.MaxRateDrops
}

func (p *Peer) EnqueueControl(msg any) {
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.controlQueue = append(p.controlQueue, raw)
	p.mu.Unlock()
	p.signal()
}

func (p *Peer) EnqueueDatagram(frame []byte) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	if len(p.datagramQueue) >= p.limits.QueueCap {
		// Drop oldest datagram on backpressure so gameplay stays low-latency.
		p.datagramQueue = p.datagramQueue[1:]
		p.dropped++
	}
	p.datagramQueue = append(p.datagramQueue, frame)
	p.mu.Unlock()
	p.signal()
}

func (p *Peer) Close(code int, reason string) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.closeSig = CloseSignal{Code: code, Reason: reason}
	p.datagramQueue = nil
	close(p.closeCh)
	p.mu.Unlock()
	p.signal()
}

func (p *Peer) CloseReason() CloseSignal {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closeSig
}

func (p *Peer) Done() <-chan struct{} {
	return p.closeCh
}

func (p *Peer) Notify() <-chan struct{} {
	return p.notifyCh
}

func (p *Peer) DrainOutgoing() (controls [][]byte, datagrams [][]byte, closed bool, sig CloseSignal) {
	p.mu.Lock()
	defer p.mu.Unlock()
	controls = p.controlQueue
	p.controlQueue = nil
	if !p.closed {
		datagrams = p.datagramQueue
		p.datagramQueue = nil
	}
	return controls, datagrams, p.closed, p.closeSig
}

func (p *Peer) signal() {
	select {
	case p.notifyCh <- struct{}{}:
	default:
	}
}

type roomState struct {
	code       string
	profile    string
	maxPlayers int
	byUser     map[string]*Peer
	bySeat     map[uint16]*Peer
	byIP       map[uint32]*Peer
}

type Hub struct {
	mu        sync.RWMutex
	limits    RelayLimits
	rooms     map[string]*roomState
	total     int
	lastEmpty time.Time
}

func NewHub(limits RelayLimits) *Hub {
	if limits.MaxRooms <= 0 {
		limits.MaxRooms = MaxRooms
	}
	if limits.MaxPeersPerRoom <= 0 {
		limits.MaxPeersPerRoom = MaxPeersPerRoom
	}
	return &Hub{
		limits:    limits,
		rooms:     make(map[string]*roomState),
		lastEmpty: time.Now(),
	}
}

func (h *Hub) Stats() (rooms int, peers int, idleSince time.Time) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.rooms), h.total, h.lastEmpty
}

func (h *Hub) Register(peer *Peer) (ok bool, rejectCode int, rejectReason string) {
	c := peer.Claims
	h.mu.Lock()

	room := h.rooms[c.Room]
	if room == nil {
		if len(h.rooms) >= h.limits.MaxRooms {
			h.mu.Unlock()
			return false, 4429, "relay at room capacity"
		}
		room = &roomState{
			code:       c.Room,
			profile:    c.Profile,
			maxPlayers: c.MaxPlayers,
			byUser:     make(map[string]*Peer),
			bySeat:     make(map[uint16]*Peer),
			byIP:       make(map[uint32]*Peer),
		}
		h.rooms[c.Room] = room
	} else if room.profile != c.Profile {
		h.mu.Unlock()
		return false, 4409, "room profile mismatch"
	}

	var replaced *Peer
	if prev := room.byUser[c.UserID]; prev != nil {
		replaced = prev
		delete(room.byUser, c.UserID)
		delete(room.bySeat, prev.Claims.SeatID)
		if room.profile == ProfileIPv412 {
			delete(room.byIP, prev.IP)
		}
		h.total--
	}

	capLimit := room.maxPlayers
	if capLimit <= 0 || capLimit > h.limits.MaxPeersPerRoom {
		capLimit = h.limits.MaxPeersPerRoom
	}
	if len(room.byUser) >= capLimit {
		if len(room.byUser) == 0 {
			delete(h.rooms, c.Room)
		}
		h.mu.Unlock()
		if replaced != nil {
			h.notifyReplaced(replaced)
		}
		return false, 4409, "room is full"
	}

	room.byUser[c.UserID] = peer
	room.bySeat[c.SeatID] = peer
	if room.profile == ProfileIPv412 {
		room.byIP[peer.IP] = peer
	}
	h.total++

	// Snapshot peer list for hello + broadcast notifications outside the lock.
	otherPeers := make([]*Peer, 0, len(room.byUser))
	peerInfos := make([]map[string]any, 0, len(room.byUser))
	for _, other := range room.byUser {
		if other == peer {
			continue
		}
		otherPeers = append(otherPeers, other)
		peerInfos = append(peerInfos, map[string]any{
			"peer_id": other.Claims.SeatID,
			"name":    other.Claims.Name,
			"host":    other.Claims.Host,
		})
	}
	peerCount := len(room.byUser)
	h.mu.Unlock()

	if replaced != nil {
		h.notifyReplaced(replaced)
	}

	if c.Profile == ProfilePeer16 {
		peer.EnqueueControl(map[string]any{
			"t":            "hello",
			"room":         c.Room,
			"peer_id":      c.SeatID,
			"host":         c.Host,
			"host_peer_id": HostPeerID,
			"peers":        peerInfos,
			"transport":    peer.Transport,
			"limits": map[string]any{
				"datagram_bytes": Peer16MaxPayloadBytes,
				"queue":          h.limits.QueueCap,
				"idle_s":         h.limits.IdleTimeout.Seconds(),
			},
		})
		joined := map[string]any{
			"t":       "joined",
			"peer_id": c.SeatID,
			"name":    c.Name,
			"host":    c.Host,
		}
		for _, other := range otherPeers {
			other.EnqueueControl(joined)
		}
	} else {
		// Exact handshake format expected by BO1 rex::system::cozy::Endpoint::OnText / ParseHelloIp.
		peer.EnqueueControl(map[string]any{
			"type":      "hello",
			"ip":        peer.IPText,
			"room":      c.Room,
			"peers":     peerCount,
			"transport": peer.Transport,
		})
	}
	return true, 0, ""
}

func (h *Hub) notifyReplaced(prev *Peer) {
	if prev.Claims.Profile == ProfilePeer16 {
		prev.EnqueueControl(map[string]any{"t": "closed", "reason": "replaced"})
	} else {
		prev.EnqueueControl(map[string]any{"type": "closed", "reason": "replaced"})
	}
	prev.Close(4409, "replaced by a newer connection")
}

func (h *Hub) Unregister(peer *Peer) {
	c := peer.Claims
	h.mu.Lock()
	room := h.rooms[c.Room]
	if room == nil || room.byUser[c.UserID] != peer {
		h.mu.Unlock()
		return
	}
	delete(room.byUser, c.UserID)
	if room.bySeat[c.SeatID] == peer {
		delete(room.bySeat, c.SeatID)
	}
	if room.profile == ProfileIPv412 && room.byIP[peer.IP] == peer {
		delete(room.byIP, peer.IP)
	}
	h.total--
	if h.total <= 0 {
		h.total = 0
		h.lastEmpty = time.Now()
	}
	var remaining []*Peer
	if len(room.byUser) == 0 {
		delete(h.rooms, c.Room)
	} else if room.profile == ProfilePeer16 {
		remaining = make([]*Peer, 0, len(room.byUser))
		for _, other := range room.byUser {
			remaining = append(remaining, other)
		}
	}
	h.mu.Unlock()

	if len(remaining) > 0 {
		left := map[string]any{"t": "left", "peer_id": c.SeatID, "reason": "disconnected"}
		for _, other := range remaining {
			other.EnqueueControl(left)
		}
	}
}

func (h *Hub) RouteDatagram(sender *Peer, data []byte) {
	allowed, kick := sender.AllowDatagram(time.Now())
	if !allowed {
		if kick {
			sender.Close(4429, "rate limit exceeded")
		}
		return
	}
	if sender.Claims.Profile == ProfilePeer16 {
		h.routePeer16(sender, data)
		return
	}
	h.routeIPv412(sender, data)
}

func (h *Hub) routePeer16(sender *Peer, data []byte) {
	if len(data) < Peer16HeaderBytes {
		sender.Close(4400, "datagram missing peer id")
		return
	}
	if len(data)-Peer16HeaderBytes > Peer16MaxPayloadBytes {
		sender.Close(4413, "datagram too large")
		return
	}
	dst := binary.BigEndian.Uint16(data[:2])
	if !sender.Claims.Host && dst != HostPeerID {
		sender.mu.Lock()
		warn := !sender.warnedPeer
		sender.warnedPeer = true
		sender.mu.Unlock()
		if warn {
			sender.EnqueueControl(map[string]any{
				"t":      "error",
				"code":   "guest_to_guest",
				"detail": "Guests may only send to the host (peer 0).",
			})
		}
		return
	}
	if sender.Claims.Host && dst == HostPeerID {
		return
	}

	h.mu.RLock()
	room := h.rooms[sender.Claims.Room]
	var target *Peer
	if room != nil {
		target = room.bySeat[dst]
	}
	h.mu.RUnlock()
	if target == nil || target == sender {
		return
	}
	stamped := make([]byte, len(data))
	binary.BigEndian.PutUint16(stamped[:2], sender.Claims.SeatID)
	copy(stamped[2:], data[2:])
	target.EnqueueDatagram(stamped)
}

func (h *Hub) routeIPv412(sender *Peer, data []byte) {
	if len(data) < IPv412HeaderBytes {
		sender.Close(4400, "frame shorter than 12-byte header")
		return
	}
	if len(data)-IPv412HeaderBytes > IPv412MaxPayloadBytes {
		sender.Close(4413, "datagram too large")
		return
	}
	dstIP := binary.BigEndian.Uint32(data[4:8])
	stamped := make([]byte, len(data))
	copy(stamped[0:4], sender.IPBytes[:])
	copy(stamped[4:], data[4:])

	if isBroadcastIP(dstIP) {
		h.mu.RLock()
		room := h.rooms[sender.Claims.Room]
		var targets []*Peer
		if room != nil {
			targets = make([]*Peer, 0, len(room.byUser))
			for _, other := range room.byUser {
				if other != sender {
					targets = append(targets, other)
				}
			}
		}
		h.mu.RUnlock()
		for _, other := range targets {
			other.EnqueueDatagram(stamped)
		}
		return
	}
	if dstIP == sender.IP {
		return
	}
	h.mu.RLock()
	room := h.rooms[sender.Claims.Room]
	var target *Peer
	if room != nil {
		target = room.byIP[dstIP]
	}
	h.mu.RUnlock()
	if target != nil && target != sender {
		target.EnqueueDatagram(stamped)
	}
}

func (h *Hub) HandleControl(sender *Peer, raw []byte) {
	if len(raw) > MaxControlFrameBytes {
		sender.Close(4400, "control frame too large")
		return
	}
	var msg map[string]any
	if err := json.Unmarshal(raw, &msg); err != nil {
		sender.Close(4400, "invalid control frame")
		return
	}
	if sender.Claims.Profile == ProfileIPv412 {
		kind, _ := msg["type"].(string)
		if kind == "ping" {
			sender.EnqueueControl(map[string]any{"type": "pong"})
		}
		return
	}
	kind, _ := msg["t"].(string)
	switch kind {
	case "ping":
		sender.EnqueueControl(map[string]any{"t": "pong"})
	case "start":
		if !sender.Claims.Host {
			return
		}
		h.broadcastControl(sender.Claims.Room, map[string]any{"t": "start"}, nil)
	default:
		if len(kind) > 32 {
			kind = kind[:32]
		}
		sender.EnqueueControl(map[string]any{"t": "error", "code": "unknown_message", "detail": kind})
	}
}

func (h *Hub) broadcastControl(code string, msg any, skip *Peer) {
	h.mu.RLock()
	room := h.rooms[code]
	var peers []*Peer
	if room != nil {
		peers = make([]*Peer, 0, len(room.byUser))
		for _, p := range room.byUser {
			if p != skip {
				peers = append(peers, p)
			}
		}
	}
	h.mu.RUnlock()
	for _, p := range peers {
		p.EnqueueControl(msg)
	}
}

func (h *Hub) CloseRoom(code, reason string) int {
	if reason == "" {
		reason = "closed_by_host"
	}
	h.mu.Lock()
	room := h.rooms[code]
	if room == nil {
		h.mu.Unlock()
		return 0
	}
	delete(h.rooms, code)
	peers := make([]*Peer, 0, len(room.byUser))
	for _, p := range room.byUser {
		peers = append(peers, p)
	}
	h.total -= len(peers)
	if h.total <= 0 {
		h.total = 0
		h.lastEmpty = time.Now()
	}
	profile := room.profile
	h.mu.Unlock()

	for _, p := range peers {
		if profile == ProfilePeer16 {
			p.EnqueueControl(map[string]any{"t": "closed", "reason": reason})
		} else {
			p.EnqueueControl(map[string]any{"type": "closed", "reason": reason})
		}
		p.Close(4410, reason)
	}
	return len(peers)
}

func (h *Hub) KickUser(code, userID, reason string) bool {
	if reason == "" {
		reason = "kicked"
	}
	h.mu.Lock()
	room := h.rooms[code]
	if room == nil {
		h.mu.Unlock()
		return false
	}
	peer := room.byUser[userID]
	if peer == nil {
		h.mu.Unlock()
		return false
	}
	delete(room.byUser, userID)
	if room.bySeat[peer.Claims.SeatID] == peer {
		delete(room.bySeat, peer.Claims.SeatID)
	}
	if room.profile == ProfileIPv412 && room.byIP[peer.IP] == peer {
		delete(room.byIP, peer.IP)
	}
	h.total--
	if h.total <= 0 {
		h.total = 0
		h.lastEmpty = time.Now()
	}
	profile := room.profile
	var remaining []*Peer
	if len(room.byUser) == 0 {
		delete(h.rooms, code)
	} else if profile == ProfilePeer16 {
		remaining = make([]*Peer, 0, len(room.byUser))
		for _, other := range room.byUser {
			remaining = append(remaining, other)
		}
	}
	h.mu.Unlock()

	if profile == ProfilePeer16 {
		peer.EnqueueControl(map[string]any{"t": "closed", "reason": reason})
	} else {
		peer.EnqueueControl(map[string]any{"type": "closed", "reason": reason})
	}
	peer.Close(4403, reason)

	if len(remaining) > 0 {
		left := map[string]any{"t": "left", "peer_id": peer.Claims.SeatID, "reason": reason}
		for _, other := range remaining {
			other.EnqueueControl(left)
		}
	}
	return true
}
