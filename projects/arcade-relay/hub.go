package main

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

const (
	MaxRooms                   = 64
	MaxPeersPerRoom            = 18
	Peer16HeaderBytes          = 2
	Peer16MaxPayloadBytes      = 1200
	IPv412HeaderBytes          = 12
	IPv412MaxPayloadBytes      = 4096
	MaxControlFrameBytes       = 4096
	DefaultQueueCap            = 128
	DefaultControlQueueCap     = 64
	DefaultRatePerSec          = 500.0
	DefaultRateBurst           = 1000.0
	DefaultHostRatePerGuest    = 150.0
	DefaultHostBurstPerGuest   = 300.0
	DefaultMaxRateDrops        = 2000
	DefaultRateDropWindow      = 30 * time.Second
	DefaultControlRatePerSec   = 20.0
	DefaultControlRateBurst    = 40.0
	DefaultMaxControlRateDrops = 100
	DefaultHelloTimeout        = 5 * time.Second
	DefaultIdleTimeout         = 60 * time.Second
	RevocationRetention        = 6*time.Hour + 5*time.Minute
	HostPeerID                 = uint16(0)
)

type RelayLimits struct {
	MaxRooms            int
	MaxPeersPerRoom     int
	QueueCap            int
	ControlQueueCap     int
	RatePerSec          float64
	RateBurst           float64
	HostRatePerGuest    float64
	HostBurstPerGuest   float64
	MaxRateDrops        int
	RateDropWindow      time.Duration
	ControlRatePerSec   float64
	ControlRateBurst    float64
	MaxControlRateDrops int
	HelloTimeout        time.Duration
	IdleTimeout         time.Duration
}

func DefaultLimits() RelayLimits {
	return RelayLimits{
		MaxRooms:            MaxRooms,
		MaxPeersPerRoom:     MaxPeersPerRoom,
		QueueCap:            DefaultQueueCap,
		ControlQueueCap:     DefaultControlQueueCap,
		RatePerSec:          DefaultRatePerSec,
		RateBurst:           DefaultRateBurst,
		HostRatePerGuest:    DefaultHostRatePerGuest,
		HostBurstPerGuest:   DefaultHostBurstPerGuest,
		MaxRateDrops:        DefaultMaxRateDrops,
		RateDropWindow:      DefaultRateDropWindow,
		ControlRatePerSec:   DefaultControlRatePerSec,
		ControlRateBurst:    DefaultControlRateBurst,
		MaxControlRateDrops: DefaultMaxControlRateDrops,
		HelloTimeout:        DefaultHelloTimeout,
		IdleTimeout:         DefaultIdleTimeout,
	}
}

const windowBuckets = 30

// windowCounter counts events over an exact recent sliding window using a fixed
// ring of buckets so isolated bursts older than window decay completely to zero.
type windowCounter struct {
	window     time.Duration
	step       time.Duration
	lastBucket int64
	hasBucket  bool
	buckets    [windowBuckets]int
	total      int
}

func newWindowCounter(window time.Duration, now time.Time) windowCounter {
	if window <= 0 {
		window = DefaultRateDropWindow
	}
	step := window / windowBuckets
	if step <= 0 {
		step = time.Millisecond
	}
	return windowCounter{
		window:     window,
		step:       step,
		lastBucket: now.UnixNano() / step.Nanoseconds(),
		hasBucket:  true,
	}
}

func (w *windowCounter) advance(now time.Time) {
	if w.window <= 0 {
		w.window = DefaultRateDropWindow
	}
	if w.step <= 0 {
		w.step = w.window / windowBuckets
		if w.step <= 0 {
			w.step = time.Millisecond
		}
	}
	b := now.UnixNano() / w.step.Nanoseconds()
	if !w.hasBucket {
		w.lastBucket = b
		w.hasBucket = true
		return
	}
	delta := b - w.lastBucket
	if delta <= 0 {
		return
	}
	if delta >= windowBuckets {
		w.buckets = [windowBuckets]int{}
		w.total = 0
		w.lastBucket = b
		return
	}
	for i := int64(1); i <= delta; i++ {
		idx := (w.lastBucket + i) % windowBuckets
		if idx < 0 {
			idx += windowBuckets
		}
		w.total -= w.buckets[idx]
		w.buckets[idx] = 0
	}
	w.lastBucket = b
}

