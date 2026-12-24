package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

func selfSignedTLS(t *testing.T) tls.Certificate {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "localhost"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
	}
}

func startTestRelay(t *testing.T, secret, adminSecret string) (relay *RelayServer, wtAddr string, wsBase string, adminBase string, cleanup func()) {
	t.Helper()
	verifier, err := NewTicketVerifier(secret)
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(DefaultLimits())
	relay = NewRelayServer(hub, verifier, []string{"https://play.cozycommons.dev"}, adminSecret)
	handler := relay.Handler()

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
	h3Srv := &http3.Server{
		Handler:         handler,
		TLSConfig:       tlsCfg,
		EnableDatagrams: true,
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout:                   30 * time.Second,
		},
	}
	webtransport.ConfigureHTTP3Server(h3Srv)
	wtSrv := &webtransport.Server{
		H3:          h3Srv,
		CheckOrigin: relay.checkOrigin,
	}
	relay.wt = wtSrv
	go func() { _ = wtSrv.Serve(udpConn) }()

	wsSrv := httptest.NewServer(handler)
	adminSrv := httptest.NewServer(relay.AdminHandler())

	return relay, udpConn.LocalAddr().String(), "ws" + strings.TrimPrefix(wsSrv.URL, "http"), adminSrv.URL, func() {
		_ = wtSrv.Close()
		_ = udpConn.Close()
		wsSrv.Close()
		adminSrv.Close()
	}
}

func testClaim(user string, seat uint16) TicketClaims {
	now := time.Now().Unix()
	return TicketClaims{
		Room:       "zm-abc123",
		UserID:     user,
		IssuedAt:   now,
		ExpiresAt:  now + 600,
		Profile:    ProfileIPv412,
		SeatID:     seat,
		Name:       user,
		MaxPlayers: 4,
	}
}

func dialWT(t *testing.T, ctx context.Context, url string) *webtransport.Session {
	t.Helper()
	d := webtransport.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
		},
	}
	t.Cleanup(func() { _ = d.Close() })
	_, s, err := d.Dial(ctx, url, nil)
	if err != nil {
		t.Fatalf("WT dial failed: %v", err)
	}
	return s
}

func TestTicketVerifyEdgeCasesAndOriginFailClosed(t *testing.T) {
	v, err := NewTicketVerifier("super-secret-relay-key-123456")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	valid := TicketClaims{
		Room:       "mw3-alpha",
		UserID:     "user-1",
		IssuedAt:   now,
		ExpiresAt:  now + 300,
		Profile:    ProfilePeer16,
		SeatID:     0,
		Host:       true,
		Name:       "Host",
		MaxPlayers: 8,
	}
	tok, err := v.Issue(valid)
	if err != nil {
		t.Fatal(err)
	}
	got, err := v.Verify(tok, ProfilePeer16, "mw3-alpha")
	if err != nil || got.UserID != "user-1" || !got.Host {
		t.Fatalf("expected valid ticket, got %+v err=%v", got, err)
	}
	if _, err := v.Verify(tok, ProfileIPv412, "mw3-alpha"); err == nil {
		t.Fatal("expected profile mismatch rejection")
	}
	if _, err := v.Verify(tok, ProfilePeer16, "mw3-other"); err == nil {
		t.Fatal("expected room mismatch rejection")
	}
	if _, err := v.Verify(tok[:len(tok)-1]+"A", ProfilePeer16, "mw3-alpha"); err == nil {
		t.Fatal("expected tampered signature rejection")
	}
	other, _ := NewTicketVerifier("different-secret-relay-key-999")
	if _, err := other.Verify(tok, ProfilePeer16, "mw3-alpha"); err == nil {
		t.Fatal("expected wrong-secret rejection")
	}
	expired := valid
	expired.ExpiresAt = now - 10
	if _, err := v.Issue(expired); err == nil {
		t.Fatal("expected expired ticket rejection")
	}
	// Seat 1 is valid for BO1 (10.36.0.1); broadcast octet 255 is rejected.
	if _, err := v.Issue(testClaim("host", 1)); err != nil {
		t.Fatalf("expected BO1 octet 1 to be valid: %v", err)
	}
	if _, err := v.Issue(testClaim("bad", 255)); err == nil {
		t.Fatal("expected broadcast octet 255 rejection")
	}
	// Multi-byte UTF-8 name within 64 bytes is accepted; >64 bytes is rejected.
	cjk := strings.Repeat("猫", 21) // 63 UTF-8 bytes
	cjkClaim := valid
	cjkClaim.Name = cjk
	if _, err := v.Issue(cjkClaim); err != nil {
		t.Fatalf("expected 63-byte UTF-8 name to pass: %v", err)
	}
	cjkClaim.Name = strings.Repeat("猫", 22) // 66 UTF-8 bytes
	if _, err := v.Issue(cjkClaim); err == nil {
		t.Fatal("expected 66-byte UTF-8 name to be rejected")
	}

	// Empty allowlist must fail closed for any browser Origin header.
	failClosed := NewRelayServer(NewHub(DefaultLimits()), v, nil, "")
	reqWithOrigin := httptest.NewRequest(http.MethodGet, "/wt/peer16/mw3-alpha", nil)
	reqWithOrigin.Header.Set("Origin", "https://evil.example")
	if failClosed.checkOrigin(reqWithOrigin) {
		t.Fatal("expected empty allowedOrigins to reject browser Origin")
	}
}

