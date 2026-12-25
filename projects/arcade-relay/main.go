package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/quic-go/quic-go/http3"
)

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return fallback
	}
	return n
}

func parseAllowedOrigins(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

const (
	minAdminSecretBytes   = 16
	maxConcurrentAuthReqs = 16
)

func newAPIAuthorizer(verifyURL, secret string) JoinAuthorizer {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	sem := make(chan struct{}, maxConcurrentAuthReqs)
	return func(claims TicketClaims) (bool, int, string) {
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		case <-time.After(400 * time.Millisecond):
			return false, 4429, "lobby verification busy"
		}
		body, err := json.Marshal(map[string]any{
			"room":           claims.Room,
			"user_id":        claims.UserID,
			"profile":        claims.Profile,
			"seat_id":        claims.SeatID,
			"membership_seq": claims.MembershipSeq,
		})
		if err != nil {
			return false, 4403, "authorization failed"
		}
		req, err := http.NewRequest(http.MethodPost, verifyURL, bytes.NewReader(body))
		if err != nil {
			return false, 4403, "authorization failed"
		}
		req.Header.Set("Authorization", "Bearer "+secret)
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return false, 4408, "lobby verification unavailable"
		}
		defer resp.Body.Close()
		var out struct {
			Allow  bool   `json:"allow"`
			Code   int    `json:"code"`
			Reason string `json:"reason"`
		}
		if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&out) != nil {
			return false, 4403, "not authorized"
		}
		return out.Allow, out.Code, out.Reason
	}
}

func main() {
	addr := envOr("ARCADE_RELAY_ADDR", ":443")
	certFile := envOr("ARCADE_RELAY_TLS_CERT", "")
	keyFile := envOr("ARCADE_RELAY_TLS_KEY", "")
	ticketSecret := envOr("ARCADE_RELAY_TICKET_SECRET", "")
	adminAddr := envOr("ARCADE_RELAY_ADMIN_ADDR", "")
	adminSecret := envOr("ARCADE_RELAY_ADMIN_SECRET", "")
	verifyURL := envOr("ARCADE_RELAY_VERIFY_URL", "")
	stateFile := envOr("ARCADE_RELAY_STATE_FILE", "")
	idleExitSec := envInt("ARCADE_RELAY_IDLE_EXIT_SECONDS", 0)
	origins := parseAllowedOrigins(envOr("ARCADE_RELAY_ALLOWED_ORIGINS", ""))

	verifier, err := NewTicketVerifier(ticketSecret)
	if err != nil {
		log.Fatalf("arcade-relay: %v", err)
	}
	if len(origins) == 0 {
		log.Fatalf("arcade-relay: ARCADE_RELAY_ALLOWED_ORIGINS is required")
	}
	if certFile == "" || keyFile == "" {
		log.Fatalf("arcade-relay: ARCADE_RELAY_TLS_CERT and ARCADE_RELAY_TLS_KEY are required")
	}
	cert, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		log.Fatalf("arcade-relay: load TLS cert: %v", err)
	}

	hub := NewHub(DefaultLimits())
	if stateFile != "" {
		if err := hub.SetStateFile(stateFile); err != nil {
			log.Fatalf("arcade-relay: load state file: %v", err)
		}
	}
	if adminSecret != "" && len(adminSecret) < minAdminSecretBytes {
		log.Fatalf("arcade-relay: ARCADE_RELAY_ADMIN_SECRET must be at least %d characters", minAdminSecretBytes)
	}
	if verifyURL != "" && adminSecret != "" {
		hub.SetAuthorizer(newAPIAuthorizer(verifyURL, adminSecret))
	}

	relay := NewRelayServer(hub, verifier, origins, adminSecret)

	tlsCfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS13,
		NextProtos:   []string{http3.NextProtoH3, "http/1.1"},
	}

	udpAddr, err := net.ResolveUDPAddr("udp", addr)
	if err != nil {
		log.Fatalf("arcade-relay: resolve UDP addr: %v", err)
	}
	udpConn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		log.Fatalf("arcade-relay: listen UDP: %v", err)
	}
	defer udpConn.Close()

	rawTCPLn, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("arcade-relay: listen TCP: %v", err)
	}
	defer rawTCPLn.Close()

	tcpLn := relay.WrapTCPListener(rawTCPLn)
	tcpServer := relay.NewTCPServer(addr, tlsCfg)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	wtRunner, err := relay.StartWTPacketConn(ctx, udpConn, tlsCfg)
	if err != nil {
		log.Fatalf("arcade-relay: start WebTransport listener: %v", err)
	}

	if adminAddr != "" && adminSecret != "" {
		adminSrv := &http.Server{
			Addr:              adminAddr,
			Handler:           relay.AdminHandler(),
			ReadHeaderTimeout: 5 * time.Second,
			ReadTimeout:       5 * time.Second,
			WriteTimeout:      5 * time.Second,
			IdleTimeout:       15 * time.Second,
			MaxHeaderBytes:    DefaultTCPMaxHeaderBytes,
		}
		go func() {
			log.Printf("arcade-relay: admin listening on %s", adminAddr)
			if err := adminSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				log.Printf("arcade-relay: admin server error: %v", err)
			}
		}()
		defer func() {
			shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = adminSrv.Shutdown(shutCtx)
		}()
	}

	if idleExitSec > 0 {
		idleDur := time.Duration(idleExitSec) * time.Second
		go func() {
			ticker := time.NewTicker(15 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					_, peers, emptySince := hub.Stats()
					if peers == 0 && time.Since(emptySince) >= idleDur {
						log.Printf("arcade-relay: idle for %v with 0 peers, exiting cleanly", idleDur)
						stop()
						return
					}
				}
			}
		}()
	}

	errCh := make(chan error, 2)
	go func() {
		log.Printf("arcade-relay: WebTransport (UDP) listening on %s", addr)
		errCh <- wtRunner.Wait()
	}()
	go func() {
		log.Printf("arcade-relay: WebSocket (TCP) listening on %s", addr)
		errCh <- tcpServer.ServeTLS(tcpLn, "", "")
	}()

	select {
	case <-ctx.Done():
		log.Printf("arcade-relay: shutting down")
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Printf("arcade-relay: listener exited: %v", err)
		}
	}

	_ = wtRunner.Close()
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = tcpServer.Shutdown(shutCtx)
}