func (w *windowCounter) add(now time.Time) int {
	w.advance(now)
	idx := w.lastBucket % windowBuckets
	if idx < 0 {
		idx += windowBuckets
	}
	w.buckets[idx]++
	w.total++
	return w.total
}

func effectiveDatagramRate(claims TicketClaims, roomMaxPlayers int, limits RelayLimits) (ratePerSec, rateBurst float64) {
	ratePerSec = limits.RatePerSec
	if ratePerSec <= 0 {
		ratePerSec = DefaultRatePerSec
	}
	rateBurst = limits.RateBurst
	if rateBurst <= 0 {
		rateBurst = DefaultRateBurst
	}
	if !claims.Host || limits.HostRatePerGuest <= 0 {
		return ratePerSec, rateBurst
	}
	maxCap := limits.MaxPeersPerRoom
	if maxCap <= 0 {
		maxCap = MaxPeersPerRoom
	}
	players := roomMaxPlayers
	if players <= 0 {
		players = claims.MaxPlayers
	}
	if players < 2 {
		players = 2
	}
	if players > maxCap {
		players = maxCap
	}
	guests := float64(players - 1)
	if hr := guests * limits.HostRatePerGuest; hr > ratePerSec {
		ratePerSec = hr
	}
	burstPerGuest := limits.HostBurstPerGuest
	if burstPerGuest <= 0 {
		burstPerGuest = limits.HostRatePerGuest * 2
	}
	if hb := guests * burstPerGuest; hb > rateBurst {
		rateBurst = hb
	}
	return ratePerSec, rateBurst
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

	lastActivity atomic.Int64
	closedFlag   atomic.Bool

	mu             sync.Mutex
	closed         bool
	closeSig       CloseSignal
	warnedPeer     bool
	ratePerSec     float64
	rateBurst      float64
	tokens         float64
	lastRefill     time.Time
	rateDrops      windowCounter
	ctrlTokens     float64
	lastCtrlRefill time.Time
	ctrlRateDrops  windowCounter
	dropped        int
	controlQueue   [][]byte
	datagramQueue  [][]byte
	notifyCh       chan struct{}
	closeCh        chan struct{}
	limits         RelayLimits
}

