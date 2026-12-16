package drive

import (
	"context"
	"errors"
	"net/http"
	"os"
	"sync"

	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"golang.org/x/oauth2"
)

const (
	Scope           = "https://www.googleapis.com/auth/drive.file"
	DefaultAuthURL  = "https://accounts.google.com/o/oauth2/auth"
	DefaultTokenURL = "https://oauth2.googleapis.com/token"
)

var (
	ErrNoCredentials = errors.New("drive: no Drive credentials on this machine")
	ErrNoClient      = errors.New("drive: no OAuth client id and secret")
	ErrNoToken       = errors.New("drive: no refresh token")
)

type Client struct {
	ID     string `json:"id"`
	Secret string `json:"secret"`
}

type Credentials struct {
	Client       Client        `json:"client"`
	Token        *oauth2.Token `json:"token"`
	Root         string        `json:"root,omitempty"`
	RootFolderID string        `json:"root_folder_id,omitempty"`
}

func (c Credentials) Validate() error {
	if c.Client.ID == "" {
		return ErrNoClient
	}
	if c.Token == nil || c.Token.RefreshToken == "" {
		return ErrNoToken
	}
	return nil
}

func LoadCredentials(path string) (Credentials, error) {
	var c Credentials
	err := config.ReadJSON(path, &c)
	if errors.Is(err, config.ErrMissing) {
		return c, ErrNoCredentials
	}
	if err != nil {
		return c, err
	}
	return c, c.Validate()
}

func SaveCredentials(path string, c Credentials) error {
	if err := c.Validate(); err != nil {
		return err
	}
	return config.WriteSecretJSON(path, c)
}

func EnvClient() Client {
	return Client{ID: os.Getenv("FRIDGE_OAUTH_CLIENT_ID"), Secret: os.Getenv("FRIDGE_OAUTH_CLIENT_SECRET")}
}

func OAuthConfig(c Client, authURL, tokenURL string) *oauth2.Config {
	if authURL == "" {
		authURL = DefaultAuthURL
	}
	if tokenURL == "" {
		tokenURL = DefaultTokenURL
	}
	return &oauth2.Config{
		ClientID:     c.ID,
		ClientSecret: c.Secret,
		Endpoint:     oauth2.Endpoint{AuthURL: authURL, TokenURL: tokenURL, AuthStyle: oauth2.AuthStyleInParams},
		Scopes:       []string{Scope},
	}
}

type persisting struct {
	mu    sync.Mutex
	base  oauth2.TokenSource
	creds Credentials
	path  string
}

func (p *persisting) Token() (*oauth2.Token, error) {
	t, err := p.base.Token()
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.creds.Token != nil && p.creds.Token.AccessToken == t.AccessToken {
		return t, nil
	}
	next := p.creds
	saved := *t
	next.Token = &saved
	if err := SaveCredentials(p.path, next); err != nil {
		return nil, err
	}
	p.creds = next
	return t, nil
}

type Endpoints struct {
	API      string
	TokenURL string
	HTTP     *http.Client
}

func Open(ctx context.Context, path string, e Endpoints, opts Options) (*Drive, error) {
	creds, err := LoadCredentials(path)
	if err != nil {
		return nil, err
	}
	base := e.HTTP
	if base == nil {
		base = http.DefaultClient
	}
	tokenCtx := context.WithValue(context.WithoutCancel(ctx), oauth2.HTTPClient, base)
	cfg := OAuthConfig(creds.Client, "", e.TokenURL)
	src := &persisting{base: oauth2.ReuseTokenSource(creds.Token, cfg.TokenSource(tokenCtx, creds.Token)), creds: creds, path: path}
	opts.API = e.API
	opts.HTTP = oauth2.NewClient(tokenCtx, src)
	opts.Root = creds.Root
	opts.RootFolderID = creds.RootFolderID
	return New(opts), nil
}