func TestReviewNoTicketMemory(t *testing.T) {
	_, addr, _, _, stop := startTestRelay(t, "review-secret-0123456789", "")
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	s := dialWT(t, ctx, "https://"+addr+"/wt/peer16/mw3-test1")
	defer s.CloseWithError(0, "")
	st, err := s.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	chunk := bytes.Repeat([]byte("x"), 64*1024)
	sent := 0
	stopped := false
	deadline := time.Now().Add(4 * time.Second)
	for sent < 32<<20 && time.Now().Before(deadline) {
		n, err := st.Write(chunk)
		sent += n
		if err != nil {
			stopped = true
			break
		}
	}
	if !stopped {
		// Wait briefly for server close to propagate.
		select {
		case <-s.Context().Done():
			stopped = true
		case <-time.After(2 * time.Second):
		}
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	heapDelta := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	if !stopped {
		t.Fatalf("server failed to close unauthenticated newline-free flood (sent=%d bytes)", sent)
	}
	if heapDelta > 16<<20 {
		t.Fatalf("heap grew too much on newline-free flood: %d MB", heapDelta>>20)
	}
}

func TestReviewControlQueue(t *testing.T) {
	h := NewHub(DefaultLimits())
	p := NewPeer(testClaim("a", 1), "wt", DefaultLimits())
	h.Register(p)
	for i := 0; i < 300000; i++ {
		h.HandleControl(p, []byte(`{"type":"ping"}`))
	}
	p.mu.Lock()
	qlen := len(p.controlQueue)
	closed := p.closed
	p.mu.Unlock()
	if !closed {
		t.Fatalf("expected peer to be closed under control flood, queue=%d", qlen)
	}
	if qlen > DefaultControlQueueCap {
		t.Fatalf("control queue exceeded cap: got %d, max %d", qlen, DefaultControlQueueCap)
	}
}

func TestReviewKickBanAndCloseAreSticky(t *testing.T) {
	const sec = "review-secret-0123456789"
	h := NewHub(DefaultLimits())
	v, _ := NewTicketVerifier(sec)

	oldClaim := testClaim("bad", 2)
	oldClaim.IssuedAt = time.Now().Unix() - 5
	oldTok, err := v.Issue(oldClaim)
	if err != nil {
		t.Fatal(err)
	}
	host := NewPeer(testClaim("host", 1), "ws", DefaultLimits())
	bad := NewPeer(oldClaim, "ws", DefaultLimits())
	h.Register(host)
	h.Register(bad)

	// Kicked user cannot rejoin with the old ticket.
	if !h.KickUser("zm-abc123", "bad", "kicked") {
		t.Fatal("expected KickUser to report kicked=true")
	}
	verifiedOld, err := v.Verify(oldTok, ProfileIPv412, "zm-abc123")
	if err != nil {
		t.Fatal(err)
	}
	if ok, _, _ := h.Register(NewPeer(verifiedOld, "ws", DefaultLimits())); ok {
		t.Fatal("kicked player rejoined with old ticket")
	}

	// Banned user cannot rejoin even with a brand-new ticket.
	h.KickUser("zm-abc123", "bad", "banned")
	freshClaim := testClaim("bad", 2)
	freshClaim.IssuedAt = time.Now().Unix() + 1
	if ok, _, _ := h.Register(NewPeer(freshClaim, "ws", DefaultLimits())); ok {
		t.Fatal("banned player rejoined with fresh ticket")
	}

	// Closed room cannot be reopened by any ticket.
	h.CloseRoom("zm-abc123", "closed_by_host")
	if ok, _, _ := h.Register(NewPeer(testClaim("host", 1), "ws", DefaultLimits())); ok {
		t.Fatal("closed room was reopened by an existing ticket")
	}
}

func TestReviewSameSeatRejected(t *testing.T) {
	h := NewHub(DefaultLimits())
	host := NewPeer(testClaim("host", 1), "ws", DefaultLimits())
	a := NewPeer(testClaim("a", 2), "ws", DefaultLimits())
	b := NewPeer(testClaim("b", 2), "ws", DefaultLimits())
	if ok, _, why := h.Register(host); !ok {
		t.Fatalf("host register failed: %s", why)
	}
	if ok, _, why := h.Register(a); !ok {
		t.Fatalf("a register failed: %s", why)
	}
	if ok, code, _ := h.Register(b); ok || code != 4409 {
		t.Fatalf("expected second player on seat 2 to be rejected with 4409, got ok=%v code=%d", ok, code)
	}
	f := make([]byte, 16)
	copy(f[4:8], a.IPBytes[:])
	h.RouteDatagram(host, f)
	a.mu.Lock()
	aCount := len(a.datagramQueue)
	a.mu.Unlock()
	b.mu.Lock()
	bCount := len(b.datagramQueue)
	b.mu.Unlock()
	if aCount != 1 || bCount != 0 {
		t.Fatalf("expected packet on seat 2 to reach only a: a=%d b=%d", aCount, bCount)
	}
}

func TestReviewPlayingButNoControlStaysAlive(t *testing.T) {
	relay, addr, _, _, stop := startTestRelay(t, "review-secret-0123456789", "")
	defer stop()
	relay.hub.limits.IdleTimeout = 1200 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	tok, err := relay.verifier.Issue(testClaim("a", 1))
	if err != nil {
		t.Fatal(err)
	}
	s := dialWT(t, ctx, "https://"+addr+"/wt/ipv4_12/zm-abc123")
	defer s.CloseWithError(0, "")
	st, err := s.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hello, _ := json.Marshal(map[string]string{"type": "hello", "ticket": tok})
	if _, err := st.Write(append(hello, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(st).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}

	// Send datagrams for 2.5s (> 2x idle limit) with ZERO control messages; session must stay open.
	frame := make([]byte, 40)
	end := time.Now().Add(2500 * time.Millisecond)
	for time.Now().Before(end) {
		if err := s.SendDatagram(frame); err != nil {
			t.Fatalf("session dropped while actively sending datagrams: %v", err)
		}
		select {
		case <-s.Context().Done():
			t.Fatal("WT session closed mid-match while sending datagrams")
		case <-time.After(25 * time.Millisecond):
		}
	}

	// Once datagrams stop, session must eventually close for idle within ~3s.
	select {
	case <-s.Context().Done():
	case <-time.After(4 * time.Second):
		t.Fatal("expected idle WT session to close after traffic stopped")
	}
}

func TestMixedWebTransportAndWebSocketPeer16Room(t *testing.T) {
	const secret = "test-relay-secret-peer16-0123456789"
	const adminSecret = "test-admin-secret-0123456789"
	relay, wtAddr, wsBase, adminBase, cleanup := startTestRelay(t, secret, adminSecret)
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	now := time.Now().Unix()
	hostTicket, err := relay.verifier.Issue(TicketClaims{
		Room: "mw3-test1", UserID: "host-u", IssuedAt: now, ExpiresAt: now + 600,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "ChromeHost", MaxPlayers: 8,
	})
	if err != nil {
		t.Fatal(err)
	}
	guestTicket, err := relay.verifier.Issue(TicketClaims{
		Room: "mw3-test1", UserID: "guest-u", IssuedAt: now, ExpiresAt: now + 600,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "SafariGuest", MaxPlayers: 8,
	})
	if err != nil {
		t.Fatal(err)
	}

	hostSess := dialWT(t, ctx, "https://"+wtAddr+"/wt/peer16/mw3-test1")
	defer hostSess.CloseWithError(0, "")

	hostCtrl, err := hostSess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	helloMsg, _ := json.Marshal(map[string]string{"t": "hello", "ticket": hostTicket})
	if _, err := hostCtrl.Write(append(helloMsg, '\n')); err != nil {
		t.Fatal(err)
	}
	hostReader := bufio.NewReader(hostCtrl)
	line, err := hostReader.ReadBytes('\n')
	if err != nil || !strings.Contains(string(line), `"transport":"wt"`) {
		t.Fatalf("unexpected WT hello ack: %q err=%v", string(line), err)
	}

	guestConn, _, err := websocket.Dial(ctx, wsBase+"/ws/peer16/mw3-test1", nil)
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer guestConn.CloseNow()
	guestHello, _ := json.Marshal(map[string]string{"t": "hello", "ticket": guestTicket})
	if err := guestConn.Write(ctx, websocket.MessageText, guestHello); err != nil {
		t.Fatal(err)
	}
	_, guestAck, err := guestConn.Read(ctx)
	if err != nil || !strings.Contains(string(guestAck), `"transport":"ws"`) {
		t.Fatalf("unexpected WS hello ack: %q err=%v", string(guestAck), err)
	}

	joinLine, err := hostReader.ReadBytes('\n')
	if err != nil || !strings.Contains(string(joinLine), `"t":"joined"`) {
		t.Fatalf("expected joined event on WT host, got %q err=%v", string(joinLine), err)
	}

	// Admin /peers lists both active users; /start broadcasts authoritative match_seq + settings.
	peersReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, adminBase+"/internal/rooms/mw3-test1/peers", nil)
	peersReq.Header.Set("Authorization", "Bearer "+adminSecret)
	peersResp, err := http.DefaultClient.Do(peersReq)
	if err != nil || peersResp.StatusCode != http.StatusOK {
		t.Fatalf("admin /peers failed: %v %v", peersResp, err)
	}
	var peersBody struct {
		UserIDs []string `json:"user_ids"`
	}
	_ = json.NewDecoder(peersResp.Body).Decode(&peersBody)
	_ = peersResp.Body.Close()
	if len(peersBody.UserIDs) != 2 {
		t.Fatalf("expected 2 peers, got %v", peersBody.UserIDs)
	}

	startReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, adminBase+"/internal/rooms/mw3-test1/start", bytes.NewBufferString(`{"t":"start","match_seq":7,"settings":{"map":"dome"}}`))
	startReq.Header.Set("Authorization", "Bearer "+adminSecret)
	startResp, err := http.DefaultClient.Do(startReq)
	if err != nil || startResp.StatusCode != http.StatusOK {
		t.Fatalf("admin /start failed: %v %v", startResp, err)
	}
	_ = startResp.Body.Close()

	startLine, err := hostReader.ReadBytes('\n')
	if err != nil || !strings.Contains(string(startLine), `"match_seq":7`) {
		t.Fatalf("expected authoritative start on WT host, got %q err=%v", string(startLine), err)
	}
	_, guestStart, err := guestConn.Read(ctx)
	if err != nil || !strings.Contains(string(guestStart), `"match_seq":7`) {
		t.Fatalf("expected authoritative start on WS guest, got %q err=%v", string(guestStart), err)
	}

	// Bidirectional datagrams across WT <-> WS.
	g2h := append([]byte{0, 0}, []byte("ping-from-safari")...)
	if err := guestConn.Write(ctx, websocket.MessageBinary, g2h); err != nil {
		t.Fatal(err)
	}
	gotOnHost, err := hostSess.ReceiveDatagram(ctx)
	if err != nil {
		t.Fatalf("host ReceiveDatagram failed: %v", err)
	}
	if binary.BigEndian.Uint16(gotOnHost[:2]) != 1 || string(gotOnHost[2:]) != "ping-from-safari" {
		t.Fatalf("host got wrong stamped datagram: peer=%d payload=%q", binary.BigEndian.Uint16(gotOnHost[:2]), string(gotOnHost[2:]))
	}

	h2g := append([]byte{0, 1}, []byte("pong-from-chrome")...)
	if err := hostSess.SendDatagram(h2g); err != nil {
		t.Fatal(err)
	}
	msgType, gotOnGuest, err := guestConn.Read(ctx)
	if err != nil || msgType != websocket.MessageBinary {
		t.Fatalf("guest read failed: type=%v err=%v", msgType, err)
	}
	if binary.BigEndian.Uint16(gotOnGuest[:2]) != 0 || string(gotOnGuest[2:]) != "pong-from-chrome" {
		t.Fatalf("guest got wrong stamped datagram: peer=%d payload=%q", binary.BigEndian.Uint16(gotOnGuest[:2]), string(gotOnGuest[2:]))
	}

	// Guest-to-guest rejected.
	if err := guestConn.Write(ctx, websocket.MessageBinary, []byte{0, 2, 0xaa}); err != nil {
		t.Fatal(err)
	}
	mt, errFrame, err := guestConn.Read(ctx)
	if err != nil || mt != websocket.MessageText || !strings.Contains(string(errFrame), `"guest_to_guest"`) {
		t.Fatalf("expected guest_to_guest error, got type=%v body=%q err=%v", mt, string(errFrame), err)
	}

	// Admin kick rejects missing auth and disconnects guest with valid auth.
	unauthReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, adminBase+"/internal/rooms/mw3-test1/kick", bytes.NewBufferString(`{"user_id":"guest-u"}`))
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	if err != nil || unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauth admin kick, got %v err=%v", unauthResp, err)
	}
	_ = unauthResp.Body.Close()

	kickReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, adminBase+"/internal/rooms/mw3-test1/kick", bytes.NewBufferString(`{"user_id":"guest-u","reason":"kicked"}`))
	kickReq.Header.Set("Authorization", "Bearer "+adminSecret)
	kickResp, err := http.DefaultClient.Do(kickReq)
	if err != nil || kickResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on admin kick, got %v err=%v", kickResp, err)
	}
	_ = kickResp.Body.Close()

	_, closedFrame, err := guestConn.Read(ctx)
	if err != nil || !strings.Contains(string(closedFrame), `"reason":"kicked"`) {
		t.Fatalf("expected kicked control frame, got %q err=%v", string(closedFrame), err)
	}
}

