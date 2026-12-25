package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

func canBindLoopbackIP(ip string) bool {
	c, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP(ip), Port: 0})
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func dialWTFromIP(t *testing.T, ctx context.Context, localIP, url string) *webtransport.Session {
	t.Helper()
	udpConn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP(localIP), Port: 0})
	if err != nil {
		t.Fatalf("listen local UDP %s: %v", localIP, err)
	}
	tr := &quic.Transport{Conn: udpConn}
	d := webtransport.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
		},
		DialAddr: func(ctx context.Context, addr string, tlsCfg *tls.Config, cfg *quic.Config) (*quic.Conn, error) {
			raddr, err := net.ResolveUDPAddr("udp", addr)
			if err != nil {
				return nil, err
			}
			return tr.DialEarly(ctx, raddr, tlsCfg, cfg)
		},
	}
	t.Cleanup(func() {
		_ = d.Close()
		_ = tr.Close()
		_ = udpConn.Close()
	})
	_, s, err := d.Dial(ctx, url, nil)
	if err != nil {
		t.Fatalf("WT dial from %s failed: %v", localIP, err)
	}
	return s
}

func dialBareQUICFromIP(ctx context.Context, localIP, serverAddr string) (*quic.Conn, func(), error) {
	udpConn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP(localIP), Port: 0})
	if err != nil {
		return nil, nil, err
	}
	tr := &quic.Transport{Conn: udpConn}
	raddr, err := net.ResolveUDPAddr("udp", serverAddr)
	if err != nil {
		_ = tr.Close()
		_ = udpConn.Close()
		return nil, nil, err
	}
	tlsCfg := &tls.Config{
		InsecureSkipVerify: true,
		NextProtos:         []string{http3.NextProtoH3},
	}
	qcfg := &quic.Config{
		HandshakeIdleTimeout: 1200 * time.Millisecond,
		MaxIdleTimeout:       15 * time.Second,
		KeepAlivePeriod:      200 * time.Millisecond, // Attempt to defeat MaxIdleTimeout with QUIC PINGs.
	}
	conn, err := tr.Dial(ctx, raddr, tlsCfg, qcfg)
	if err != nil {
		_ = tr.Close()
		_ = udpConn.Close()
		return nil, nil, err
	}
	cleanup := func() {
		_ = conn.CloseWithError(0, "test done")
		_ = tr.Close()
		_ = udpConn.Close()
	}
	return conn, cleanup, nil
}

