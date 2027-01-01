package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
)

var ErrMissing = errors.New("config: file missing")

type Paths struct {
	Home       string
	Identity   string
	Recipients string
	Machine    string
	Drive      string
	Node       string
	secrets    *Secrets
}

func (p Paths) Secrets() *Secrets {
	if p.secrets != nil {
		return p.secrets
	}
	return newSecrets(p, nil, map[string]bool{}, BackendFile)
}

func Resolve() (Paths, error) {
	return ResolveWith(keystore.OS{Service: keystore.Service})
}

func ResolveWith(keychain keystore.Store) (Paths, error) {
	defaultHome := ""
	dir, dirErr := os.UserHomeDir()
	if dirErr == nil {
		defaultHome = filepath.Join(dir, ".fridge")
	}
	home := os.Getenv("FRIDGE_HOME")
	if home == "" {
		if dirErr != nil {
			return Paths{}, dirErr
		}
		home = defaultHome
	}
	p := Paths{
		Home:       home,
		Identity:   filepath.Join(home, "identity.txt"),
		Recipients: filepath.Join(home, "recipients.txt"),
		Machine:    filepath.Join(home, "machine.txt"),
		Drive:      filepath.Join(home, "drive.json"),
		Node:       filepath.Join(home, "node.json"),
	}
	pinned := map[string]bool{}
	if v := os.Getenv("FRIDGE_IDENTITY"); v != "" {
		p.Identity = v
		pinned[OwnerIdentity] = true
	}
	if v := os.Getenv("FRIDGE_RECIPIENTS"); v != "" {
		p.Recipients = v
	}
	mode := os.Getenv("FRIDGE_KEYSTORE")
	switch mode {
	case BackendOS, BackendFile:
	case "":
		if !sameDir(home, defaultHome) {
			mode = BackendFile
		}
	default:
		return Paths{}, ErrBadKeystore
	}
	p.secrets = newSecrets(p, keychain, pinned, mode)
	return p, nil
}

func newSecrets(p Paths, keychain keystore.Store, pinned map[string]bool, mode string) *Secrets {
	return &Secrets{
		Files: keystore.File{
			MachineKey:    {Path: p.Machine},
			OwnerIdentity: {Path: p.Identity},
			DriveToken:    {Path: p.Drive, Field: "token"},
			DriveClient:   {Path: p.Drive, Field: "client"},
			NodeToken:     {Path: p.Node, Field: "node_token", Text: true},
		},
		keychain: keychain,
		pinned:   pinned,
		mode:     mode,
	}
}

func sameDir(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	a, errA := filepath.Abs(a)
	b, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func ReadJSON(path string, v any) error {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return ErrMissing
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

func UpdateFields(path string, fields map[string]string) error {
	raw := map[string]json.RawMessage{}
	for k, v := range fields {
		if v == "" {
			continue
		}
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		raw[k] = b
	}
	return keystore.UpdateObject(path, func(obj map[string]json.RawMessage) {
		for k := range fields {
			if v, ok := raw[k]; ok {
				obj[k] = v
			} else {
				delete(obj, k)
			}
		}
	})
}

func WriteSecret(path string, data []byte, exclusive bool) error {
	return keystore.WriteFile(path, data, exclusive)
}
