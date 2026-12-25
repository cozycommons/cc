package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/webtransport-go"
)

const (
	benchFrameInterval = time.Second / 60 // 60 Hz (~16.67 ms)
	benchOneWayDelay   = 15 * time.Millisecond
	benchMSSBytes      = 1200
)

type scheduledUDPPacket struct {
	deliverAt time.Time
	dst       *net.UDPAddr
	data      []byte
}

// lossyUDPProxy forwards real UDP datagrams between a WT client and the relay with
// symmetric one-way propagation delay and optional real packet drops on the server->client path.
type lossyUDPProxy struct {
	clientConn  *net.UDPConn
	relayConn   *net.UDPConn
	oneWayDelay time.Duration
	lossRate    float64
	lossEnabled atomic.Bool

	clientAddrMu sync.Mutex
	clientAddr   *net.UDPAddr

	toRelayCh  chan scheduledUDPPacket
	toClientCh chan scheduledUDPPacket

	closed atomic.Bool
	done   chan struct{}
	wg     sync.WaitGroup
}

func newLossyUDPProxy(relayAddr string, oneWayDelay time.Duration, lossRate float64, seed int64) (*lossyUDPProxy, error) {
	cConn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		return nil, err
	}
	rAddr, err := net.ResolveUDPAddr("udp", relayAddr)
	if err != nil {
		_ = cConn.Close()
		return nil, err
	}
	rConn, err := net.DialUDP("udp", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0}, rAddr)
	if err != nil {
		_ = cConn.Close()
		return nil, err
	}
	p := &lossyUDPProxy{
		clientConn:  cConn,
		relayConn:   rConn,
		oneWayDelay: oneWayDelay,
		lossRate:    lossRate,
		toRelayCh:   make(chan scheduledUDPPacket, 4096),
		toClientCh:  make(chan scheduledUDPPacket, 4096),
		done:        make(chan struct{}),
	}
	rng := rand.New(rand.NewSource(seed))
	p.wg.Add(4)
	go p.readClientLoop()
	go p.readRelayLoop(rng)
	go p.pumpToRelay()
	go p.pumpToClient()
	return p, nil
}

func (p *lossyUDPProxy) Addr() string {
	return p.clientConn.LocalAddr().String()
}

func (p *lossyUDPProxy) SetLossEnabled(v bool) {
	p.lossEnabled.Store(v)
}

func (p *lossyUDPProxy) Close() {
	if p.closed.Swap(true) {
		return
	}
	close(p.done)
	_ = p.clientConn.Close()
	_ = p.relayConn.Close()
	p.wg.Wait()
}

func (p *lossyUDPProxy) readClientLoop() {
	defer p.wg.Done()
	buf := make([]byte, 65535)
	for {
		n, addr, err := p.clientConn.ReadFromUDP(buf)
		if err != nil {
			return
		}
		p.clientAddrMu.Lock()
		p.clientAddr = addr
		p.clientAddrMu.Unlock()

		pkt := make([]byte, n)
		copy(pkt, buf[:n])
		select {
		case p.toRelayCh <- scheduledUDPPacket{deliverAt: time.Now().Add(p.oneWayDelay), data: pkt}:
		case <-p.done:
			return
		}
	}
}

func (p *lossyUDPProxy) readRelayLoop(rng *rand.Rand) {
	defer p.wg.Done()
	buf := make([]byte, 65535)
	for {
		n, err := p.relayConn.Read(buf)
		if err != nil {
			return
		}
		if p.lossEnabled.Load() && p.lossRate > 0 && rng.Float64() < p.lossRate {
			// Drop the real UDP datagram on the wire; quic-go handles it natively.
			continue
		}
		p.clientAddrMu.Lock()
		dst := p.clientAddr
		p.clientAddrMu.Unlock()
		if dst == nil {
			continue
		}
		pkt := make([]byte, n)
		copy(pkt, buf[:n])
		select {
		case p.toClientCh <- scheduledUDPPacket{deliverAt: time.Now().Add(p.oneWayDelay), dst: dst, data: pkt}:
		case <-p.done:
			return
		}
	}
}

func (p *lossyUDPProxy) pumpToRelay() {
	defer p.wg.Done()
	for {
		select {
		case <-p.done:
			return
		case pkt := <-p.toRelayCh:
			if wait := time.Until(pkt.deliverAt); wait > 0 {
				t := time.NewTimer(wait)
				select {
				case <-t.C:
				case <-p.done:
					t.Stop()
					return
				}
			}
			_, _ = p.relayConn.Write(pkt.data)
		}
	}
}

