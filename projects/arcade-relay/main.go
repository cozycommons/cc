package main

import (
	"context"
	"crypto/tls"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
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

func main() {
	addr := envOr("ARCADE_RELAY_ADDR", ":443")
	certFile := envOr("ARCADE_RELAY_TLS_CERT", "")
	keyFile := envOr("ARCADE_RELAY_TLS_KEY", "")
	ticketSecret := envOr("ARCADE_RELAY_TICKET_SECRET", "")
	adminAddr := envOr("ARCADE_RELAY_ADMIN_ADDR", "")
	adminSecret := envOr("ARCADE_RELAY_ADMIN_SECRET", "")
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
	relay := NewRelayServer(hub, verifier, origins, adminSecret)
	handler := relay.Handler()

	tlsCfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS13,
		NextProtos:   []string{http3.NextProtoH3, "http/1.1"},
	}

	h3Server := &http3.Server{
		Addr:            addr,
		Handler:         handler,
		TLSConfig:       tlsCfg,
		EnableDatagrams: true,
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout:                   DefaultIdleTimeout,
			KeepAlivePeriod:                  15 * time.Second,
		},
	}
	webtransport.ConfigureHTTP3Server(h3Server)
	wtServer := &webtransport.Server{
		H3:          h3Server,
		CheckOrigin: relay.checkOrigin,
	}
	relay.wt = wtServer

	tcpServer := &http.Server{
		Addr:              addr,
		Handler:           handler,
		TLSConfig:         tlsCfg,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if adminAddr != "" && adminSecret != "" {
		adminSrv := &http.Server{
			Addr:              adminAddr,
			Handler:           relay.AdminHandler(),
			ReadHeaderTimeout: 5 * time.Second,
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
		errCh <- wtServer.ListenAndServe()
	}()
	go func() {
		log.Printf("arcade-relay: WebSocket (TCP) listening on %s", addr)
		errCh <- tcpServer.ListenAndServeTLS("", "")
	}()

	select {
	case <-ctx.Done():
		log.Printf("arcade-relay: shutting down")
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Printf("arcade-relay: listener exited: %v", err)
		}
	}

	_ = wtServer.Close()
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = tcpServer.Shutdown(shutCtx)
}
