package node

import (
	"context"
	"errors"

	"filippo.io/age"
	"github.com/cozycommons/cc/projects/fridge/internal/config"
	"github.com/cozycommons/cc/projects/fridge/internal/drive"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

type ShareResult struct {
	SharedWith []string `json:"shared_with"`
	NotShared  []string `json:"not_shared"`
}

func ShareDrive(ctx context.Context, e Env) (ShareResult, error) {
	e.defaults()
	res := ShareResult{SharedWith: []string{}, NotShared: []string{}}
	state, err := LoadState(e.Paths)
	if err != nil {
		return res, err
	}
	creds, err := drive.LoadCredentials(e.Paths)
	if err != nil {
		return res, err
	}
	owner, err := readIdentity(e.Paths)
	if err != nil {
		return res, err
	}
	f, err := e.OpenFreezer(ctx)
	if err != nil {
		return res, err
	}
	if err := f.Ping(ctx); err != nil {
		return res, err
	}
	c := e.Client(state.Server, state.NodeToken)
	if _, err := c.Heartbeat(ctx, true, e.Version); err != nil {
		return res, err
	}
	me, err := c.Me(ctx)
	if err != nil {
		return res, err
	}
	for _, peer := range me.Peers {
		if peer.NodeID == state.NodeID {
			continue
		}
		name := peer.Name
		if !label.MatchString(name) {
			name = "unnamed"
		}
		if err := shareWith(ctx, c, peer, creds, owner); err != nil {
			res.NotShared = append(res.NotShared, name)
			continue
		}
		res.SharedWith = append(res.SharedWith, name)
	}
	return res, nil
}

func shareWith(ctx context.Context, c *Client, peer Peer, creds drive.Credentials, owner *age.X25519Identity) error {
	recipient, err := age.ParseX25519Recipient(peer.AgePublicKey)
	if err != nil || !safeID.MatchString(peer.NodeID) {
		return ErrHandoffTarget
	}
	sealed, err := sealHandoff(recipient, creds, owner)
	if err != nil {
		return err
	}
	_, err = c.PostHandoff(ctx, peer.NodeID, sealed)
	return err
}

func receiveDrive(ctx context.Context, p config.Paths, c *Client) (bool, error) {
	list, err := c.Handoffs(ctx)
	if err != nil || len(list) == 0 {
		return false, err
	}
	machine, err := keys.LoadMachine(p)
	if err != nil {
		return false, err
	}
	if machine == nil {
		return false, keys.ErrNoIdentity
	}
	local, err := readIdentity(p)
	if err != nil {
		return false, err
	}
	received := false
	var rejected error
	for _, h := range list {
		creds, owner, err := openHandoff(machine, h)
		if err == nil && owner.Recipient().String() != local.Recipient().String() {
			err = ErrIdentityConflict
		}
		if err != nil {
			rejected = err
		} else if err := drive.SaveCredentials(p, creds); err != nil {
			return received, err
		} else {
			received = true
		}
		if err := c.Ack(ctx, h.ID); err != nil && !errors.Is(err, ErrNotFound) {
			return received, err
		}
	}
	return received, rejected
}