func TestBareQUICConnectionMemoryGuardStress(t *testing.T) {
	const secret = "quic-guard-stress-secret-0123456789"
	const adminSecret = "quic-guard-admin-secret-0123456789"

	verifier, err := NewTicketVerifier(secret)
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(DefaultLimits())
	relay := NewRelayServer(hub, verifier, []string{"https://play.cozycommons.dev"}, adminSecret)
	relay.quicGuard = newQUICConnGuard(QUICGuardLimits{
		MaxBareTotal:     DefaultMaxBareQUICTotal,
		MaxBarePerIP:     DefaultMaxBareQUICPerIP,
		MaxTotalConns:    DefaultMaxTotalQUICConns,
		RetryThreshold:   DefaultQUICRetryThreshold,
		HandshakeTimeout: 2 * time.Second,
		BareTimeout:      8 * time.Second,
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
	wsSrv := httptest.NewServer(relay.Handler())
	defer func() {
		wtCancel()
		_ = wtRunner.Close()
		_ = udpConn.Close()
		wsSrv.Close()
	}()

	wtAddr := udpConn.LocalAddr().String()
	wsBase := "ws" + strings.TrimPrefix(wsSrv.URL, "http")

	// Connect a legitimate active WT host + WS guest match BEFORE the flood so we can prove
	// active gameplay keeps flowing uninterrupted even when all 64/64 bare slots are saturated.
	activeCtx, activeCancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer activeCancel()
	now0 := time.Now().Unix()
	activeHostTok, _ := verifier.Issue(TicketClaims{
		Room: "mw3-active", UserID: "active-host", IssuedAt: now0, ExpiresAt: now0 + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "ActiveHost", MaxPlayers: 4,
	})
	activeGuestTok, _ := verifier.Issue(TicketClaims{
		Room: "mw3-active", UserID: "active-guest", IssuedAt: now0, ExpiresAt: now0 + 90,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "ActiveGuest", MaxPlayers: 4,
	})
	activeHostSess := dialWT(t, activeCtx, "https://"+wtAddr+"/wt/peer16/mw3-active")
	defer activeHostSess.CloseWithError(0, "")
	activeHostCtrl, err := activeHostSess.OpenStreamSync(activeCtx)
	if err != nil {
		t.Fatalf("active host OpenStreamSync failed: %v", err)
	}
	ahHello, _ := json.Marshal(map[string]string{"t": "hello", "ticket": activeHostTok})
	if _, err := activeHostCtrl.Write(append(ahHello, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(activeHostCtrl).ReadBytes('\n'); err != nil {
		t.Fatalf("active host hello failed: %v", err)
	}
	activeGuestWS, _, err := websocket.Dial(activeCtx, wsBase+"/ws/peer16/mw3-active?ticket="+activeGuestTok, nil)
	if err != nil {
		t.Fatalf("active guest WS dial failed: %v", err)
	}
	defer activeGuestWS.CloseNow()
	if _, _, err := activeGuestWS.Read(activeCtx); err != nil {
		t.Fatalf("active guest WS hello failed: %v", err)
	}

	runtime.GC()
	var baseMem runtime.MemStats
	runtime.ReadMemStats(&baseMem)
	baseGoroutines := runtime.NumGoroutine()

	// Phase 1: Fill the per-IP bare QUIC cap (8), then flood 212 more concurrent bare QUIC
	// connections from 127.0.0.1 (220 total) so rejections and QUIC Retry trigger deterministically.
	var (
		sameIPAccepted atomic.Int64
		sameIPRejected atomic.Int64
		firstErrMu     sync.Mutex
		firstErr       error
		cleanupsMu     sync.Mutex
		cleanups       []func()
		wg             sync.WaitGroup
	)
	for i := 0; i < DefaultMaxBareQUICPerIP; i++ {
		dCtx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		_, cleanup, err := dialBareQUICFromIP(dCtx, "127.0.0.1", wtAddr)
		cancel()
		if err != nil {
			t.Fatalf("seed bare QUIC connection %d failed: %v", i, err)
		}
		sameIPAccepted.Add(1)
		cleanupsMu.Lock()
		cleanups = append(cleanups, cleanup)
		cleanupsMu.Unlock()
	}

	const extraSameIPFlood = 212
	for i := 0; i < extraSameIPFlood; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			dCtx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			defer cancel()
			_, cleanup, err := dialBareQUICFromIP(dCtx, "127.0.0.1", wtAddr)
			if err != nil {
				sameIPRejected.Add(1)
				firstErrMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				firstErrMu.Unlock()
				return
			}
			sameIPAccepted.Add(1)
			cleanupsMu.Lock()
			cleanups = append(cleanups, cleanup)
			cleanupsMu.Unlock()
		}()
	}
	wg.Wait()

	snap1 := relay.quicGuard.Snapshot()
	if sameIPAccepted.Load() > int64(DefaultMaxBareQUICPerIP) {
		t.Fatalf("same-IP bare QUIC flood bypassed per-IP cap: accepted=%d max=%d", sameIPAccepted.Load(), DefaultMaxBareQUICPerIP)
	}
	if snap1.ActiveBare > DefaultMaxBareQUICPerIP {
		t.Fatalf("active bare QUIC exceeded per-IP cap: active_bare=%d max=%d", snap1.ActiveBare, DefaultMaxBareQUICPerIP)
	}
	if snap1.Rejected == 0 || sameIPRejected.Load() < extraSameIPFlood {
		t.Fatalf("expected bare QUIC rejections under same-IP flood: rejected=%d clientRejected=%d accepted=%d firstErr=%v snap=%+v",
			snap1.Rejected, sameIPRejected.Load(), sameIPAccepted.Load(), firstErr, snap1)
	}
	if snap1.RetryTriggered == 0 {
		t.Fatalf("expected QUIC Retry verification to trigger under flood")
	}

	// Phase 2: Multi-IP checks (explicitly visible skip when extra loopback IPs are unavailable).
	t.Run("multi_ip_global_flood_all_64_slots", func(t *testing.T) {
		if !canBindLoopbackIP("127.0.0.2") || !canBindLoopbackIP("127.0.1.200") || !canBindLoopbackIP("127.0.2.1") {
			t.Skip("extra loopback IPv4 addresses (127.0.0.2, 127.0.1.200, 127.0.2.1) cannot be bound on this OS; skipping multi-IP global 64-slot flood subtest")
		}

		// Per-IP isolation: while 127.0.0.1 holds all 8/8 per-IP bare slots, a legitimate peer
		// from a different IP (127.0.0.2) still connects cleanly over WebTransport.
		legitCtx, legitCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer legitCancel()
		now := time.Now().Unix()
		tok, err := verifier.Issue(TicketClaims{
			Room: "mw3-stress", UserID: "legit-during-flood", IssuedAt: now, ExpiresAt: now + 90,
			Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "LegitHost", MaxPlayers: 4,
		})
		if err != nil {
			t.Fatal(err)
		}
		legitSess := dialWTFromIP(t, legitCtx, "127.0.0.2", "https://"+wtAddr+"/wt/peer16/mw3-stress")
		st, err := legitSess.OpenStreamSync(legitCtx)
		if err != nil {
			t.Fatalf("legit WT peer failed to open control stream during same-IP flood: %v", err)
		}
		hello, _ := json.Marshal(map[string]string{"t": "hello", "ticket": tok})
		if _, err := st.Write(append(hello, '\n')); err != nil {
			t.Fatal(err)
		}
		rd := bufio.NewReader(st)
		line, err := rd.ReadBytes('\n')
		if err != nil || !strings.Contains(string(line), `"transport":"wt"`) {
			t.Fatalf("legit WT peer did not receive hello ack during same-IP flood: %q err=%v", string(line), err)
		}
		_ = legitSess.CloseWithError(0, "done")

		// Saturate ALL 64/64 global bare slots from 220 distinct IPs.
		const multiIPFlood = 220
		var (
			multiAccepted atomic.Int64
			multiWG       sync.WaitGroup
		)
		for i := 1; i <= multiIPFlood; i++ {
			ip := fmt.Sprintf("127.0.1.%d", i)
			multiWG.Add(1)
			go func(localIP string) {
				defer multiWG.Done()
				dCtx, cancel := context.WithTimeout(context.Background(), 1800*time.Millisecond)
				defer cancel()
				_, cleanup, err := dialBareQUICFromIP(dCtx, localIP, wtAddr)
				if err != nil {
					return
				}
				multiAccepted.Add(1)
				cleanupsMu.Lock()
				cleanups = append(cleanups, cleanup)
				cleanupsMu.Unlock()
			}(ip)
		}
		multiWG.Wait()

		snap2 := relay.quicGuard.Snapshot()
		if snap2.ActiveBare != DefaultMaxBareQUICTotal {
			t.Fatalf("expected all %d global bare slots saturated, got active_bare=%d", DefaultMaxBareQUICTotal, snap2.ActiveBare)
		}

		// With all 64/64 global bare slots full:
		// 1) A new unauthenticated dial from an untouched IP (127.0.2.1) must be rejected.
		rejCtx, rejCancel := context.WithTimeout(context.Background(), 900*time.Millisecond)
		_, rejCleanup, rejErr := dialBareQUICFromIP(rejCtx, "127.0.2.1", wtAddr)
		rejCancel()
		if rejErr == nil {
			rejCleanup()
			t.Fatalf("expected new bare QUIC dial to be rejected while all %d/%d global bare slots are full", DefaultMaxBareQUICTotal, DefaultMaxBareQUICTotal)
		}

		// 2) An already-authenticated match must continue exchanging datagrams cleanly while all 64/64 bare slots are full.
		if err := activeGuestWS.Write(activeCtx, websocket.MessageBinary, append([]byte{0, 0}, []byte("during-64-flood")...)); err != nil {
			t.Fatalf("active guest send during 64/64 flood failed: %v", err)
		}
		gotFull, err := activeHostSess.ReceiveDatagram(activeCtx)
		if err != nil || string(gotFull[2:]) != "during-64-flood" {
			t.Fatalf("active match disrupted during 64/64 flood: got=%q err=%v", string(gotFull), err)
		}

		var peakMem runtime.MemStats
		runtime.ReadMemStats(&peakMem)
		peakRSS := currentRSSBytes()
		peakGoroutines := runtime.NumGoroutine()
		heapDeltaMiB := float64(int64(peakMem.HeapAlloc)-int64(baseMem.HeapAlloc)) / (1024 * 1024)
		rssMiB := float64(peakRSS) / (1024 * 1024)
		t.Logf("bare QUIC stress peak (440 total attempts across 1+220 IPs): active_bare=%d/%d rejected=%d retries=%d multiAccepted=%d heap_delta=%.2fMiB rss=%.2fMiB goroutines=%d (base=%d)",
			snap2.ActiveBare, DefaultMaxBareQUICTotal, snap2.Rejected, snap2.RetryTriggered, multiAccepted.Load(), heapDeltaMiB, rssMiB, peakGoroutines, baseGoroutines)

		const containerCapBytes = 96 << 20
		if !raceDetectorEnabled && peakRSS > 0 && peakRSS >= containerCapBytes {
			t.Fatalf("RSS exceeded 96 MiB container cap under bare QUIC flood: %.2f MiB", rssMiB)
		}
		if int64(peakMem.HeapAlloc)-int64(baseMem.HeapAlloc) > 48<<20 {
			t.Fatalf("heap delta exceeded 48 MiB under bare QUIC flood: %.2f MiB", heapDeltaMiB)
		}
	})

	// Close the pre-flood active match before checking post-eviction zero total connections.
	_ = activeGuestWS.CloseNow()
	_ = activeHostSess.CloseWithError(0, "done")

	// Phase 3: Wait for BareTimeout to evict ALL idle bare QUIC connections (even with QUIC PING keepalives).
	deadline := time.Now().Add(14 * time.Second)
	for time.Now().Before(deadline) {
		snap := relay.quicGuard.Snapshot()
		if snap.ActiveBare == 0 && snap.ActiveTotal == 0 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	snapAfter := relay.quicGuard.Snapshot()
	if snapAfter.ActiveBare != 0 || snapAfter.ActiveTotal != 0 {
		t.Fatalf("bare QUIC connections were not evicted after BareTimeout: %+v", snapAfter)
	}
	if snapAfter.BareTimeouts == 0 {
		t.Fatalf("expected BareTimeouts > 0 after idle bare QUIC eviction, got %+v", snapAfter)
	}

	// Clean up client-side UDP transports from the flood.
	cleanupsMu.Lock()
	for _, fn := range cleanups {
		fn()
	}
	cleanupsMu.Unlock()

	// Verify goroutines unwind cleanly back near baseline after eviction and cleanup.
	gDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(gDeadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+40 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if afterG := runtime.NumGoroutine(); afterG > baseGoroutines+60 {
		t.Fatalf("goroutines did not unwind after bare QUIC eviction: base=%d after=%d", baseGoroutines, afterG)
	}

	// Verify a legitimate WT + WS pair on 127.0.0.1 connects and exchanges datagrams cleanly after recovery.
	recCtx, recCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer recCancel()
	now := time.Now().Unix()
	hostTok, _ := verifier.Issue(TicketClaims{
		Room: "mw3-recov", UserID: "host-rec", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Host", MaxPlayers: 4,
	})
	guestTok, _ := verifier.Issue(TicketClaims{
		Room: "mw3-recov", UserID: "guest-rec", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "Guest", MaxPlayers: 4,
	})
	hostSess := dialWT(t, recCtx, "https://"+wtAddr+"/wt/peer16/mw3-recov")
	defer hostSess.CloseWithError(0, "")
	hostCtrl, err := hostSess.OpenStreamSync(recCtx)
	if err != nil {
		t.Fatalf("recovery WT host OpenStreamSync failed: %v", err)
	}
	hMsg, _ := json.Marshal(map[string]string{"t": "hello", "ticket": hostTok})
	if _, err := hostCtrl.Write(append(hMsg, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(hostCtrl).ReadBytes('\n'); err != nil {
		t.Fatalf("recovery WT host hello ack failed: %v", err)
	}
	guestWS, _, err := websocket.Dial(recCtx, wsBase+"/ws/peer16/mw3-recov?ticket="+guestTok, nil)
	if err != nil {
		t.Fatalf("recovery WS guest dial failed: %v", err)
	}
	defer guestWS.CloseNow()
	if _, _, err := guestWS.Read(recCtx); err != nil {
		t.Fatalf("recovery WS guest hello failed: %v", err)
	}
	if err := guestWS.Write(recCtx, websocket.MessageBinary, append([]byte{0, 0}, []byte("after-flood")...)); err != nil {
		t.Fatal(err)
	}
	got, err := hostSess.ReceiveDatagram(recCtx)
	if err != nil || string(got[2:]) != "after-flood" {
		t.Fatalf("recovery datagram failed: got=%q err=%v", string(got), err)
	}
}

func TestAdminStatsEndpoint(t *testing.T) {
	const secret = "stats-test-ticket-secret-0123456789"
	const adminSecret = "stats-test-admin-secret-0123456789"
	relay, wtAddr, wsBase, adminBase, cleanup := startTestRelay(t, secret, adminSecret)
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Auth and method enforcement on /internal/stats.
	resp, err := http.Get(adminBase + "/internal/stats")
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without bearer token, got %v err=%v", resp, err)
	}
	_ = resp.Body.Close()

	badReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, adminBase+"/internal/stats", nil)
	badReq.Header.Set("Authorization", "Bearer wrong-secret")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil || badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong bearer token, got %v err=%v", badResp, err)
	}
	_ = badResp.Body.Close()

	postReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, adminBase+"/internal/stats", nil)
	postReq.Header.Set("Authorization", "Bearer "+adminSecret)
	postResp, err := http.DefaultClient.Do(postReq)
	if err != nil || postResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 on POST /internal/stats, got %v err=%v", postResp, err)
	}
	_ = postResp.Body.Close()

	// Trigger unauth rejections (bad query ticket + disallowed origin).
	_, badTicketResp, _ := websocket.Dial(ctx, wsBase+"/ws/ipv4_12/bo1-stats?ticket=wt2.invalid.sig", nil)
	if badTicketResp != nil {
		_ = badTicketResp.Body.Close()
	}
	_, badOriginResp, _ := websocket.Dial(ctx, wsBase+"/ws/ipv4_12/bo1-stats", &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"https://evil.example"}},
	})
	if badOriginResp != nil {
		_ = badOriginResp.Body.Close()
	}

	// Join 1 WT peer + 1 WS peer in an ipv4_12 room.
	now := time.Now().Unix()
	tHost, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-stats", UserID: "stats-host", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfileIPv412, SeatID: 1, Host: true, Name: "Host", MaxPlayers: 4,
	})
	tGuest, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-stats", UserID: "stats-guest", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfileIPv412, SeatID: 2, Host: false, Name: "Guest", MaxPlayers: 4,
	})

	hostSess := dialWT(t, ctx, "https://"+wtAddr+"/wt/ipv4_12/bo1-stats")
	defer hostSess.CloseWithError(0, "")
	hostCtrl, err := hostSess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hello, _ := json.Marshal(map[string]string{"type": "hello", "ticket": tHost})
	if _, err := hostCtrl.Write(append(hello, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(hostCtrl).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}

	guestWS, _, err := websocket.Dial(ctx, wsBase+"/ws/ipv4_12/bo1-stats?ticket="+tGuest, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer guestWS.CloseNow()
	if _, _, err := guestWS.Read(ctx); err != nil {
		t.Fatal(err)
	}

	// Route a small datagram WS -> WT.
	small := make([]byte, 12+64)
	binary.BigEndian.PutUint32(small[4:8], IPv4SubnetPrefixU32|1)
	if err := guestWS.Write(ctx, websocket.MessageBinary, small); err != nil {
		t.Fatal(err)
	}
	if _, err := hostSess.ReceiveDatagram(ctx); err != nil {
		t.Fatal(err)
	}

	// Route an oversized frame WS -> WT (exercises uni_spill_out).
	bigOut := make([]byte, 12+3000)
	binary.BigEndian.PutUint32(bigOut[4:8], IPv4SubnetPrefixU32|1)
	if err := guestWS.Write(ctx, websocket.MessageBinary, bigOut); err != nil {
		t.Fatal(err)
	}
	uniIn, err := hostSess.AcceptUniStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var hdr [2]byte
	if _, err := io.ReadFull(uniIn, hdr[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(uniIn, make([]byte, int(binary.BigEndian.Uint16(hdr[:])))); err != nil {
		t.Fatal(err)
	}

	// Route an oversized frame WT -> WS (exercises uni_spill_in).
	bigIn := make([]byte, 12+2800)
	binary.BigEndian.PutUint32(bigIn[4:8], IPv4SubnetPrefixU32|2)
	outUni, err := hostSess.OpenUniStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var outHdr [2]byte
	binary.BigEndian.PutUint16(outHdr[:], uint16(len(bigIn)))
	if _, err := outUni.Write(append(outHdr[:], bigIn...)); err != nil {
		t.Fatal(err)
	}
	_ = outUni.Close()
	if _, _, err := guestWS.Read(ctx); err != nil {
		t.Fatal(err)
	}

	// Fetch /internal/stats with valid bearer token.
	statsReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, adminBase+"/internal/stats", nil)
	statsReq.Header.Set("Authorization", "Bearer "+adminSecret)
	statsResp, err := http.DefaultClient.Do(statsReq)
	if err != nil || statsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /internal/stats failed: resp=%v err=%v", statsResp, err)
	}
	rawBody, err := io.ReadAll(statsResp.Body)
	_ = statsResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}

	// Verify zero PII / secrets in stats output.
	for _, forbidden := range []string{"bo1-stats", "stats-host", "stats-guest", secret, adminSecret, "10.36.0."} {
		if bytes.Contains(rawBody, []byte(forbidden)) {
			t.Fatalf("/internal/stats leaked forbidden token %q: %s", forbidden, string(rawBody))
		}
	}

	var stats StatsResponse
	if err := json.Unmarshal(rawBody, &stats); err != nil {
		t.Fatalf("unmarshal /internal/stats: %v", err)
	}
	if !stats.OK || stats.UptimeSeconds <= 0 {
		t.Fatalf("expected ok=true and uptime>0, got %+v", stats)
	}
	if stats.Rooms.Active != 1 || stats.Peers.Active != 2 || stats.Peers.WT != 1 || stats.Peers.WS != 1 {
		t.Fatalf("unexpected room/peer counts: rooms=%+v peers=%+v", stats.Rooms, stats.Peers)
	}
	if stats.Traffic.DatagramsRouted < 3 {
		t.Fatalf("expected >=3 datagrams routed, got %+v", stats.Traffic)
	}
	if stats.Traffic.UniSpillIn < 1 || stats.Traffic.UniSpillOut < 1 || stats.Traffic.UniSpillRouted < 2 {
		t.Fatalf("expected uni-spill in>=1 out>=1 total>=2, got %+v", stats.Traffic)
	}
	if stats.Auth.UnauthRejections < 2 {
		t.Fatalf("expected >=2 unauth rejections, got %+v", stats.Auth)
	}
	if stats.Runtime.Goroutines <= 0 || stats.Runtime.HeapAllocBytes == 0 || stats.Runtime.SysBytes == 0 {
		t.Fatalf("expected populated runtime mem stats, got %+v", stats.Runtime)
	}
	if stats.QUIC.ActiveTotal < 1 || stats.QUIC.ActiveBare != 0 {
		t.Fatalf("expected authenticated WT peer to release bare QUIC slot while holding total slot, got %+v", stats.QUIC)
	}
}