func TestMixedIPv412SpoofPreventionAndUniSpill(t *testing.T) {
	const secret = "test-relay-secret-ipv412-0123456789"
	relay, wtAddr, wsBase, _, cleanup := startTestRelay(t, secret, "")
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	now := time.Now().Unix()
	tHost, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-zm01", UserID: "bo1-host", IssuedAt: now, ExpiresAt: now + 600,
		Profile: ProfileIPv412, SeatID: 1, Host: true, Name: "Host", MaxPlayers: 4,
	})
	tGuest, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-zm01", UserID: "bo1-guest", IssuedAt: now, ExpiresAt: now + 600,
		Profile: ProfileIPv412, SeatID: 2, Host: false, Name: "Guest", MaxPlayers: 4,
	})

	hostSess := dialWT(t, ctx, "https://"+wtAddr+"/wt/ipv4_12/bo1-zm01")
	defer hostSess.CloseWithError(0, "")
	hostCtrl, err := hostSess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	bo1Hello, _ := json.Marshal(map[string]string{"type": "hello", "ticket": tHost})
	if _, err := hostCtrl.Write(append(bo1Hello, '\n')); err != nil {
		t.Fatal(err)
	}
	hostReader := bufio.NewReader(hostCtrl)
	helloLine, err := hostReader.ReadBytes('\n')
	if err != nil || !strings.Contains(string(helloLine), `"ip":"10.36.0.1"`) {
		t.Fatalf("unexpected BO1 WT hello: %q err=%v", string(helloLine), err)
	}

	guestConn, _, err := websocket.Dial(ctx, wsBase+"/ws/ipv4_12/bo1-zm01?ticket="+tGuest, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer guestConn.CloseNow()
	_, guestHello, err := guestConn.Read(ctx)
	if err != nil || !strings.Contains(string(guestHello), `"ip":"10.36.0.2"`) {
		t.Fatalf("unexpected BO1 WS hello: %q err=%v", string(guestHello), err)
	}

	// Guest spoofs src_ip = 10.36.0.99 on a 3000-byte frame to 10.36.0.1 -> server stamps 10.36.0.2 and spills over uni-stream.
	bigFrame := make([]byte, 12+3000)
	binary.BigEndian.PutUint32(bigFrame[0:4], IPv4SubnetPrefixU32|99)
	binary.BigEndian.PutUint32(bigFrame[4:8], IPv4SubnetPrefixU32|1)
	binary.BigEndian.PutUint16(bigFrame[8:10], 3074)
	binary.BigEndian.PutUint16(bigFrame[10:12], 3074)
	for i := 12; i < len(bigFrame); i++ {
		bigFrame[i] = byte(i % 251)
	}
	if err := guestConn.Write(ctx, websocket.MessageBinary, bigFrame); err != nil {
		t.Fatal(err)
	}

	uni, err := hostSess.AcceptUniStream(ctx)
	if err != nil {
		t.Fatalf("expected oversized frame on WT uni-stream spill, got err=%v", err)
	}
	var lenBuf [2]byte
	if _, err := io.ReadFull(uni, lenBuf[:]); err != nil {
		t.Fatal(err)
	}
	gotLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if gotLen != len(bigFrame) {
		t.Fatalf("expected spilled frame len %d, got %d", len(bigFrame), gotLen)
	}
	gotFrame := make([]byte, gotLen)
	if _, err := io.ReadFull(uni, gotFrame); err != nil {
		t.Fatal(err)
	}
	if binary.BigEndian.Uint32(gotFrame[0:4]) != (IPv4SubnetPrefixU32 | 2) {
		t.Fatalf("src IP not server-stamped: got %#x", binary.BigEndian.Uint32(gotFrame[0:4]))
	}
	if !bytes.Equal(gotFrame[12:], bigFrame[12:]) {
		t.Fatal("oversized spilled payload corrupted")
	}

	// Host sends 2500-byte broadcast via client uni-stream spill.
	bcast := make([]byte, 12+2500)
	binary.BigEndian.PutUint32(bcast[4:8], IPv4GlobalBroadcast)
	binary.BigEndian.PutUint16(bcast[8:10], 3074)
	binary.BigEndian.PutUint16(bcast[10:12], 3074)
	copy(bcast[12:], []byte("bo1-system-link-oversized-broadcast"))

	outUni, err := hostSess.OpenUniStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var outHdr [2]byte
	binary.BigEndian.PutUint16(outHdr[:], uint16(len(bcast)))
	if _, err := outUni.Write(outHdr[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := outUni.Write(bcast); err != nil {
		t.Fatal(err)
	}
	_ = outUni.Close()

	mt, gotBcast, err := guestConn.Read(ctx)
	if err != nil || mt != websocket.MessageBinary {
		t.Fatalf("guest failed to receive spilled broadcast: mt=%v err=%v", mt, err)
	}
	if binary.BigEndian.Uint32(gotBcast[0:4]) != (IPv4SubnetPrefixU32 | 1) {
		t.Fatalf("broadcast src IP not stamped to host: %#x", binary.BigEndian.Uint32(gotBcast[0:4]))
	}
	if len(gotBcast) != len(bcast) || !bytes.HasPrefix(gotBcast[12:], []byte("bo1-system-link-oversized-broadcast")) {
		t.Fatal("broadcast payload mismatch")
	}
}
