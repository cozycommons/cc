package config

import (
	"bytes"
	"errors"
	"io/fs"
	"slices"
	"sync"

	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
)

const (
	BackendOS   = "os"
	BackendFile = "file"

	MachineKey    = "machine"
	OwnerIdentity = "owner-identity"
	DriveToken    = "drive-token"
	DriveClient   = "drive-client"
	NodeToken     = "node-token"
)

var Accounts = []string{MachineKey, OwnerIdentity, DriveClient, DriveToken, NodeToken}

var (
	ErrBadKeystore  = errors.New("config: FRIDGE_KEYSTORE must be os or file")
	ErrFileKeystore = errors.New("config: the keystore backend is file, so there is no keychain to migrate to")
	ErrMigrateCheck = errors.New("config: keychain read-back differs from the file; the file was kept")
)

type Secrets struct {
	Files    keystore.File
	keychain keystore.Store
	pinned   map[string]bool
	mode     string
	once     sync.Once
	backend  string
}

func (s *Secrets) Backend() string {
	s.once.Do(func() {
		switch {
		case s.keychain == nil || s.mode == BackendFile:
			s.backend = BackendFile
		case s.mode == BackendOS || s.keychainInUse() || keystore.Probe(s.keychain):
			s.backend = BackendOS
		default:
			s.backend = BackendFile
		}
	})
	return s.backend
}

func (s *Secrets) keychainInUse() bool {
	return slices.ContainsFunc(Accounts, func(name string) bool {
		_, err := s.keychain.Get(name)
		return err == nil
	})
}

func (s *Secrets) keychainFor(name string) keystore.Store {
	if s.Backend() != BackendOS || s.pinned[name] {
		return nil
	}
	return s.keychain
}

func (s *Secrets) Get(name string) ([]byte, error) {
	v, err := s.Files.Get(name)
	if err == nil || !errors.Is(err, keystore.ErrNotFound) {
		return v, err
	}
	k := s.keychainFor(name)
	if k == nil {
		return nil, keystore.ErrNotFound
	}
	return k.Get(name)
}

func (s *Secrets) Set(name string, data []byte) error {
	if k := s.keychainFor(name); k != nil {
		_, err := s.Files.Get(name)
		if errors.Is(err, keystore.ErrNotFound) {
			err := k.Set(name, data)
			if !errors.Is(err, keystore.ErrTooLarge) {
				return err
			}
		} else if err != nil {
			return err
		}
	}
	return s.Files.Set(name, data)
}

func (s *Secrets) Create(name string, data []byte) error {
	if s.keychainFor(name) == nil {
		return s.Files.Create(name, data)
	}
	if _, err := s.Get(name); err == nil {
		return fs.ErrExist
	} else if !errors.Is(err, keystore.ErrNotFound) {
		return err
	}
	return s.Set(name, data)
}

func (s *Secrets) Where(name string) (string, error) {
	if _, err := s.Files.Get(name); err == nil {
		return BackendFile, nil
	} else if !errors.Is(err, keystore.ErrNotFound) {
		return "", err
	}
	k := s.keychainFor(name)
	if k == nil {
		return "", nil
	}
	if _, err := k.Get(name); err == nil {
		return BackendOS, nil
	} else if !errors.Is(err, keystore.ErrNotFound) {
		return "", err
	}
	return "", nil
}

type Warning struct {
	Account string `json:"account"`
	Code    string `json:"code"`
}

type Status struct {
	Backend  string    `json:"backend"`
	Warnings []Warning `json:"warnings,omitempty"`
}

func (s *Secrets) Status() Status {
	st := Status{Backend: s.Backend()}
	for _, name := range Accounts {
		if s.keychainFor(name) == nil {
			continue
		}
		v, err := s.Files.Get(name)
		switch {
		case errors.Is(err, keystore.ErrNotFound):
		case err != nil:
			st.Warnings = append(st.Warnings, Warning{name, "unreadable"})
		case !keystore.Fits(v):
			st.Warnings = append(st.Warnings, Warning{name, "too_large_for_keychain"})
		default:
			st.Warnings = append(st.Warnings, Warning{name, "not_migrated"})
		}
	}
	return st
}

type Migration struct {
	Account string `json:"account"`
	State   string `json:"state"`
}

func (s *Secrets) Migrate() ([]Migration, error) {
	if s.Backend() != BackendOS {
		return nil, ErrFileKeystore
	}
	var out []Migration
	for _, name := range Accounts {
		k := s.keychainFor(name)
		if k == nil {
			out = append(out, Migration{name, "pinned_to_file"})
			continue
		}
		v, err := s.Files.Get(name)
		if errors.Is(err, keystore.ErrNotFound) {
			state := "absent"
			if where, err := s.Where(name); err != nil {
				return out, err
			} else if where == BackendOS {
				state = "in_keychain"
			}
			out = append(out, Migration{name, state})
			continue
		}
		if err != nil {
			return out, err
		}
		if err := k.Set(name, v); errors.Is(err, keystore.ErrTooLarge) {
			out = append(out, Migration{name, "too_large_kept_in_file"})
			continue
		} else if err != nil {
			return out, err
		}
		got, err := k.Get(name)
		if err != nil {
			return out, err
		}
		if !bytes.Equal(got, v) {
			return out, ErrMigrateCheck
		}
		if err := s.Files.Delete(name); err != nil {
			return out, err
		}
		out = append(out, Migration{name, "moved"})
	}
	return out, nil
}
