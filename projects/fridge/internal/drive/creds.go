package drive

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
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

type driveConfig struct {
	Root         string `json:"root"`
	RootFolderID string `json:"root_folder_id"`
}

const (
	credentialReads = 4
	credentialPause = 50 * time.Millisecond
)

func LoadCredentials(p config.Paths) (Credentials, error) {
	c, err := readCredentials(p)
	for i := 1; i < credentialReads && (errors.Is(err, ErrNoClient) || errors.Is(err, ErrNoToken)); i++ {
		time.Sleep(credentialPause)
		c, err = readCredentials(p)
	}
	return c, err
}

func readCredentials(p config.Paths) (Credentials, error) {
	var c Credentials
	var cfg driveConfig
	cfgErr := config.ReadJSON(p.Drive, &cfg)
	if cfgErr != nil && !errors.Is(cfgErr, config.ErrMissing) {
		return c, cfgErr
	}
	c.Root, c.RootFolderID = cfg.Root, cfg.RootFolderID
	found := cfgErr == nil
	for account, dst := range map[string]any{config.DriveClient: &c.Client, config.DriveToken: &c.Token} {
		data, err := p.Secrets().Get(account)
		if errors.Is(err, keystore.ErrNotFound) {
			continue
		}
		if err != nil {
			return c, err
		}
		if err := json.Unmarshal(data, dst); err != nil {
			return c, err
		}
		found = true
	}
	if !found {
		return c, ErrNoCredentials
	}
	return c, c.Validate()
}

func SaveCredentials(p config.Paths, c Credentials) error {
	if err := c.Validate(); err != nil {
		return err
	}
	client, err := json.Marshal(c.Client)
	if err != nil {
		return err
	}
	if err := p.Secrets().Set(config.DriveClient, client); err != nil {
		return err
	}
	if err := saveToken(p, c.Token); err != nil {
		return err
	}
	return config.UpdateFields(p.Drive, map[string]string{"root": c.Root, "root_folder_id": c.RootFolderID})
}

func saveToken(p config.Paths, t *oauth2.Token) error {
	data, err := json.Marshal(t)
	if err != nil {
		return err
	}
	return p.Secrets().Set(config.DriveToken, data)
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
	paths config.Paths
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
	stored, err := LoadCredentials(p.paths)
	if err == nil && p.creds.Token != nil && stored.Token.RefreshToken != p.creds.Token.RefreshToken {
		return t, nil
	}
	saved := *t
	if err := saveToken(p.paths, &saved); err != nil {
		return nil, err
	}
	p.creds.Token = &saved
	return t, nil
}

type Endpoints struct {
	API      string
	TokenURL string
	HTTP     *http.Client
}

func Open(ctx context.Context, paths config.Paths, e Endpoints, opts Options) (*Drive, error) {
	creds, err := LoadCredentials(paths)
	if err != nil {
		return nil, err
	}
	base := e.HTTP
	if base == nil {
		base = http.DefaultClient
	}
	tokenCtx := context.WithValue(context.WithoutCancel(ctx), oauth2.HTTPClient, base)
	cfg := OAuthConfig(creds.Client, "", e.TokenURL)
	src := &persisting{base: oauth2.ReuseTokenSource(creds.Token, cfg.TokenSource(tokenCtx, creds.Token)), creds: creds, paths: paths}
	opts.API = e.API
	opts.HTTP = oauth2.NewClient(tokenCtx, src)
	opts.Root = creds.Root
	opts.RootFolderID = creds.RootFolderID
	return New(opts), nil
}
