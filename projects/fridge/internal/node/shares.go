package node

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

var (
	ErrPersonNotAdded = errors.New("node: a machine can only change access for people already added; add them once at https://cozycommons.dev/fridge?view=sharing")
	ErrUnknownThing   = errors.New("node: nothing published has that name; run fridge share list")
	ErrOwnCopyOnly    = errors.New("node: that game only plays from each person's own files, so it cannot be shared")
	ErrBadPerson      = errors.New("node: name a person by username, not email")
)

var usernameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,30}$`)

type ShareChange struct {
	Username   string   `json:"username"`
	Shared     bool     `json:"shared"`
	Things     []string `json:"things,omitempty"`
	Everything bool     `json:"everything,omitempty"`
	DryRun     bool     `json:"dry_run,omitempty"`
}

func (c *Client) Shares(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	_, err := c.call(ctx, http.MethodGet, "/fridge/node/shares", nil, &out)
	return out, err
}

func (c *Client) ChangeShares(ctx context.Context, change ShareChange) (json.RawMessage, error) {
	change.Username = strings.ToLower(strings.TrimPrefix(change.Username, "@"))
	if !usernameRE.MatchString(change.Username) {
		return nil, ErrBadPerson
	}
	var out json.RawMessage
	status, err := c.call(ctx, http.MethodPut, "/fridge/node/shares", change, &out)
	switch status {
	case http.StatusForbidden:
		return nil, ErrPersonNotAdded
	case http.StatusNotFound:
		return nil, ErrUnknownThing
	case http.StatusConflict:
		return nil, ErrOwnCopyOnly
	}
	return out, err
}