func (p *lossyUDPProxy) pumpToClient() {
	defer p.wg.Done()
	for {
		select {
		case <-p.done:
			return
		case pkt := <-p.toClientCh:
			if wait := time.Until(pkt.deliverAt); wait > 0 {
				t := time.NewTimer(wait)
				select {
				case <-t.C:
				case <-p.done:
					t.Stop()
					return
				}
			}
			_, _ = p.clientConn.WriteToUDP(pkt.data, pkt.dst)
		}
	}
}

type scheduledTCPChunk struct {
	deliverAt time.Time
	data      []byte
}

// lossyTCPProxy proxies a real TCP WebSocket stream with symmetric one-way propagation delay
// and a conservative RFC 8985 RACK / RFC 6298 RTO segment-loss + strict FIFO head-of-line
// stall model on the server->client path (usable without root/CAP_NET_ADMIN).
type lossyTCPProxy struct {
	ln          net.Listener
	targetAddr  string
	oneWayDelay time.Duration
	lossRate    float64
	lossEnabled atomic.Bool
	seed        int64

	closed atomic.Bool
	done   chan struct{}
	wg     sync.WaitGroup
}

func newLossyTCPProxy(targetAddr string, oneWayDelay time.Duration, lossRate float64, seed int64) (*lossyTCPProxy, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	p := &lossyTCPProxy{
		ln:          ln,
		targetAddr:  targetAddr,
		oneWayDelay: oneWayDelay,
		lossRate:    lossRate,
		seed:        seed,
		done:        make(chan struct{}),
	}
	p.wg.Add(1)
	go p.acceptLoop()
	return p, nil
}

func (p *lossyTCPProxy) Addr() string {
	return p.ln.Addr().String()
}

func (p *lossyTCPProxy) SetLossEnabled(v bool) {
	p.lossEnabled.Store(v)
}

func (p *lossyTCPProxy) Close() {
	if p.closed.Swap(true) {
		return
	}
	close(p.done)
	_ = p.ln.Close()
	p.wg.Wait()
}

func (p *lossyTCPProxy) acceptLoop() {
	defer p.wg.Done()
	for {
		clientConn, err := p.ln.Accept()
		if err != nil {
			return
		}
		serverConn, err := net.Dial("tcp", p.targetAddr)
		if err != nil {
			_ = clientConn.Close()
			continue
		}
		if tc, ok := clientConn.(*net.TCPConn); ok {
			_ = tc.SetNoDelay(true)
		}
		if tc, ok := serverConn.(*net.TCPConn); ok {
			_ = tc.SetNoDelay(true)
		}
		p.wg.Add(1)
		go func(c, s net.Conn) {
			defer p.wg.Done()
			p.proxyConn(c, s)
		}(clientConn, serverConn)
	}
}

