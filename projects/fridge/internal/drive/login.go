package drive

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"

	"golang.org/x/oauth2"
)

var (
	ErrLoginDenied  = errors.New("drive: sign-in was denied or failed")
	ErrLoginTimeout = errors.New("drive: sign-in timed out")
)

type LoginOptions struct {
	AuthURL  string
	TokenURL string
	HTTP     *http.Client
	Browse   func(string) error
	Timeout  time.Duration
}

func Login(ctx context.Context, c Client, o LoginOptions) (*oauth2.Token, error) {
	if c.ID == "" {
		return nil, ErrNoClient
	}
	if o.Timeout == 0 {
		o.Timeout = 30 * time.Minute
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	defer ln.Close()
	cfg := OAuthConfig(c, o.AuthURL, o.TokenURL)
	cfg.RedirectURL = "http://" + ln.Addr().String() + "/"
	state := oauth2.GenerateVerifier()
	verifier := oauth2.GenerateVerifier()
	codes := make(chan string, 1)
	srv := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("state") != state {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		code := q.Get("code")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		if code == "" {
			w.Write([]byte("Cozy Fridge sign-in was not completed. You can close this tab.\n"))
		} else {
			w.Write([]byte("Cozy Fridge is signed in to Google Drive. You can close this tab.\n"))
		}
		select {
		case codes <- code:
		default:
		}
	})}
	go srv.Serve(ln)
	defer srv.Close()
	authURL := cfg.AuthCodeURL(state, oauth2.AccessTypeOffline, oauth2.ApprovalForce, oauth2.S256ChallengeOption(verifier))
	if err := o.Browse(authURL); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, o.Timeout)
	defer cancel()
	var code string
	select {
	case <-ctx.Done():
		return nil, ErrLoginTimeout
	case code = <-codes:
	}
	if code == "" {
		return nil, ErrLoginDenied
	}
	if o.HTTP != nil {
		ctx = context.WithValue(ctx, oauth2.HTTPClient, o.HTTP)
	}
	tok, err := cfg.Exchange(ctx, code, oauth2.VerifierOption(verifier))
	if err != nil {
		return nil, ErrLoginDenied
	}
	if tok.RefreshToken == "" {
		return nil, ErrNoToken
	}
	return tok, nil
}
