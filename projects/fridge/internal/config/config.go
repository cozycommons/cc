package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

var ErrMissing = errors.New("config: file missing")

type Paths struct {
	Home       string
	Identity   string
	Recipients string
	Machine    string
	Drive      string
	Node       string
}

func Resolve() (Paths, error) {
	home := os.Getenv("FRIDGE_HOME")
	if home == "" {
		dir, err := os.UserHomeDir()
		if err != nil {
			return Paths{}, err
		}
		home = filepath.Join(dir, ".fridge")
	}
	p := Paths{
		Home:       home,
		Identity:   filepath.Join(home, "identity.txt"),
		Recipients: filepath.Join(home, "recipients.txt"),
		Machine:    filepath.Join(home, "machine.txt"),
		Drive:      filepath.Join(home, "drive.json"),
		Node:       filepath.Join(home, "node.json"),
	}
	if v := os.Getenv("FRIDGE_IDENTITY"); v != "" {
		p.Identity = v
	}
	if v := os.Getenv("FRIDGE_RECIPIENTS"); v != "" {
		p.Recipients = v
	}
	return p, nil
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

func WriteSecretJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	return WriteSecret(path, append(data, '\n'), false)
}

func WriteSecret(path string, data []byte, exclusive bool) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if exclusive {
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		_, err = f.Write(data)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			os.Remove(path)
		}
		return err
	}
	f, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	if err := f.Chmod(0o600); err != nil && !errors.Is(err, errors.ErrUnsupported) {
		f.Close()
		os.Remove(tmp)
		return err
	}
	_, err = f.Write(data)
	if serr := f.Sync(); err == nil {
		err = serr
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		os.Remove(tmp)
	}
	return err
}