func (p *lossyTCPProxy) proxyConn(clientConn, serverConn net.Conn) {
	defer clientConn.Close()
	defer serverConn.Close()

	connDone := make(chan struct{})
	var closeOnce sync.Once
	stopConn := func() {
		closeOnce.Do(func() {
			close(connDone)
			_ = clientConn.Close()
			_ = serverConn.Close()
		})
	}
	go func() {
		select {
		case <-p.done:
			stopConn()
		case <-connDone:
		}
	}()

	var wg sync.WaitGroup
	wg.Add(4)

	// Client -> Server: symmetric propagation delay, no loss (matches UDP proxy).
	c2sCh := make(chan scheduledTCPChunk, 4096)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-connDone:
				return
			case chunk, ok := <-c2sCh:
				if !ok {
					return
				}
				if wait := time.Until(chunk.deliverAt); wait > 0 {
					t := time.NewTimer(wait)
					select {
					case <-t.C:
					case <-connDone:
						t.Stop()
						return
					}
				}
				if _, err := serverConn.Write(chunk.data); err != nil {
					stopConn()
					return
				}
			}
		}
	}()
	go func() {
		defer wg.Done()
		defer stopConn()
		buf := make([]byte, 16*1024)
		for {
			n, err := clientConn.Read(buf)
			if err != nil {
				close(c2sCh)
				return
			}
			cp := make([]byte, n)
			copy(cp, buf[:n])
			select {
			case c2sCh <- scheduledTCPChunk{deliverAt: time.Now().Add(p.oneWayDelay), data: cp}:
			case <-connDone:
				return
			}
		}
	}()

	// Server -> Client: MSS-chunked TCP stream with conservative RACK/RTO loss + FIFO HoL blocking.
	s2cCh := make(chan scheduledTCPChunk, 4096)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-connDone:
				return
			case chunk, ok := <-s2cCh:
				if !ok {
					return
				}
				if wait := time.Until(chunk.deliverAt); wait > 0 {
					t := time.NewTimer(wait)
					select {
					case <-t.C:
					case <-connDone:
						t.Stop()
						return
					}
				}
				if _, err := clientConn.Write(chunk.data); err != nil {
					stopConn()
					return
				}
			}
		}
	}()
	go func() {
		defer wg.Done()
		defer stopConn()
		rng := rand.New(rand.NewSource(p.seed))
		rtt := 2 * p.oneWayDelay
		// Optimistic Linux RACK fast-retransmit recovery: 1.5 * RTT (detection + retransmit).
		rackStall := rtt + rtt/2
		const linuxRTOMin = 200 * time.Millisecond

		var holUnlockAt time.Time
		buf := make([]byte, 16*1024)
		for {
			n, err := serverConn.Read(buf)
			if err != nil {
				close(s2cCh)
				return
			}
			now := time.Now()
			for off := 0; off < n; off += benchMSSBytes {
				end := off + benchMSSBytes
				if end > n {
					end = n
				}
				seg := make([]byte, end-off)
				copy(seg, buf[off:end])

				deliverAt := now.Add(p.oneWayDelay)
				if p.lossEnabled.Load() && p.lossRate > 0 && rng.Float64() < p.lossRate {
					extra := rackStall
					// Consecutive loss of the retransmission itself falls back to RFC 6298 RTO.
					if rng.Float64() < p.lossRate {
						extra += linuxRTOMin
					}
					deliverAt = now.Add(p.oneWayDelay + extra)
				}
				// Strict TCP byte-stream FIFO ordering: subsequent segments cannot be delivered
				// to the application until the lost segment completes retransmission.
				if deliverAt.Before(holUnlockAt) {
					deliverAt = holUnlockAt
				}
				holUnlockAt = deliverAt

				select {
				case s2cCh <- scheduledTCPChunk{deliverAt: deliverAt, data: seg}:
				case <-connDone:
					return
				}
			}
		}
	}()

	wg.Wait()
}

type benchWorkload struct {
	name      string
	profile   string
	frameSize int // total wire bytes including profile header
	uniSpill  bool
}

type benchStats struct {
	Sent        int
	Received    int
	DeliveryPct float64
	P50         time.Duration
	P95         time.Duration
	P99         time.Duration
	Max         time.Duration
	Jitter      time.Duration
	UniSpillOut uint64
}