func NewPeer(claims TicketClaims, transport string, limits RelayLimits) *Peer {
	if limits.QueueCap <= 0 {
		limits.QueueCap = DefaultQueueCap
	}
	if limits.ControlQueueCap <= 0 {
		limits.ControlQueueCap = DefaultControlQueueCap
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
	if limits.RateDropWindow <= 0 {
		limits.RateDropWindow = DefaultRateDropWindow
	}
	if limits.ControlRatePerSec <= 0 {
		limits.ControlRatePerSec = DefaultControlRatePerSec
	}
	if limits.ControlRateBurst <= 0 {
		limits.ControlRateBurst = DefaultControlRateBurst
	}
	if limits.MaxControlRateDrops <= 0 {
		limits.MaxControlRateDrops = DefaultMaxControlRateDrops
	}
	ratePerSec, rateBurst := effectiveDatagramRate(claims, claims.MaxPlayers, limits)
	now := time.Now()
	p := &Peer{
		Claims:         claims,
		Transport:      transport,
		ratePerSec:     ratePerSec,
		rateBurst:      rateBurst,
		tokens:         rateBurst,
		lastRefill:     now,
		rateDrops:      newWindowCounter(limits.RateDropWindow, now),
		ctrlTokens:     limits.ControlRateBurst,
		lastCtrlRefill: now,
		ctrlRateDrops:  newWindowCounter(limits.RateDropWindow, now),
		notifyCh:       make(chan struct{}, 1),
		closeCh:        make(chan struct{}),
		limits:         limits,
	}
	p.lastActivity.Store(now.UnixNano())
	if claims.Profile == ProfileIPv412 {
		p.IP = claims.IPv4()
		p.IPBytes = claims.IPv4Bytes()
		p.IPText = claims.IPv4Text()
	}
	return p
}

func (p *Peer) UpdateDatagramRate(ratePerSec, rateBurst float64) {
	if ratePerSec <= 0 || rateBurst <= 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if rateBurst > p.rateBurst {
		p.tokens += rateBurst - p.rateBurst
	}
	p.ratePerSec = ratePerSec
	p.rateBurst = rateBurst
	if p.tokens > p.rateBurst {
		p.tokens = p.rateBurst
	}
}

func (p *Peer) DatagramRate() (ratePerSec, rateBurst float64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ratePerSec, p.rateBurst
}

func (p *Peer) IsClosed() bool {
	return p.closedFlag.Load()
}

func (p *Peer) Touch() {
	p.lastActivity.Store(time.Now().UnixNano())
}

func (p *Peer) LastActivity() time.Time {
	return time.Unix(0, p.lastActivity.Load())
}

func (p *Peer) AllowDatagram(now time.Time) (allowed bool, kick bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	elapsed := now.Sub(p.lastRefill).Seconds()
	if elapsed < 0 {
		elapsed = 0
	}
	p.lastRefill = now
	p.tokens += elapsed * p.ratePerSec
	if p.tokens > p.rateBurst {
		p.tokens = p.rateBurst
	}
	if p.tokens >= 1.0 {
		p.tokens -= 1.0
		return true, false
	}
	recentDrops := p.rateDrops.add(now)
	return false, recentDrops > p.limits.MaxRateDrops
}

func (p *Peer) AllowControl(now time.Time) (allowed bool, kick bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	elapsed := now.Sub(p.lastCtrlRefill).Seconds()
	if elapsed < 0 {
		elapsed = 0
	}
	p.lastCtrlRefill = now
	p.ctrlTokens += elapsed * p.limits.ControlRatePerSec
	if p.ctrlTokens > p.limits.ControlRateBurst {
		p.ctrlTokens = p.limits.ControlRateBurst
	}
	if p.ctrlTokens >= 1.0 {
		p.ctrlTokens -= 1.0
		return true, false
	}
	recentDrops := p.ctrlRateDrops.add(now)
	return false, recentDrops > p.limits.MaxControlRateDrops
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
	if len(p.controlQueue) >= p.limits.ControlQueueCap {
		p.closed = true
		p.closedFlag.Store(true)
		p.closeSig = CloseSignal{Code: 4429, Reason: "control queue overflow"}
		p.datagramQueue = nil
		close(p.closeCh)
		p.mu.Unlock()
		p.signal()
		return
	}
	p.controlQueue = append(p.controlQueue, raw)
	p.mu.Unlock()
	p.signal()
}

func (p *Peer) EnqueueDatagram(frame []byte) (dropped bool) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return false
	}
	if len(p.datagramQueue) >= p.limits.QueueCap {
		// Drop oldest datagram on backpressure so gameplay stays low-latency,
		// and clear the evicted slot so the backing array does not pin dropped buffers.
		p.datagramQueue[0] = nil
		p.datagramQueue = p.datagramQueue[1:]
		p.dropped++
		dropped = true
	}
	p.datagramQueue = append(p.datagramQueue, frame)
	p.mu.Unlock()
	p.signal()
	return dropped
}

func (p *Peer) Close(code int, reason string) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.closedFlag.Store(true)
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

type kickRecord struct {
	Seq     uint64    `json:"seq"`
	AtUnix  int64     `json:"at"`
	Expires time.Time `json:"exp"`
}

