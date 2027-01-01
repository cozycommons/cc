package keystore

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"runtime"

	"github.com/zalando/go-keyring"
)

const (
	Service      = "cozy-fridge"
	WindowsLimit = 2560
	probeAccount = "probe"
)

var (
	ErrNotFound = errors.New("keystore: no such entry")
	ErrTooLarge = errors.New("keystore: entry too large for the OS keychain")
)

type Store interface {
	Get(name string) ([]byte, error)
	Set(name string, data []byte) error
	Delete(name string) error
}

type OS struct {
	Service string
}

func Fits(data []byte) bool {
	return runtime.GOOS != "windows" || len(data) <= WindowsLimit
}

func (k OS) Get(name string) ([]byte, error) {
	s, err := keyring.Get(k.Service, name)
	if errors.Is(err, keyring.ErrNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return []byte(s), nil
}

func (k OS) Set(name string, data []byte) error {
	if !Fits(data) {
		return ErrTooLarge
	}
	err := keyring.Set(k.Service, name, string(data))
	if errors.Is(err, keyring.ErrSetDataTooBig) {
		return ErrTooLarge
	}
	return err
}

func (k OS) Delete(name string) error {
	err := keyring.Delete(k.Service, name)
	if errors.Is(err, keyring.ErrNotFound) {
		return nil
	}
	return err
}

func Probe(s Store) bool {
	nonce := make([]byte, 16)
	rand.Read(nonce)
	want := []byte(hex.EncodeToString(nonce))
	account := probeAccount + "-" + string(want)
	if err := s.Set(account, want); err != nil {
		return false
	}
	got, err := s.Get(account)
	s.Delete(account)
	return err == nil && bytes.Equal(got, want)
}

type Memory struct {
	Entries map[string][]byte
	Limit   int
	Broken  bool
}

func (m *Memory) Get(name string) ([]byte, error) {
	if m.Broken {
		return nil, errors.New("keystore: memory store unavailable")
	}
	v, ok := m.Entries[name]
	if !ok {
		return nil, ErrNotFound
	}
	return bytes.Clone(v), nil
}

func (m *Memory) Set(name string, data []byte) error {
	if m.Broken {
		return errors.New("keystore: memory store unavailable")
	}
	if m.Limit > 0 && len(data) > m.Limit {
		return ErrTooLarge
	}
	if m.Entries == nil {
		m.Entries = map[string][]byte{}
	}
	m.Entries[name] = bytes.Clone(data)
	return nil
}

func (m *Memory) Delete(name string) error {
	if m.Broken {
		return errors.New("keystore: memory store unavailable")
	}
	delete(m.Entries, name)
	return nil
}
