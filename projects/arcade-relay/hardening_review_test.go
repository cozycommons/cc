package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

func TestTCPConnectionLimitsAndWebSocketSurvival(t *testing.T) {
	verifier, err := NewTicketVerifier("tcp-guard-secret-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(DefaultLimits())
	relay := NewRelayServer(hub, verifier, []string{"https://play.cozycommons.dev"}, "tcp-admin")
	relay.tcpGuard = newTCPConnGuard(TCPGuardLimits{
		MaxBareTotal:      16,
		MaxBarePerIP:      4,
		MaxTotalConns:     32,
		MaxTotalPerIP:     12,
		ReadHeaderTimeout: 150 * time.Millisecond,
		ReadTimeout:       200 * time.Millisecond,
		WriteTimeout:      200 * time.Millisecond,
		IdleTimeout:       250 * time.Millisecond,
		MaxHeaderBytes:    4096,
	})

	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	guardedLn := relay.WrapTCPListener(rawLn)
	srv := relay.NewTCPServer(rawLn.Addr().String(), nil)
	go func() {
		_ = srv.Serve(guardedLn)
	}()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	addr := rawLn.Addr().String()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Open WebSocket MUST survive well past ReadTimeout/WriteTimeout/IdleTimeout (200-250ms)
	// and release its bare TCP slot upon authenticating.
	now := time.Now().Unix()
	tok, _ := verifier.Issue(TicketClaims{
		Room: "openbf-tcp", UserID: "alice", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Alice", MaxPlayers: 8,
	})
	ws, _, err := websocket.Dial(ctx, "ws://"+addr+"/ws/peer16/openbf-tcp?ticket="+tok, nil)
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer ws.CloseNow()
	if _, _, err := ws.Read(ctx); err != nil {
		t.Fatalf("WS hello read failed: %v", err)
	}
	if snap := relay.tcpGuard.Snapshot(); snap.ActiveTotal != 1 || snap.ActiveBare != 0 {
		t.Fatalf("expected authenticated WS to hold total=1 bare=0, got %+v", snap)
	}

	// Sleep longer than 3x ReadTimeout/WriteTimeout/IdleTimeout and prove the socket still works.
	time.Sleep(700 * time.Millisecond)
	if err := ws.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`)); err != nil {
		t.Fatalf("WS ping write after HTTP timeouts failed: %v", err)
	}
	_, pongRaw, err := ws.Read(ctx)
	if err != nil || !strings.Contains(string(pongRaw), `"pong"`) {
		t.Fatalf("WS pong read after HTTP timeouts failed: got=%q err=%v", string(pongRaw), err)
	}

	// 2. Idle /health keep-alive connection must be closed by IdleTimeout and release bare slot.
	idleConn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer idleConn.Close()
	if _, err := io.WriteString(idleConn, "GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	rd := bufio.NewReader(idleConn)
	resp, err := http.ReadResponse(rd, nil)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("/health failed: resp=%v err=%v", resp, err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()

	_ = idleConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 1)
	if _, err := idleConn.Read(buf); err == nil {
		t.Fatalf("expected idle /health keep-alive connection to be closed by IdleTimeout")
	}

	// 3. Oversized headers (> MaxHeaderBytes) must be rejected with 431.
	bigConn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer bigConn.Close()
	_, _ = io.WriteString(bigConn, "GET /health HTTP/1.1\r\nHost: localhost\r\nX-Pad: "+strings.Repeat("a", 8192)+"\r\n\r\n")
	bigResp, err := http.ReadResponse(bufio.NewReader(bigConn), nil)
	if err != nil {
		t.Fatalf("expected HTTP 431 response for oversized headers, got err=%v", err)
	}
	_ = bigResp.Body.Close()
	if bigResp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("expected 431 for oversized headers, got %d", bigResp.StatusCode)
	}

	// 4. Silent TCP flood from 127.0.0.1 is capped at MaxBarePerIP (4) at the listener and evicted by ReadHeaderTimeout.
	var conns []net.Conn
	for i := 0; i < 12; i++ {
		c, err := net.DialTimeout("tcp", addr, time.Second)
		if err == nil {
			conns = append(conns, c)
		}
	}
	time.Sleep(40 * time.Millisecond)
	snapFlood := relay.tcpGuard.Snapshot()
	if snapFlood.ActiveBare > 4 {
		t.Fatalf("TCP bare per-IP cap exceeded: active_bare=%d max=4", snapFlood.ActiveBare)
	}
	if snapFlood.Rejected == 0 {
		t.Fatalf("expected listener to reject excess silent TCP connections, got %+v", snapFlood)
	}
	for _, c := range conns {
		_ = c.Close()
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if relay.tcpGuard.Snapshot().ActiveBare == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if snapAfter := relay.tcpGuard.Snapshot(); snapAfter.ActiveBare != 0 || snapAfter.ActiveTotal != 1 {
		t.Fatalf("expected only authenticated WS to remain (total=1 bare=0), got %+v", snapAfter)
	}
}

func TestKickedPeerCannotRouteAndWriteLoopExitsPromptly(t *testing.T) {
	// Part A: Hub-level routing refuses frames and control messages from a kicked peer immediately.
	hub := NewHub(DefaultLimits())
	now := time.Now().Unix()
	host := NewPeer(TicketClaims{
		Room: "openbf-kick", UserID: "host", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Host", MaxPlayers: 8,
	}, "wt", hub.limits)
	guest := NewPeer(TicketClaims{
		Room: "openbf-kick", UserID: "guest", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "Guest", MaxPlayers: 8,
	}, "wt", hub.limits)
	hub.Register(host)
	hub.Register(guest)
	host.DrainOutgoing()
	guest.DrainOutgoing()

	if !hub.KickUser("openbf-kick", "guest", "kicked") {
		t.Fatalf("expected KickUser to succeed")
	}
	host.DrainOutgoing()
	guest.DrainOutgoing()

	hub.RouteDatagram(guest, append([]byte{0, 0}, []byte("after-kick")...))
	hub.HandleControl(guest, []byte(`{"t":"ping"}`))
	_, hostDgrams, _, _ := host.DrainOutgoing()
	guestCtrls, _, _, _ := guest.DrainOutgoing()
	if len(hostDgrams) != 0 {
		t.Fatalf("kicked peer routed %d datagrams to host", len(hostDgrams))
	}
	if len(guestCtrls) != 0 {
		t.Fatalf("kicked peer received %d control replies", len(guestCtrls))
	}

	// Part B: Kicking a WT peer with 128 queued oversized spill frames exits wtWriteLoop promptly
	// (well under 1.5 s) instead of waiting up to 128 * 4 s.
	relay, wtAddr, _, _, cleanup := startTestRelay(t, "kick-spill-secret-0123456789", "kick-admin")
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Dial with MaxIncomingUniStreams=0 so server OpenUniStreamSync blocks until context cancels.
	d := webtransport.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
	}
	defer d.Close()
	_, sess, err := d.Dial(ctx, "https://"+wtAddr+"/wt/ipv4_12/bo1-kick", nil)
	if err != nil {
		t.Fatalf("WT dial failed: %v", err)
	}
	defer sess.CloseWithError(0, "")
	ctrl, err := sess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	tok, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-kick", UserID: "victim", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfileIPv412, SeatID: 1, Host: true, Name: "Victim", MaxPlayers: 4,
	})
	hello, _ := json.Marshal(map[string]string{"type": "hello", "ticket": tok})
	if _, err := ctrl.Write(append(hello, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(ctrl).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}

	// Grab the registered peer and queue 128 oversized (3000 B) frames that force uni-stream spill.
	relay.hub.mu.RLock()
	victimPeer := relay.hub.rooms["bo1-kick"].byUser["victim"]
	relay.hub.mu.RUnlock()
	if victimPeer == nil {
		t.Fatal("victim peer not registered")
	}
	big := make([]byte, 12+3000)
	binary.BigEndian.PutUint32(big[4:8], victimPeer.IP)
	for i := 0; i < DefaultQueueCap; i++ {
		victimPeer.EnqueueDatagram(big)
	}
	time.Sleep(50 * time.Millisecond)

	startKick := time.Now()
	if !relay.hub.KickUser("bo1-kick", "victim", "kicked") {
		t.Fatal("KickUser failed")
	}
	select {
	case <-sess.Context().Done():
	case <-time.After(1500 * time.Millisecond):
		t.Fatalf("kicked WT session with 128 queued spill frames did not close promptly (>1.5s)")
	}
	if elapsed := time.Since(startKick); elapsed > 1200*time.Millisecond {
		t.Fatalf("kicked WT session took too long to close: %v", elapsed)
	}
}

func TestFailedControlWriteClosesSessionImmediately(t *testing.T) {
	relay, wtAddr, _, _, cleanup := startTestRelay(t, "ctrl-fail-secret-0123456789", "ctrl-admin")
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	sess := dialWT(t, ctx, "https://"+wtAddr+"/wt/peer16/openbf-cf")
	defer sess.CloseWithError(0, "")
	ctrl, err := sess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	tok, _ := relay.verifier.Issue(TicketClaims{
		Room: "openbf-cf", UserID: "alice", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Alice", MaxPlayers: 4,
	})
	hello, _ := json.Marshal(map[string]string{"t": "hello", "ticket": tok})
	if _, err := ctrl.Write(append(hello, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(ctrl).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}

	// Abort reading on the client's control stream so the server's next control write fails.
	ctrl.CancelRead(1)
	time.Sleep(40 * time.Millisecond)

	relay.hub.mu.RLock()
	peer := relay.hub.rooms["openbf-cf"].byUser["alice"]
	relay.hub.mu.RUnlock()
	if peer == nil {
		t.Fatal("peer missing")
	}
	for i := 0; i < 4; i++ {
		peer.EnqueueControl(map[string]any{"t": "pong", "i": i})
		time.Sleep(25 * time.Millisecond)
	}

	select {
	case <-sess.Context().Done():
	case <-time.After(2 * time.Second):
		t.Fatalf("WT session stayed open after control stream write failure")
	}
}

func TestSlidingWindowRateDropsRecoverOverLongMatch(t *testing.T) {
	limits := DefaultLimits()
	limits.RatePerSec = 10
	limits.RateBurst = 2
	limits.HostRatePerGuest = 0 // test raw limit
	limits.MaxRateDrops = 5
	limits.RateDropWindow = 30 * time.Second
	limits.ControlRatePerSec = 5
	limits.ControlRateBurst = 1
	limits.MaxControlRateDrops = 3

	peer := NewPeer(testClaim("bob", 2), "wt", limits)
	t0 := time.Now()
	peer.mu.Lock()
	peer.lastRefill = t0
	peer.rateDrops = newWindowCounter(limits.RateDropWindow, t0)
	peer.lastCtrlRefill = t0
	peer.ctrlRateDrops = newWindowCounter(limits.RateDropWindow, t0)
	peer.mu.Unlock()

	// Drain burst (2) + trigger 4 drops at t=0 (under MaxRateDrops=5 -> not kicked).
	for i := 0; i < 6; i++ {
		_, kick := peer.AllowDatagram(t0)
		if kick {
			t.Fatalf("unexpected kick at t=0 iteration %d", i)
		}
	}

	// After 35s (> 30s window), another burst of 4 drops must NOT accumulate with t=0.
	t1 := t0.Add(35 * time.Second)
	for i := 0; i < 6; i++ {
		_, kick := peer.AllowDatagram(t1)
		if kick {
			t.Fatalf("isolated burst at t=35s accumulated with old burst and kicked at iter %d", i)
		}
	}

	// After another 35s, a sustained flood exceeding MaxRateDrops=5 within the window MUST kick.
	t2 := t1.Add(35 * time.Second)
	kicked := false
	for i := 0; i < 10; i++ {
		if _, kick := peer.AllowDatagram(t2); kick {
			kicked = true
			break
		}
	}
	if !kicked {
		t.Fatalf("expected sustained flood within window to trigger kick")
	}

	// Control rate drops also use the sliding window.
	for i := 0; i < 3; i++ {
		_, kick := peer.AllowControl(t0)
		if kick {
			t.Fatalf("unexpected control kick at t=0 iter %d", i)
		}
	}
	for i := 0; i < 3; i++ {
		_, kick := peer.AllowControl(t1)
		if kick {
			t.Fatalf("isolated control burst at t=35s accumulated with old burst")
		}
	}
	ctrlKicked := false
	for i := 0; i < 6; i++ {
		if _, kick := peer.AllowControl(t2); kick {
			ctrlKicked = true
			break
		}
	}
	if !ctrlKicked {
		t.Fatalf("expected sustained control flood within window to trigger kick")
	}
}

func TestHostRateLimitScalesWithPlayerCount(t *testing.T) {
	limits := DefaultLimits()
	now := time.Now().Unix()

	// 8-player Battlefront host (7 guests): 1050/s (burst 2100).
	bf8Host := NewPeer(TicketClaims{
		Room: "bf-8", UserID: "h8", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Host8", MaxPlayers: 8,
	}, "wt", limits)
	if rate, burst := bf8Host.DatagramRate(); rate != 1050 || burst != 2100 {
		t.Fatalf("8-player host expected 1050/2100, got %.0f/%.0f", rate, burst)
	}

	// 16-player Battlefront host (15 guests): 2250/s (burst 4500).
	bf16Host := NewPeer(TicketClaims{
		Room: "bf-16", UserID: "h16", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Host16", MaxPlayers: 16,
	}, "wt", limits)
	if rate, burst := bf16Host.DatagramRate(); rate != 2250 || burst != 4500 {
		t.Fatalf("16-player host expected 2250/4500, got %.0f/%.0f", rate, burst)
	}

	// 18-player Black Ops host (17 guests): 2550/s (burst 5100).
	bo18Host := NewPeer(TicketClaims{
		Room: "bo-18", UserID: "h18", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfileIPv412, SeatID: 1, Host: true, Name: "Host18", MaxPlayers: 18,
	}, "wt", limits)
	if rate, burst := bo18Host.DatagramRate(); rate != 2550 || burst != 5100 {
		t.Fatalf("18-player host expected 2550/5100, got %.0f/%.0f", rate, burst)
	}

	// Guest in an 18-player room MUST remain at the low guest limit (500/s, burst 1000).
	guest18 := NewPeer(TicketClaims{
		Room: "bo-18", UserID: "g18", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfileIPv412, SeatID: 2, Host: false, Name: "Guest18", MaxPlayers: 18,
	}, "wt", limits)
	if rate, burst := guest18.DatagramRate(); rate != DefaultRatePerSec || burst != DefaultRateBurst {
		t.Fatalf("guest expected %.0f/%.0f, got %.0f/%.0f", DefaultRatePerSec, DefaultRateBurst, rate, burst)
	}

	// Simulate an 18-player host sending 1,800 frames/s for 3 full seconds (zero drops).
	baseT := time.Now()
	bo18Host.mu.Lock()
	bo18Host.lastRefill = baseT
	bo18Host.tokens = 0
	bo18Host.mu.Unlock()
	for tick := 1; tick <= 180; tick++ { // 60 Hz for 3 s, 30 frames per tick = 1,800/s
		ts := baseT.Add(time.Duration(tick) * (time.Second / 60))
		for f := 0; f < 30; f++ {
			if ok, _ := bo18Host.AllowDatagram(ts); !ok {
				t.Fatalf("18-player host dropped frame at tick=%d frame=%d", tick, f)
			}
		}
	}

	// Dynamic room maxPlayers raise: host starts at 4 players (500/s), guest ticket raises cap to 16 -> host jumps to 2250/s.
	hub := NewHub(limits)
	dynHost := NewPeer(TicketClaims{
		Room: "bf-dyn", UserID: "host", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Host", MaxPlayers: 4,
	}, "wt", limits)
	hub.Register(dynHost)
	if rate, _ := dynHost.DatagramRate(); rate != 500 {
		t.Fatalf("4-player host expected 500/s, got %.0f", rate)
	}
	dynGuest := NewPeer(TicketClaims{
		Room: "bf-dyn", UserID: "guest", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "Guest", MaxPlayers: 16,
	}, "wt", limits)
	hub.Register(dynGuest)
	if rate, burst := dynHost.DatagramRate(); rate != 2250 || burst != 4500 {
		t.Fatalf("expected dynamically raised 16-player host to have 2250/4500, got %.0f/%.0f", rate, burst)
	}
	if rate, _ := dynGuest.DatagramRate(); rate != 500 {
		t.Fatalf("guest must stay at 500/s after room resize, got %.0f", rate)
	}
}

func TestNinePlayersSameIPConnectWithRetry(t *testing.T) {
	relay, wtAddr, _, _, cleanup := startTestRelay(t, "nine-nat-secret-0123456789", "nine-admin")
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Phase 1: First 8 players behind the same IP (127.0.0.1) open bare WT connections (filling 8/8 bare slots).
	var sessions []*webtransport.Session
	var ctrls []*webtransport.Stream
	defer func() {
		for _, s := range sessions {
			_ = s.CloseWithError(0, "done")
		}
	}()

	for i := 0; i < DefaultMaxBareQUICPerIP; i++ {
		s := dialWT(t, ctx, "https://"+wtAddr+"/wt/peer16/openbf-lan9")
		sessions = append(sessions, s)
	}
	if snap := relay.quicGuard.Snapshot(); snap.ActiveBare != DefaultMaxBareQUICPerIP {
		t.Fatalf("expected %d bare slots filled from 127.0.0.1, got %+v", DefaultMaxBareQUICPerIP, snap)
	}

	// Player 9 arrives while all 8 bare slots for 127.0.0.1 are still unauthenticated -> rejected on first try.
	d9 := webtransport.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
	}
	defer d9.Close()
	p9FailCtx, p9FailCancel := context.WithTimeout(ctx, 800*time.Millisecond)
	_, _, p9Err := d9.Dial(p9FailCtx, "https://"+wtAddr+"/wt/peer16/openbf-lan9", nil)
	p9FailCancel()
	if p9Err == nil {
		t.Fatalf("expected 9th unauthenticated player from same IP to be refused while 8/8 bare slots are full")
	}

	// Phase 2: Players 1-8 finish hello authentication -> all 8 release their bare slots while staying connected.
	now := time.Now().Unix()
	for i := 0; i < DefaultMaxBareQUICPerIP; i++ {
		st, err := sessions[i].OpenStreamSync(ctx)
		if err != nil {
			t.Fatalf("player %d OpenStreamSync failed: %v", i, err)
		}
		ctrls = append(ctrls, st)
		tok, _ := relay.verifier.Issue(TicketClaims{
			Room: "openbf-lan9", UserID: fmt.Sprintf("lan-p%d", i), IssuedAt: now, ExpiresAt: now + 90,
			Profile: ProfilePeer16, SeatID: uint16(i), Host: i == 0, Name: fmt.Sprintf("P%d", i), MaxPlayers: 16,
		})
		hello, _ := json.Marshal(map[string]string{"t": "hello", "ticket": tok})
		if _, err := st.Write(append(hello, '\n')); err != nil {
			t.Fatal(err)
		}
		if _, err := bufio.NewReader(st).ReadBytes('\n'); err != nil {
			t.Fatalf("player %d hello ack failed: %v", i, err)
		}
	}
	if snap := relay.quicGuard.Snapshot(); snap.ActiveBare != 0 || snap.ActiveTotal != DefaultMaxBareQUICPerIP {
		t.Fatalf("expected bare=0 total=%d after players 1-8 authenticate, got %+v", DefaultMaxBareQUICPerIP, snap)
	}

	// Phase 3: Player 9 retries after short backoff -> connects cleanly over WebTransport!
	s9 := dialWT(t, ctx, "https://"+wtAddr+"/wt/peer16/openbf-lan9")
	sessions = append(sessions, s9)
	st9, err := s9.OpenStreamSync(ctx)
	if err != nil {
		t.Fatalf("player 9 retry OpenStreamSync failed: %v", err)
	}
	tok9, _ := relay.verifier.Issue(TicketClaims{
		Room: "openbf-lan9", UserID: "lan-p8", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 8, Host: false, Name: "P8", MaxPlayers: 16,
	})
	hello9, _ := json.Marshal(map[string]string{"t": "hello", "ticket": tok9})
	if _, err := st9.Write(append(hello9, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(st9).ReadBytes('\n'); err != nil {
		t.Fatalf("player 9 hello ack failed: %v", err)
	}

	// All 9 players from the same IP are simultaneously active on WebTransport!
	stats := relay.StatsSnapshot()
	if stats.Peers.WT != 9 || stats.QUIC.ActiveTotal != 9 || stats.QUIC.ActiveBare != 0 {
		t.Fatalf("expected 9 active WT peers from same IP (bare=0), got peers=%+v quic=%+v", stats.Peers, stats.QUIC)
	}
	if err := s9.SendDatagram(append([]byte{0, 0}, []byte("hello-from-p9")...)); err != nil {
		t.Fatal(err)
	}
	got, err := sessions[0].ReceiveDatagram(ctx)
	if err != nil || binary.BigEndian.Uint16(got[:2]) != 8 || string(got[2:]) != "hello-from-p9" {
		t.Fatalf("host did not receive datagram from 9th same-IP player: got=%q err=%v", string(got), err)
	}
}

func TestSingleTicketReplaceCannotBypassPerIPTotalCap(t *testing.T) {
	verifier, err := NewTicketVerifier("replace-cap-secret-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(DefaultLimits())
	relay := NewRelayServer(hub, verifier, []string{"https://play.cozycommons.dev"}, "replace-admin-secret")
	relay.quicGuard = newQUICConnGuard(QUICGuardLimits{
		MaxBareTotal:     16,
		MaxBarePerIP:     8,
		MaxTotalConns:    64,
		MaxTotalPerIP:    6,
		RetryThreshold:   16,
		HandshakeTimeout: 2 * time.Second,
		BareTimeout:      5 * time.Second,
	})
	cert := selfSignedTLS(t)
	tlsCfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS13,
		NextProtos:   []string{http3.NextProtoH3, "http/1.1"},
	}
	udpConn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	wtCtx, wtCancel := context.WithCancel(context.Background())
	wtRunner, err := relay.StartWTPacketConn(wtCtx, udpConn, tlsCfg)
	if err != nil {
		wtCancel()
		_ = udpConn.Close()
		t.Fatal(err)
	}
	defer func() {
		wtCancel()
		_ = wtRunner.Close()
		_ = udpConn.Close()
	}()

	wtAddr := udpConn.LocalAddr().String()
	now := time.Now().Unix()
	tok, _ := verifier.Issue(TicketClaims{
		Room: "openbf-rep", UserID: "attacker", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "Attacker", MaxPlayers: 4,
	})

	// Rapidly replay the same valid ticket on new QUIC connections from 127.0.0.1:
	// activeTotal must never exceed MaxTotalPerIP (6), and replaced underlying QUIC conns drain promptly.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for i := 0; i < 10; i++ {
		d := webtransport.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
		}
		dCtx, dCancel := context.WithTimeout(ctx, 600*time.Millisecond)
		_, s, err := d.Dial(dCtx, "https://"+wtAddr+"/wt/peer16/openbf-rep", nil)
		dCancel()
		if err != nil {
			_ = d.Close()
			continue
		}
		if st, err := s.OpenStreamSync(ctx); err == nil {
			hello, _ := json.Marshal(map[string]string{"t": "hello", "ticket": tok})
			_, _ = st.Write(append(hello, '\n'))
			_, _ = bufio.NewReader(st).ReadBytes('\n')
		}
		if snap := relay.quicGuard.Snapshot(); snap.ActiveTotal > 6 {
			_ = d.Close()
			t.Fatalf("per-IP total QUIC cap exceeded on iter %d: active_total=%d max=6", i, snap.ActiveTotal)
		}
		defer d.Close()
	}

	// Replaced underlying QUIC connections drain promptly (<= 1.5s), leaving only the latest active conn.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if relay.quicGuard.Snapshot().ActiveTotal <= 1 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if snap := relay.quicGuard.Snapshot(); snap.ActiveTotal > 1 {
		t.Fatalf("expected replaced QUIC connections to drain promptly, got %+v", snap)
	}
}

func TestLocalRevocationBlocksBeforeExternalAuthorizerAndIPv6Slash64(t *testing.T) {
	hub := NewHub(DefaultLimits())
	authCalls := 0
	hub.SetAuthorizer(func(TicketClaims) (bool, int, string) {
		authCalls++
		return true, 0, ""
	})
	hub.KickUser("openbf-rev", "banned-u", "banned")
	hub.CloseRoom("openbf-closed", "host_left")

	now := time.Now().Unix()
	bannedPeer := NewPeer(TicketClaims{
		Room: "openbf-rev", UserID: "banned-u", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "Banned", MaxPlayers: 4,
	}, "ws", hub.limits)
	if ok, code, _ := hub.Register(bannedPeer); ok || code != 4403 {
		t.Fatalf("expected banned peer rejected with 4403, got ok=%v code=%d", ok, code)
	}
	closedPeer := NewPeer(TicketClaims{
		Room: "openbf-closed", UserID: "alice", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Alice", MaxPlayers: 4,
	}, "ws", hub.limits)
	if ok, code, _ := hub.Register(closedPeer); ok || code != 4410 {
		t.Fatalf("expected closed room rejected with 4410, got ok=%v code=%d", ok, code)
	}
	if authCalls != 0 {
		t.Fatalf("expected local revocations to reject BEFORE calling external authorizer, got %d calls", authCalls)
	}

	// IPv6 /64 bucketing groups distinct addresses in the same /64 into one key.
	a := remoteAddrIP(&net.UDPAddr{IP: net.ParseIP("2001:db8:abcd:1234::1"), Port: 5000})
	b := remoteAddrIP(&net.UDPAddr{IP: net.ParseIP("2001:db8:abcd:1234:ffff::99"), Port: 5001})
	c := remoteAddrIP(&net.UDPAddr{IP: net.ParseIP("2001:db8:abcd:5678::1"), Port: 5002})
	if a != b || a == c {
		t.Fatalf("unexpected IPv6 /64 bucketing: a=%q b=%q c=%q", a, b, c)
	}

	// Distinct close codes: 4411 = room is full, 4412 = seat already in use, 4414 = room profile mismatch (leaving 4409 strictly for replacement).
	fullHub := NewHub(DefaultLimits())
	pA := NewPeer(TicketClaims{Room: "bf-full", UserID: "a", IssuedAt: now, ExpiresAt: now + 90, Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "A", MaxPlayers: 2}, "wt", fullHub.limits)
	pB := NewPeer(TicketClaims{Room: "bf-full", UserID: "b", IssuedAt: now, ExpiresAt: now + 90, Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "B", MaxPlayers: 2}, "wt", fullHub.limits)
	pC := NewPeer(TicketClaims{Room: "bf-full", UserID: "c", IssuedAt: now, ExpiresAt: now + 90, Profile: ProfilePeer16, SeatID: 2, Host: false, Name: "C", MaxPlayers: 2}, "wt", fullHub.limits)
	pDupSeat := NewPeer(TicketClaims{Room: "bf-full", UserID: "d", IssuedAt: now, ExpiresAt: now + 90, Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "D", MaxPlayers: 4}, "wt", fullHub.limits)
	pWrongProf := NewPeer(TicketClaims{Room: "bf-full", UserID: "e", IssuedAt: now, ExpiresAt: now + 90, Profile: ProfileIPv412, SeatID: 3, Host: false, Name: "E", MaxPlayers: 4}, "wt", fullHub.limits)
	if ok, _, _ := fullHub.Register(pA); !ok {
		t.Fatal("pA register failed")
	}
	if ok, _, _ := fullHub.Register(pB); !ok {
		t.Fatal("pB register failed")
	}
	if ok, code, _ := fullHub.Register(pC); ok || code != 4411 {
		t.Fatalf("expected 4411 room is full, got ok=%v code=%d", ok, code)
	}
	if ok, code, _ := fullHub.Register(pDupSeat); ok || code != 4412 {
		t.Fatalf("expected 4412 seat already in use, got ok=%v code=%d", ok, code)
	}
	if ok, code, _ := fullHub.Register(pWrongProf); ok || code != 4414 {
		t.Fatalf("expected 4414 room profile mismatch, got ok=%v code=%d", ok, code)
	}
}
