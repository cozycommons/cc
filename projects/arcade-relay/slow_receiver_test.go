package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

func joinedPeer(t *testing.T, r *RelayServer, room, user string) *Peer {
	t.Helper()
	r.hub.mu.RLock()
	defer r.hub.mu.RUnlock()
	peer := r.hub.rooms[room].byUser[user]
	if peer == nil {
		t.Fatalf("%s is not in %s", user, room)
	}
	return peer
}

func TestTooLargePeer16FrameKeepsReceiverConnected(t *testing.T) {
	relay, addr, _, _, stop := startTestRelay(t, "slow-receiver-secret-0123456789", "")
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	now := time.Now().Unix()
	tok, err := relay.verifier.Issue(TicketClaims{
		Room: "openbf-large", UserID: "host", IssuedAt: now, ExpiresAt: now + 90,
		Profile: ProfilePeer16, SeatID: 0, Host: true, Name: "Host", MaxPlayers: 8,
	})
	if err != nil {
		t.Fatal(err)
	}
	sess := dialWT(t, ctx, "https://"+addr+"/wt/peer16/openbf-large")
	defer sess.CloseWithError(0, "")
	ctrl, err := sess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hello, _ := json.Marshal(map[string]string{"type": "hello", "ticket": tok})
	if _, err := ctrl.Write(append(hello, '\n')); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(ctrl).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}

	peer := joinedPeer(t, relay, "openbf-large", "host")
	peer.EnqueueDatagram(make([]byte, 3000))
	peer.EnqueueDatagram([]byte{0, 1, 'o', 'k'})
	got, err := sess.ReceiveDatagram(ctx)
	if err != nil || string(got[2:]) != "ok" {
		t.Fatalf("expected the next frame after a too-large one, got %q err=%v", got, err)
	}
	if peer.IsClosed() {
		t.Fatal("a too-large frame disconnected its receiver")
	}
	if n := relay.transportDroppedSends.Load(); n != 1 {
		t.Fatalf("expected 1 dropped send, got %d", n)
	}
}

// stallSpills fills every unidirectional stream the client allows, so the next large frame blocks,
// then keeps sending large frames until the peer closes or the test ends.
func stallSpills(ctx context.Context, peer *Peer) {
	large := make([]byte, 12+3000)
	binary.BigEndian.PutUint32(large[4:8], peer.IP)
	for i := 0; i < DefaultQueueCap; i++ {
		peer.EnqueueDatagram(large)
	}
	go func() {
		tick := time.NewTicker(50 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-tick.C:
				peer.EnqueueDatagram(large)
			case <-peer.Done():
				return
			case <-ctx.Done():
				return
			}
		}
	}()
}

func expectControl(t *testing.T, peer *Peer, reader *bufio.Reader, within time.Duration) {
	t.Helper()
	peer.EnqueueControl(map[string]string{"t": "during-stall"})
	line := make(chan string, 1)
	go func() {
		text, _ := reader.ReadString('\n')
		line <- text
	}()
	select {
	case text := <-line:
		if text != "{\"t\":\"during-stall\"}\n" {
			t.Fatalf("unexpected control message %q", text)
		}
	case <-time.After(within):
		t.Fatalf("no control message within %v of a stall", within)
	}
}

func TestStalledSpillRecoversAfterThreeSeconds(t *testing.T) {
	t.Parallel()
	relay, addr, _, _, stop := startTestRelay(t, "slow-receiver-secret-0123456789", "")
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	sess, _, reader := reviewJoin(t, ctx, relay, addr, "a", 1)
	defer sess.CloseWithError(0, "")
	peer := joinedPeer(t, relay, "zm-abc123", "a")

	started := time.Now()
	stallSpills(ctx, peer)
	time.Sleep(200 * time.Millisecond)
	expectControl(t, peer, reader, 2500*time.Millisecond)
	time.Sleep(time.Until(started.Add(3 * time.Second)))
	if relay.transportDroppedSends.Load() == 0 {
		t.Fatal("the receiver never stalled")
	}
	sentWhileStalled := relay.uniSpillOut.Load()

	go func() {
		for {
			stream, err := sess.AcceptUniStream(ctx)
			if err != nil {
				return
			}
			go func(stream *webtransport.ReceiveStream) { _, _ = io.Copy(io.Discard, stream) }(stream)
		}
	}()
	// Longer than the stall limit, so a stall that was never reset would close the session here.
	time.Sleep(time.Until(started.Add(maxSpillStall + 2*time.Second)))
	if peer.IsClosed() {
		t.Fatalf("a 3 s stall closed the receiver: %+v", peer.CloseReason())
	}
	if sent := relay.uniSpillOut.Load(); sent < sentWhileStalled+20 {
		t.Fatalf("large frames did not resume: %d before, %d after", sentWhileStalled, sent)
	}
}

func TestPermanentSpillStallClosesInBoundedTime(t *testing.T) {
	t.Parallel()
	relay, addr, _, _, stop := startTestRelay(t, "slow-receiver-secret-0123456789", "")
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	sess, _, reader := reviewJoin(t, ctx, relay, addr, "a", 1)
	defer sess.CloseWithError(0, "")
	peer := joinedPeer(t, relay, "zm-abc123", "a")

	started := time.Now()
	stallSpills(ctx, peer)
	time.Sleep(200 * time.Millisecond)
	expectControl(t, peer, reader, 2500*time.Millisecond)
	select {
	case <-sess.Context().Done():
	case <-time.After(maxSpillStall + 2*time.Second):
		t.Fatal("a permanent stall did not close the session")
	}
	if took := time.Since(started); took < maxSpillStall {
		t.Fatalf("closed after only %v", took)
	}
	if why := peer.CloseReason(); why.Code != 4408 {
		t.Fatalf("expected 4408, got %+v", why)
	}
}