type persistedRevocations struct {
	ClosedRooms map[string]time.Time             `json:"closed_rooms"`
	BannedUsers map[string]map[string]time.Time  `json:"banned_users"`
	KickedUsers map[string]map[string]kickRecord `json:"kicked_users"`
}

type JoinAuthorizer func(claims TicketClaims) (allow bool, rejectCode int, rejectReason string)

type HubMetrics struct {
	ActiveRooms      int
	ActivePeers      int
	WTPeers          int
	WSPeers          int
	DatagramsRouted  uint64
	DroppedSends     uint64
	RateLimitedDrops uint64
	AuthRejections   uint64
}

type Hub struct {
	mu          sync.RWMutex
	limits      RelayLimits
	rooms       map[string]*roomState
	closedRooms map[string]time.Time
	bannedUsers map[string]map[string]time.Time
	kickedUsers map[string]map[string]kickRecord
	authorizer  JoinAuthorizer
	stateFile   string
	total       int
	lastEmpty   time.Time
	now         func() time.Time

	datagramsRouted  atomic.Uint64
	droppedSends     atomic.Uint64
	rateLimitedDrops atomic.Uint64
	authRejections   atomic.Uint64
}

func NewHub(limits RelayLimits) *Hub {
	if limits.MaxRooms <= 0 {
		limits.MaxRooms = MaxRooms
	}
	if limits.MaxPeersPerRoom <= 0 {
		limits.MaxPeersPerRoom = MaxPeersPerRoom
	}
	if limits.ControlQueueCap <= 0 {
		limits.ControlQueueCap = DefaultControlQueueCap
	}
	now := time.Now
	return &Hub{
		limits:      limits,
		rooms:       make(map[string]*roomState),
		closedRooms: make(map[string]time.Time),
		bannedUsers: make(map[string]map[string]time.Time),
		kickedUsers: make(map[string]map[string]kickRecord),
		lastEmpty:   now(),
		now:         now,
	}
}

func (h *Hub) SetAuthorizer(fn JoinAuthorizer) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.authorizer = fn
}

func (h *Hub) SetStateFile(path string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.stateFile = path
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var snap persistedRevocations
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	if snap.ClosedRooms != nil {
		h.closedRooms = snap.ClosedRooms
	}
	if snap.BannedUsers != nil {
		h.bannedUsers = snap.BannedUsers
	}
	if snap.KickedUsers != nil {
		h.kickedUsers = snap.KickedUsers
	}
	h.pruneRevocationsLocked(h.now())
	return nil
}

func (h *Hub) persistRevocationsLocked() {
	if h.stateFile == "" {
		return
	}
	raw, err := json.Marshal(persistedRevocations{
		ClosedRooms: h.closedRooms,
		BannedUsers: h.bannedUsers,
		KickedUsers: h.kickedUsers,
	})
	if err != nil {
		return
	}
	tmp := h.stateFile + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, h.stateFile)
}

func (h *Hub) pruneRevocationsLocked(now time.Time) {
	for code, exp := range h.closedRooms {
		if now.After(exp) {
			delete(h.closedRooms, code)
		}
	}
	for code, users := range h.bannedUsers {
		for uid, exp := range users {
			if now.After(exp) {
				delete(users, uid)
			}
		}
		if len(users) == 0 {
			delete(h.bannedUsers, code)
		}
	}
	for code, users := range h.kickedUsers {
		for uid, rec := range users {
			if now.After(rec.Expires) {
				delete(users, uid)
			}
		}
		if len(users) == 0 {
			delete(h.kickedUsers, code)
		}
	}
}

func (h *Hub) Stats() (rooms int, peers int, idleSince time.Time) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.rooms), h.total, h.lastEmpty
}

