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
	relay = NewRelayServer(hub, verifier, nil, adminSecret)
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
	wtSrv := &webtransport.Server{
		H3: http3.Server{
			Handler:         handler,
			TLSConfig:       tlsCfg,
			EnableDatagrams: true,
			QUICConfig: &quic.Config{
				EnableDatagrams: true,
				MaxIdleTimeout:  30 * time.Second,
			},
		},
		CheckOrigin: func(*http.Request) bool { return true },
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

func TestTicketVerifyEdgeCases(t *testing.T) {
	v, err := NewTicketVerifier("super-secret-relay-key-123456")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	valid := TicketClaims{
		Room:       "mw3-alpha",
		UserID:     "user-1",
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
	badOctet := TicketClaims{
		Room: "bo1-room1", UserID: "u2", ExpiresAt: now + 300,
		Profile: ProfileIPv412, SeatID: 255, Host: false, Name: "Bad", MaxPlayers: 4,
	}
	if _, err := v.Issue(badOctet); err == nil {
		t.Fatal("expected broadcast octet 255 rejection")
	}
}

func TestMixedWebTransportAndWebSocketPeer16Room(t *testing.T) {
	const secret = "test-relay-secret-peer16-0123456789"
	const adminSecret = "test-admin-secret-0123456789"
	relay, wtAddr, wsBase, adminBase, cleanup := startTestRelay(t, secret, adminSecret)
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	exp := time.Now().Unix() + 600
	hostTicket, err := relay.verifier.Issue(TicketClaims{
		Room: "mw3-test1", UserID: "host-u", ExpiresAt: exp,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "ChromeHost", MaxPlayers: 8,
	})
	if err != nil {
		t.Fatal(err)
	}
	guestTicket, err := relay.verifier.Issue(TicketClaims{
		Room: "mw3-test1", UserID: "guest-u", ExpiresAt: exp,
		Profile: ProfilePeer16, SeatID: 1, Host: false, Name: "SafariGuest", MaxPlayers: 8,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Host connects via real QUIC/HTTP3 WebTransport.
	dialer := webtransport.Dialer{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
		QUICConfig:      &quic.Config{EnableDatagrams: true},
	}
	defer dialer.Close()
	_, hostSess, err := dialer.Dial(ctx, "https://"+wtAddr+"/wt/peer16/mw3-test1", nil)
	if err != nil {
		t.Fatalf("WT dial failed: %v", err)
	}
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

	// Guest connects to the EXACT SAME room via WebSocket.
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

	// Host should receive "joined" over WT control stream.
	joinLine, err := hostReader.ReadBytes('\n')
	if err != nil || !strings.Contains(string(joinLine), `"t":"joined"`) {
		t.Fatalf("expected joined event on WT host, got %q err=%v", string(joinLine), err)
	}

	// Guest (WS) -> Host (WT): destination peer 0, payload "ping-from-safari".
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

	// Host (WT) -> Guest (WS): destination peer 1, payload "pong-from-chrome".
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

	// Guest-to-guest (peer 2) must be rejected with control error.
	if err := guestConn.Write(ctx, websocket.MessageBinary, []byte{0, 2, 0xaa}); err != nil {
		t.Fatal(err)
	}
	mt, errFrame, err := guestConn.Read(ctx)
	if err != nil || mt != websocket.MessageText || !strings.Contains(string(errFrame), `"guest_to_guest"`) {
		t.Fatalf("expected guest_to_guest error, got type=%v body=%q err=%v", mt, string(errFrame), err)
	}

	// Admin kick rejects missing/bad auth and disconnects guest with valid auth.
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

	exp := time.Now().Unix() + 600
	tHost, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-zm01", UserID: "bo1-host", ExpiresAt: exp,
		Profile: ProfileIPv412, SeatID: 2, Host: true, Name: "Host", MaxPlayers: 4,
	})
	tGuest, _ := relay.verifier.Issue(TicketClaims{
		Room: "bo1-zm01", UserID: "bo1-guest", ExpiresAt: exp,
		Profile: ProfileIPv412, SeatID: 3, Host: false, Name: "Guest", MaxPlayers: 4,
	})

	dialer := webtransport.Dialer{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{http3.NextProtoH3}},
		QUICConfig:      &quic.Config{EnableDatagrams: true},
	}
	defer dialer.Close()
	_, hostSess, err := dialer.Dial(ctx, "https://"+wtAddr+"/wt/ipv4_12/bo1-zm01", nil)
	if err != nil {
		t.Fatalf("WT dial failed: %v", err)
	}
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
	if err != nil || !strings.Contains(string(helloLine), `"ip":"10.36.0.2"`) {
		t.Fatalf("unexpected BO1 WT hello: %q err=%v", string(helloLine), err)
	}

	guestConn, _, err := websocket.Dial(ctx, wsBase+"/ws/ipv4_12/bo1-zm01?ticket="+tGuest, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer guestConn.CloseNow()
	_, guestHello, err := guestConn.Read(ctx)
	if err != nil || !strings.Contains(string(guestHello), `"ip":"10.36.0.3"`) {
		t.Fatalf("unexpected BO1 WS hello: %q err=%v", string(guestHello), err)
	}

	// Guest tries to spoof src_ip = 10.36.0.99 while sending an oversized 3000-byte BO1 frame to 10.36.0.2.
	// Server MUST overwrite src_ip with 10.36.0.3 AND deliver it to the WT host via uni-stream spill!
	bigFrame := make([]byte, 12+3000)
	binary.BigEndian.PutUint32(bigFrame[0:4], IPv4SubnetPrefixU32|99) // spoofed
	binary.BigEndian.PutUint32(bigFrame[4:8], IPv4SubnetPrefixU32|2)  // dst host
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
	gotSrc := binary.BigEndian.Uint32(gotFrame[0:4])
	if gotSrc != (IPv4SubnetPrefixU32 | 3) {
		t.Fatalf("src IP was not server-stamped: got %#x, want %#x", gotSrc, IPv4SubnetPrefixU32|3)
	}
	if !bytes.Equal(gotFrame[12:], bigFrame[12:]) {
		t.Fatal("oversized spilled payload corrupted")
	}

	// Now host sends an oversized 2500-byte frame via client uni-stream spill to broadcast (255.255.255.255).
	bcast := make([]byte, 12+2500)
	binary.BigEndian.PutUint32(bcast[0:4], 0) // stamped by server -> 10.36.0.2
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
	if binary.BigEndian.Uint32(gotBcast[0:4]) != (IPv4SubnetPrefixU32 | 2) {
		t.Fatalf("broadcast src IP not stamped to host: %#x", binary.BigEndian.Uint32(gotBcast[0:4]))
	}
	if len(gotBcast) != len(bcast) || !bytes.HasPrefix(gotBcast[12:], []byte("bo1-system-link-oversized-broadcast")) {
		t.Fatal("broadcast payload mismatch")
	}
}