func computeBenchStats(sent int, latencies []time.Duration, uniSpillOut uint64) benchStats {
	st := benchStats{
		Sent:        sent,
		Received:    len(latencies),
		UniSpillOut: uniSpillOut,
	}
	if sent > 0 {
		st.DeliveryPct = float64(len(latencies)) * 100.0 / float64(sent)
	}
	if len(latencies) == 0 {
		return st
	}
	// RFC 3550-style mean absolute consecutive latency delta (arrival order).
	if len(latencies) > 1 {
		var sumDiff float64
		for i := 1; i < len(latencies); i++ {
			sumDiff += math.Abs(float64(latencies[i] - latencies[i-1]))
		}
		st.Jitter = time.Duration(sumDiff / float64(len(latencies)-1))
	}
	sorted := append([]time.Duration(nil), latencies...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	pct := func(p float64) time.Duration {
		idx := int(math.Ceil(p*float64(len(sorted)))) - 1
		if idx < 0 {
			idx = 0
		}
		if idx >= len(sorted) {
			idx = len(sorted) - 1
		}
		return sorted[idx]
	}
	st.P50 = pct(0.50)
	st.P95 = pct(0.95)
	st.P99 = pct(0.99)
	st.Max = sorted[len(sorted)-1]
	return st
}

func buildBenchFrame(w benchWorkload, seq uint32, sentUnixNano int64) []byte {
	frame := make([]byte, w.frameSize)
	if w.profile == ProfilePeer16 {
		// Sender is host (0), destination is guest (1).
		binary.BigEndian.PutUint16(frame[0:2], 1)
		binary.BigEndian.PutUint32(frame[2:6], seq)
		binary.BigEndian.PutUint64(frame[6:14], uint64(sentUnixNano))
		return frame
	}
	// ProfileIPv412: sender seat 1 -> receiver seat 2.
	binary.BigEndian.PutUint32(frame[0:4], IPv4SubnetPrefixU32|1)
	binary.BigEndian.PutUint32(frame[4:8], IPv4SubnetPrefixU32|2)
	binary.BigEndian.PutUint16(frame[8:10], 3074)
	binary.BigEndian.PutUint16(frame[10:12], 3074)
	binary.BigEndian.PutUint32(frame[12:16], seq)
	binary.BigEndian.PutUint64(frame[16:24], uint64(sentUnixNano))
	return frame
}

func parseBenchFrameTimestamp(w benchWorkload, frame []byte) (uint32, int64, bool) {
	if len(frame) != w.frameSize {
		return 0, 0, false
	}
	off := Peer16HeaderBytes
	if w.profile == ProfileIPv412 {
		off = IPv412HeaderBytes
	}
	seq := binary.BigEndian.Uint32(frame[off : off+4])
	ts := int64(binary.BigEndian.Uint64(frame[off+4 : off+12]))
	return seq, ts, true
}

func benchFrameCount() int {
	raw := strings.TrimSpace(os.Getenv("RELAY_BENCH_FRAMES"))
	if raw == "" {
		return 120 // 2.0 seconds at 60 Hz per scenario
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 30 || n > 3000 {
		return 120
	}
	return n
}

func runWTBenchScenario(t *testing.T, w benchWorkload, lossRate float64, frames int, seed int64) benchStats {
	t.Helper()
	relay, wtAddr, wsBase, _, cleanup := startTestRelay(t, "bench-wt-secret-0123456789abcdef", "")
	defer cleanup()

	proxy, err := newLossyUDPProxy(wtAddr, benchOneWayDelay, lossRate, seed)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	roomCode := "bench-wt-room"
	now := time.Now().Unix()
	senderSeat := uint16(0)
	recvSeat := uint16(1)
	if w.profile == ProfileIPv412 {
		senderSeat = 1
		recvSeat = 2
	}
	senderTok, err := relay.verifier.Issue(TicketClaims{
		Room: roomCode, UserID: "bench-sender", IssuedAt: now, ExpiresAt: now + 120,
		Profile: w.profile, SeatID: senderSeat, Host: true, Name: "Sender", MaxPlayers: 4,
	})
	if err != nil {
		t.Fatal(err)
	}
	recvTok, err := relay.verifier.Issue(TicketClaims{
		Room: roomCode, UserID: "bench-recv", IssuedAt: now, ExpiresAt: now + 120,
		Profile: w.profile, SeatID: recvSeat, Host: false, Name: "Recv", MaxPlayers: 4,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Sender connects directly to the relay over local WS (zero delay/loss on sender side).
	senderWS, _, err := websocket.Dial(ctx, wsBase+"/ws/"+w.profile+"/"+roomCode+"?ticket="+senderTok, nil)
	if err != nil {
		t.Fatalf("WT bench sender WS dial: %v", err)
	}
	defer senderWS.CloseNow()
	if _, _, err := senderWS.Read(ctx); err != nil {
		t.Fatalf("WT bench sender hello: %v", err)
	}

	// Receiver connects via real WebTransport through lossyUDPProxy.
	recvSess := dialWT(t, ctx, "https://"+proxy.Addr()+"/wt/"+w.profile+"/"+roomCode)
	defer recvSess.CloseWithError(0, "bench done")
	recvCtrl, err := recvSess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatalf("WT bench recv OpenStreamSync: %v", err)
	}
	helloKey := "t"
	if w.profile == ProfileIPv412 {
		helloKey = "type"
	}
	hMsg, _ := json.Marshal(map[string]string{helloKey: "hello", "ticket": recvTok})
	if _, err := recvCtrl.Write(append(hMsg, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(recvCtrl).ReadBytes('\n'); err != nil {
		t.Fatalf("WT bench recv hello ack: %v", err)
	}

	benchStart := time.Now()
	// Warm up 5 frames at 0% loss so QUIC PMTU / datagram size settles before measuring.
	for i := 0; i < 5; i++ {
		if err := senderWS.Write(ctx, websocket.MessageBinary, buildBenchFrame(w, 0xffffffff, time.Since(benchStart).Nanoseconds())); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Millisecond)
	}

	var (
		latMu     sync.Mutex
		latencies = make([]time.Duration, 0, frames)
		recvDone  = make(chan struct{})
		recvWG    sync.WaitGroup
	)
	recvCtx, recvCancel := context.WithCancel(ctx)
	defer recvCancel()

	if !w.uniSpill {
		recvWG.Add(1)
		go func() {
			defer recvWG.Done()
			for {
				data, err := recvSess.ReceiveDatagram(recvCtx)
				if err != nil {
					return
				}
				seq, sentOff, ok := parseBenchFrameTimestamp(w, data)
				if !ok || seq == 0xffffffff {
					continue
				}
				lat := time.Since(benchStart) - time.Duration(sentOff)
				latMu.Lock()
				latencies = append(latencies, lat)
				got := len(latencies)
				latMu.Unlock()
				if got >= frames {
					select {
					case <-recvDone:
					default:
						close(recvDone)
					}
				}
			}
		}()
	} else {
		recvWG.Add(1)
		go func() {
			defer recvWG.Done()
			var streamWG sync.WaitGroup
			defer streamWG.Wait()
			for {
				u, err := recvSess.AcceptUniStream(recvCtx)
				if err != nil {
					return
				}
				// Read each QUIC uni-stream concurrently so one lost stream never stalls others.
				streamWG.Add(1)
				go func(st *webtransport.ReceiveStream) {
					defer streamWG.Done()
					defer st.CancelRead(0)
					var hdr [2]byte
					if _, err := io.ReadFull(st, hdr[:]); err != nil {
						return
					}
					n := int(binary.BigEndian.Uint16(hdr[:]))
					if n != w.frameSize {
						return
					}
					buf := make([]byte, n)
					if _, err := io.ReadFull(st, buf); err != nil {
						return
					}
					seq, sentOff, ok := parseBenchFrameTimestamp(w, buf)
					if !ok || seq == 0xffffffff {
						return
					}
					lat := time.Since(benchStart) - time.Duration(sentOff)
					latMu.Lock()
					latencies = append(latencies, lat)
					got := len(latencies)
					latMu.Unlock()
					if got >= frames {
						select {
						case <-recvDone:
						default:
							close(recvDone)
						}
					}
				}(u)
			}
		}()
	}

	// Drain warmup frames briefly, then enable packet loss and start the 60 Hz measurement stream.
	time.Sleep(80 * time.Millisecond)
	proxy.SetLossEnabled(true)

	ticker := time.NewTicker(benchFrameInterval)
	defer ticker.Stop()
	for i := 0; i < frames; i++ {
		<-ticker.C
		frame := buildBenchFrame(w, uint32(i), time.Since(benchStart).Nanoseconds())
		if err := senderWS.Write(ctx, websocket.MessageBinary, frame); err != nil {
			t.Fatalf("WT bench write frame %d: %v", i, err)
		}
	}

	drainWait := 350 * time.Millisecond
	if w.uniSpill {
		drainWait = 700 * time.Millisecond
	}
	select {
	case <-recvDone:
	case <-time.After(drainWait):
	}
	recvCancel()
	_ = recvSess.CloseWithError(0, "bench complete")
	recvWG.Wait()

	snap := relay.StatsSnapshot()
	latMu.Lock()
	res := computeBenchStats(frames, latencies, snap.Traffic.UniSpillOut)
	latMu.Unlock()
	return res
}

func runWSBenchScenario(t *testing.T, w benchWorkload, lossRate float64, frames int, seed int64) benchStats {
	t.Helper()
	verifier, err := NewTicketVerifier("bench-ws-secret-0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(DefaultLimits())
	relay := NewRelayServer(hub, verifier, []string{"https://play.cozycommons.dev"}, "")
	wsSrv := httptest.NewServer(relay.Handler())
	defer wsSrv.Close()

	directWSBase := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	targetAddr := strings.TrimPrefix(wsSrv.URL, "http://")

	proxy, err := newLossyTCPProxy(targetAddr, benchOneWayDelay, lossRate, seed)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	roomCode := "bench-ws-room"
	now := time.Now().Unix()
	senderSeat := uint16(0)
	recvSeat := uint16(1)
	if w.profile == ProfileIPv412 {
		senderSeat = 1
		recvSeat = 2
	}
	senderTok, _ := verifier.Issue(TicketClaims{
		Room: roomCode, UserID: "bench-sender", IssuedAt: now, ExpiresAt: now + 120,
		Profile: w.profile, SeatID: senderSeat, Host: true, Name: "Sender", MaxPlayers: 4,
	})
	recvTok, _ := verifier.Issue(TicketClaims{
		Room: roomCode, UserID: "bench-recv", IssuedAt: now, ExpiresAt: now + 120,
		Profile: w.profile, SeatID: recvSeat, Host: false, Name: "Recv", MaxPlayers: 4,
	})

	senderWS, _, err := websocket.Dial(ctx, directWSBase+"/ws/"+w.profile+"/"+roomCode+"?ticket="+senderTok, nil)
	if err != nil {
		t.Fatalf("WS bench sender dial: %v", err)
	}
	defer senderWS.CloseNow()
	if _, _, err := senderWS.Read(ctx); err != nil {
		t.Fatalf("WS bench sender hello: %v", err)
	}

	recvWS, _, err := websocket.Dial(ctx, "ws://"+proxy.Addr()+"/ws/"+w.profile+"/"+roomCode+"?ticket="+recvTok, &websocket.DialOptions{
		HTTPClient: &http.Client{Timeout: 5 * time.Second},
	})
	if err != nil {
		t.Fatalf("WS bench recv dial: %v", err)
	}
	defer recvWS.CloseNow()
	if _, _, err := recvWS.Read(ctx); err != nil {
		t.Fatalf("WS bench recv hello: %v", err)
	}

	benchStart := time.Now()
	var (
		latMu     sync.Mutex
		latencies = make([]time.Duration, 0, frames)
		recvDone  = make(chan struct{})
		recvWG    sync.WaitGroup
	)
	recvCtx, recvCancel := context.WithCancel(ctx)
	defer recvCancel()

	recvWG.Add(1)
	go func() {
		defer recvWG.Done()
		for {
			mt, data, err := recvWS.Read(recvCtx)
			if err != nil {
				return
			}
			if mt != websocket.MessageBinary {
				continue
			}
			seq, sentOff, ok := parseBenchFrameTimestamp(w, data)
			if !ok || seq == 0xffffffff {
				continue
			}
			lat := time.Since(benchStart) - time.Duration(sentOff)
			latMu.Lock()
			latencies = append(latencies, lat)
			got := len(latencies)
			latMu.Unlock()
			if got >= frames {
				select {
				case <-recvDone:
				default:
					close(recvDone)
				}
				return
			}
		}
	}()

	proxy.SetLossEnabled(true)

	ticker := time.NewTicker(benchFrameInterval)
	defer ticker.Stop()
	for i := 0; i < frames; i++ {
		<-ticker.C
		frame := buildBenchFrame(w, uint32(i), time.Since(benchStart).Nanoseconds())
		if err := senderWS.Write(ctx, websocket.MessageBinary, frame); err != nil {
			t.Fatalf("WS bench write frame %d: %v", i, err)
		}
	}

	select {
	case <-recvDone:
	case <-time.After(1500 * time.Millisecond):
	}
	recvCancel()
	_ = recvWS.CloseNow()
	recvWG.Wait()

	latMu.Lock()
	res := computeBenchStats(frames, latencies, 0)
	latMu.Unlock()
	return res
}

func fmtMS(d time.Duration) string {
	return fmt.Sprintf("%.1f ms", float64(d.Microseconds())/1000.0)
}

func TestWTvsWSHeadOfLineBenchmark(t *testing.T) {
	frames := benchFrameCount()
	workloads := []benchWorkload{
		{name: "peer16 200B", profile: ProfilePeer16, frameSize: 200, uniSpill: false},
		{name: "peer16 1202B", profile: ProfilePeer16, frameSize: 1202, uniSpill: false},
		{name: "ipv4_12 3200B (uni-spill)", profile: ProfileIPv412, frameSize: 3200, uniSpill: true},
	}
	lossRates := []float64{0.00, 0.02, 0.05}

	var rows []string
	rows = append(rows, fmt.Sprintf("WT vs WS 60 Hz Benchmark (%d frames/scenario, 15 ms one-way / 30 ms RTT):", frames))
	rows = append(rows, "| Workload | Loss | Transport | Delivery | p50 | p95 | p99 | Max | Jitter |")
	rows = append(rows, "| --- | --- | --- | --- | --- | --- | --- | --- | --- |")

	for wi, w := range workloads {
		for li, loss := range lossRates {
			seed := int64(202600 + wi*100 + li*10 + 7)
			wtRes := runWTBenchScenario(t, w, loss, frames, seed)
			wsRes := runWSBenchScenario(t, w, loss, frames, seed)

			lossLabel := fmt.Sprintf("%.0f%%", loss*100)
			wtRow := fmt.Sprintf("| %s | %s | WebTransport (UDP) | %.1f%% (%d/%d) | %s | %s | %s | %s | %s |",
				w.name, lossLabel, wtRes.DeliveryPct, wtRes.Received, wtRes.Sent, fmtMS(wtRes.P50), fmtMS(wtRes.P95), fmtMS(wtRes.P99), fmtMS(wtRes.Max), fmtMS(wtRes.Jitter))
			wsRow := fmt.Sprintf("| %s | %s | WebSocket (TCP) | %.1f%% (%d/%d) | %s | %s | %s | %s | %s |",
				w.name, lossLabel, wsRes.DeliveryPct, wsRes.Received, wsRes.Sent, fmtMS(wsRes.P50), fmtMS(wsRes.P95), fmtMS(wsRes.P99), fmtMS(wsRes.Max), fmtMS(wsRes.Jitter))
			rows = append(rows, wtRow, wsRow)
			t.Log(wtRow)
			t.Log(wsRow)

			// Verify protocol correctness invariants.
			if w.uniSpill && wtRes.UniSpillOut == 0 {
				t.Fatalf("%s (%s): expected ipv4_12 3200B to route via WT uni-spill, got UniSpillOut=0", w.name, lossLabel)
			}
			if !w.uniSpill && wtRes.UniSpillOut != 0 {
				t.Fatalf("%s (%s): expected %s to fit in unreliable QUIC datagrams, got UniSpillOut=%d", w.name, lossLabel, w.name, wtRes.UniSpillOut)
			}
			if loss == 0 {
				if wtRes.DeliveryPct < 98.0 || wsRes.DeliveryPct < 98.0 {
					t.Fatalf("%s (0%% loss): unexpected packet loss wt=%.1f%% ws=%.1f%%", w.name, wtRes.DeliveryPct, wsRes.DeliveryPct)
				}
			}
			if !w.uniSpill && loss >= 0.02 {
				if wtRes.DeliveryPct < 80.0 {
					t.Fatalf("%s (%s): WT delivery unexpectedly low: %.1f%%", w.name, lossLabel, wtRes.DeliveryPct)
				}
				if wtRes.P95 >= wsRes.P95 {
					t.Fatalf("%s (%s): expected WT unreliable datagrams to beat WS TCP HoL p95 (wt p95=%v >= ws p95=%v)",
						w.name, lossLabel, wtRes.P95, wsRes.P95)
				}
			}
			if !w.uniSpill && loss >= 0.05 {
				if wtRes.P99 >= wsRes.P99 {
					t.Fatalf("%s (%s): expected WT unreliable datagrams to eliminate TCP HoL tail spikes (wt p99=%v >= ws p99=%v)",
						w.name, lossLabel, wtRes.P99, wsRes.P99)
				}
				if wtRes.Jitter >= wsRes.Jitter {
					t.Fatalf("%s (%s): expected WT jitter < WS jitter under 5%% loss (wt=%v >= ws=%v)",
						w.name, lossLabel, wtRes.Jitter, wsRes.Jitter)
				}
			}
			if w.uniSpill && loss >= 0.05 {
				// Independent QUIC uni-streams isolate per-frame retransmission so median frames stay unblocked.
				if wtRes.DeliveryPct < 98.0 {
					t.Fatalf("%s (%s): expected reliable WT uni-spill delivery >= 98%%, got %.1f%%", w.name, lossLabel, wtRes.DeliveryPct)
				}
				if wtRes.P50 >= wsRes.P95 {
					t.Fatalf("%s (%s): expected WT uni-spill p50 (%v) well below WS TCP HoL p95 (%v)",
						w.name, lossLabel, wtRes.P50, wsRes.P95)
				}
			}
		}
	}

	t.Log("\n" + strings.Join(rows, "\n"))
}