func (h *Hub) Metrics() HubMetrics {
	h.mu.RLock()
	activeRooms := len(h.rooms)
	activePeers := h.total
	wtPeers := 0
	wsPeers := 0
	for _, room := range h.rooms {
		for _, peer := range room.byUser {
			if peer.Transport == "wt" {
				wtPeers++
			} else if peer.Transport == "ws" {
				wsPeers++
			}
		}
	}
	h.mu.RUnlock()
	return HubMetrics{
		ActiveRooms:      activeRooms,
		ActivePeers:      activePeers,
		WTPeers:          wtPeers,
		WSPeers:          wsPeers,
		DatagramsRouted:  h.datagramsRouted.Load(),
		DroppedSends:     h.droppedSends.Load(),
		RateLimitedDrops: h.rateLimitedDrops.Load(),
		AuthRejections:   h.authRejections.Load(),
	}
}

func (h *Hub) RoomPeerUserIDs(code string) []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	room := h.rooms[code]
	if room == nil {
		return []string{}
	}
	ids := make([]string, 0, len(room.byUser))
	for uid := range room.byUser {
		ids = append(ids, uid)
	}
	return ids
}

func (h *Hub) checkLocalRevocationLocked(c TicketClaims, now time.Time) (rejected bool, code int, reason string) {
	h.pruneRevocationsLocked(now)
	if exp, isClosed := h.closedRooms[c.Room]; isClosed && now.Before(exp) {
		return true, 4410, "room is closed"
	}
	if bans := h.bannedUsers[c.Room]; bans != nil {
		if exp, isBanned := bans[c.UserID]; isBanned && now.Before(exp) {
			return true, 4403, "banned from room"
		}
	}
	if kicks := h.kickedUsers[c.Room]; kicks != nil {
		if rec, wasKicked := kicks[c.UserID]; wasKicked && now.Before(rec.Expires) {
			if rec.Seq > 0 {
				if c.MembershipSeq <= rec.Seq {
					return true, 4403, "removed from room"
				}
			} else if c.IssuedAt <= rec.AtUnix {
				return true, 4403, "removed from room"
			}
		}
	}
	return false, 0, ""
}

func (h *Hub) Register(peer *Peer) (ok bool, rejectCode int, rejectReason string) {
	c := peer.Claims
	now := h.now()

	// Check locally cached revocations BEFORE invoking any blocking external authorizer
	// so revoked tickets cannot trigger FastAPI fan-out.
	h.mu.Lock()
	if rejected, code, reason := h.checkLocalRevocationLocked(c, now); rejected {
		h.mu.Unlock()
		h.authRejections.Add(1)
		return false, code, reason
	}
	auth := h.authorizer
	h.mu.Unlock()

	if auth != nil {
		if allow, code, reason := auth(c); !allow {
			if code == 0 {
				code = 4403
			}
			if reason == "" {
				reason = "not a member of this room"
			}
			h.authRejections.Add(1)
			return false, code, reason
		}
	}

	now = h.now()
	h.mu.Lock()
	if rejected, code, reason := h.checkLocalRevocationLocked(c, now); rejected {
		h.mu.Unlock()
		h.authRejections.Add(1)
		return false, code, reason
	}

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
		return false, 4414, "room profile mismatch"
	} else if c.MaxPlayers > room.maxPlayers {
		// Allow host-raised player limits on newer tickets without restarting the room.
		room.maxPlayers = c.MaxPlayers
	}

	// Refuse seat/IP collisions with a different user so an active player can never be silently shadowed.
	if holder := room.bySeat[c.SeatID]; holder != nil && holder.Claims.UserID != c.UserID {
		h.mu.Unlock()
		return false, 4412, "seat already in use"
	}
	if room.profile == ProfileIPv412 {
		if holder := room.byIP[peer.IP]; holder != nil && holder.Claims.UserID != c.UserID {
			h.mu.Unlock()
			return false, 4412, "seat already in use"
		}
	}

	var replaced *Peer
	if prev := room.byUser[c.UserID]; prev != nil {
		// Refuse an older membership ticket from displacing a newer active membership.
		if prev.Claims.MembershipSeq > 0 && c.MembershipSeq > 0 && c.MembershipSeq < prev.Claims.MembershipSeq {
			h.mu.Unlock()
			h.authRejections.Add(1)
			return false, 4403, "stale membership ticket"
		}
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
		return false, 4411, "room is full"
	}

	room.byUser[c.UserID] = peer
	room.bySeat[c.SeatID] = peer
	if room.profile == ProfileIPv412 {
		room.byIP[peer.IP] = peer
	}
	h.total++

	// Keep host datagram limits synced with room maxPlayers (including dynamic raises).
	for _, member := range room.byUser {
		if member.Claims.Host {
			rRate, rBurst := effectiveDatagramRate(member.Claims, capLimit, h.limits)
			member.UpdateDatagramRate(rRate, rBurst)
		}
	}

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
		h.lastEmpty = h.now()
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