func TestStatsDroppedSendsAndRateLimitCounters(t *testing.T) {
	limits := DefaultLimits()
	limits.QueueCap = 4
	limits.RatePerSec = 10
	limits.RateBurst = 2
	limits.MaxRateDrops = 100

	hub := NewHub(limits)
	verifier, err := NewTicketVerifier("drop-rate-secret-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	relay := NewRelayServer(hub, verifier, []string{"https://play.cozycommons.dev"}, "drop-admin-secret")

	p1 := NewPeer(testClaim("sender", 1), "wt", limits)
	p2 := NewPeer(testClaim("receiver", 2), "ws", limits)
	hub.Register(p1)
	hub.Register(p2)

	frame := make([]byte, 16)
	binary.BigEndian.PutUint32(frame[4:8], p2.IP)

	// Send 10 frames instantly: first 2 pass burst, next 8 are rate-limited.
	for i := 0; i < 10; i++ {
		hub.RouteDatagram(p1, frame)
	}
	// Overflow receiver's QueueCap (4) directly via a second sender with fresh burst.
	p3 := NewPeer(testClaim("sender2", 3), "ws", RelayLimits{
		MaxRooms: 64, MaxPeersPerRoom: 18, QueueCap: 4, RatePerSec: 1000, RateBurst: 100, MaxRateDrops: 100,
	})
	hub.Register(p3)
	for i := 0; i < 10; i++ {
		hub.RouteDatagram(p3, frame)
	}

	snap := relay.StatsSnapshot()
	if snap.Traffic.RateLimitedDrops != 8 {
		t.Fatalf("expected 8 rate-limited drops, got %d", snap.Traffic.RateLimitedDrops)
	}
	if snap.Traffic.DroppedSends < 6 {
		t.Fatalf("expected >=6 queue-overflow dropped sends, got %d", snap.Traffic.DroppedSends)
	}
	if snap.Peers.WT != 1 || snap.Peers.WS != 2 || snap.Peers.Active != 3 {
		t.Fatalf("unexpected peer split: %+v", snap.Peers)
	}
}