func (h *Hub) isRegistered(peer *Peer) bool {
	if peer == nil || peer.IsClosed() {
		return false
	}
	h.mu.RLock()
	room := h.rooms[peer.Claims.Room]
	ok := room != nil && room.byUser[peer.Claims.UserID] == peer
	h.mu.RUnlock()
	return ok
}

func (h *Hub) RouteDatagram(sender *Peer, data []byte) {
	if sender == nil || sender.IsClosed() {
		return
	}
	sender.Touch()
	allowed, kick := sender.AllowDatagram(h.now())
	if !allowed {
		h.rateLimitedDrops.Add(1)
		if kick {
			sender.Close(4429, "rate limit exceeded")
		}
		return
	}
	h.routePrecheckedDatagram(sender, data)
}

func (h *Hub) routePrecheckedDatagram(sender *Peer, data []byte) {
	if sender == nil || sender.IsClosed() {
		return
	}
	sender.Touch()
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
		if !h.isRegistered(sender) {
			return
		}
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
	if room != nil && room.byUser[sender.Claims.UserID] == sender && !sender.IsClosed() {
		target = room.bySeat[dst]
	}
	h.mu.RUnlock()
	if target == nil || target == sender {
		return
	}
	stamped := make([]byte, len(data))
	binary.BigEndian.PutUint16(stamped[:2], sender.Claims.SeatID)
	copy(stamped[2:], data[2:])
	h.datagramsRouted.Add(1)
	if target.EnqueueDatagram(stamped) {
		h.droppedSends.Add(1)
	}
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
		if room != nil && room.byUser[sender.Claims.UserID] == sender && !sender.IsClosed() {
			targets = make([]*Peer, 0, len(room.byUser))
			for _, other := range room.byUser {
				if other != sender {
					targets = append(targets, other)
				}
			}
		}
		h.mu.RUnlock()
		for _, other := range targets {
			h.datagramsRouted.Add(1)
			if other.EnqueueDatagram(stamped) {
				h.droppedSends.Add(1)
			}
		}
		return
	}
	if dstIP == sender.IP {
		return
	}
	h.mu.RLock()
	room := h.rooms[sender.Claims.Room]
	var target *Peer
	if room != nil && room.byUser[sender.Claims.UserID] == sender && !sender.IsClosed() {
		target = room.byIP[dstIP]
	}
	h.mu.RUnlock()
	if target != nil && target != sender {
		h.datagramsRouted.Add(1)
		if target.EnqueueDatagram(stamped) {
			h.droppedSends.Add(1)
		}
	}
}

func (h *Hub) HandleControl(sender *Peer, raw []byte) {
	if !h.isRegistered(sender) {
		return
	}
	sender.Touch()
	if len(raw) > MaxControlFrameBytes {
		sender.Close(4400, "control frame too large")
		return
	}
	allowed, kick := sender.AllowControl(h.now())
	if !allowed {
		h.rateLimitedDrops.Add(1)
		if kick {
			sender.Close(4429, "control rate limit exceeded")
		}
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
	default:
		if len(kind) > 32 {
			kind = kind[:32]
		}
		sender.EnqueueControl(map[string]any{"t": "error", "code": "unknown_message", "detail": kind})
	}
}

func (h *Hub) BroadcastStart(code string, payload map[string]any) int {
	h.mu.RLock()
	room := h.rooms[code]
	var peers []*Peer
	if room != nil {
		peers = make([]*Peer, 0, len(room.byUser))
		for _, p := range room.byUser {
			peers = append(peers, p)
		}
	}
	h.mu.RUnlock()
	for _, p := range peers {
		p.EnqueueControl(payload)
	}
	return len(peers)
}

func (h *Hub) CloseRoom(code, reason string) int {
	if reason == "" {
		reason = "closed_by_host"
	}
	now := h.now()
	h.mu.Lock()
	h.pruneRevocationsLocked(now)
	h.closedRooms[code] = now.Add(RevocationRetention)
	h.persistRevocationsLocked()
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
		h.lastEmpty = now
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
	return h.KickUserSeq(code, userID, reason, 0)
}

// KickUserSeq removes a user and records revocation according to reason:
//   - "banned": permanent ban for the room lifetime (blocks all tickets).
//   - "kicked": revokes membershipSeq (or tickets issued at/before now when seq==0).
//   - "left" / "timeout": disconnects only the matching membershipSeq (never blocks a fast rejoin).
func (h *Hub) KickUserSeq(code, userID, reason string, membershipSeq uint64) bool {
	if reason == "" {
		reason = "kicked"
	}
	now := h.now()
	h.mu.Lock()
	h.pruneRevocationsLocked(now)

	revokedChanged := false
	switch reason {
	case "banned":
		if h.bannedUsers[code] == nil {
			h.bannedUsers[code] = make(map[string]time.Time)
		}
		h.bannedUsers[code][userID] = now.Add(RevocationRetention)
		revokedChanged = true
	case "kicked":
		if h.kickedUsers[code] == nil {
			h.kickedUsers[code] = make(map[string]kickRecord)
		}
		prev := h.kickedUsers[code][userID]
		nextSeq := membershipSeq
		if prev.Seq > nextSeq {
			nextSeq = prev.Seq
		}
		h.kickedUsers[code][userID] = kickRecord{
			Seq:     nextSeq,
			AtUnix:  now.Unix(),
			Expires: now.Add(RevocationRetention),
		}
		revokedChanged = true
	case "left", "timeout":
		// Voluntary leave / timeout revokes only the specific membership sequence if provided;
		// never blocks a same-second rejoin on a fresh membership.
		if membershipSeq > 0 {
			if h.kickedUsers[code] == nil {
				h.kickedUsers[code] = make(map[string]kickRecord)
			}
			prev := h.kickedUsers[code][userID]
			if membershipSeq > prev.Seq {
				h.kickedUsers[code][userID] = kickRecord{
					Seq:     membershipSeq,
					AtUnix:  0,
					Expires: now.Add(RevocationRetention),
				}
				revokedChanged = true
			}
		}
	}
	if revokedChanged {
		h.persistRevocationsLocked()
	}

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
	// An out-of-order late "left"/"timeout"/"kicked" notice for an older membership must not drop a rejoined player.
	if reason != "banned" && membershipSeq > 0 && peer.Claims.MembershipSeq > membershipSeq {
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
		h.lastEmpty = now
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
	closeCode := 4403
	if reason == "left" {
		closeCode = 1000
	} else if reason == "timeout" {
		closeCode = 4408
	}
	peer.Close(closeCode, reason)

	if len(remaining) > 0 {
		left := map[string]any{"t": "left", "peer_id": peer.Claims.SeatID, "reason": reason}
		for _, other := range remaining {
			other.EnqueueControl(left)
		}
	}
	return true
}
