package keystore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

type Location struct {
	Path  string
	Field string
	Text  bool
}

type File map[string]Location

func (f File) location(name string) (Location, error) {
	loc, ok := f[name]
	if !ok {
		return Location{}, fmt.Errorf("keystore: unknown entry %q", name)
	}
	return loc, nil
}

func (f File) Get(name string) ([]byte, error) {
	loc, err := f.location(name)
	if err != nil {
		return nil, err
	}
	if loc.Field == "" {
		data, err := os.ReadFile(loc.Path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, ErrNotFound
		}
		return data, err
	}
	obj, err := ReadObject(loc.Path)
	if err != nil {
		return nil, err
	}
	raw, ok := obj[loc.Field]
	if !ok || bytes.Equal(raw, []byte("null")) {
		return nil, ErrNotFound
	}
	if !loc.Text {
		var compact bytes.Buffer
		if err := json.Compact(&compact, raw); err != nil {
			return nil, err
		}
		return compact.Bytes(), nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, fmt.Errorf("keystore: %s field %s: %w", loc.Path, loc.Field, err)
	}
	if s == "" {
		return nil, ErrNotFound
	}
	return []byte(s), nil
}

func (f File) Set(name string, data []byte) error {
	loc, err := f.location(name)
	if err != nil {
		return err
	}
	if loc.Field == "" {
		return WriteFile(loc.Path, data, false)
	}
	raw := json.RawMessage(data)
	if loc.Text {
		if raw, err = json.Marshal(string(data)); err != nil {
			return err
		}
	} else if !json.Valid(data) {
		return fmt.Errorf("keystore: %s field %s needs JSON", loc.Path, loc.Field)
	}
	return UpdateObject(loc.Path, func(obj map[string]json.RawMessage) { obj[loc.Field] = raw })
}

func (f File) Create(name string, data []byte) error {
	loc, err := f.location(name)
	if err != nil {
		return err
	}
	if loc.Field == "" {
		return WriteFile(loc.Path, data, true)
	}
	if _, err := f.Get(name); err == nil {
		return fs.ErrExist
	} else if !errors.Is(err, ErrNotFound) {
		return err
	}
	return f.Set(name, data)
}

func (f File) Delete(name string) error {
	loc, err := f.location(name)
	if err != nil {
		return err
	}
	if loc.Field == "" {
		err := os.Remove(loc.Path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	return UpdateObject(loc.Path, func(obj map[string]json.RawMessage) { delete(obj, loc.Field) })
}

func ReadObject(path string) (map[string]json.RawMessage, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return map[string]json.RawMessage{}, nil
	}
	if err != nil {
		return nil, err
	}
	obj := map[string]json.RawMessage{}
	if err := json.Unmarshal(data, &obj); err != nil {
		return nil, fmt.Errorf("keystore: %s: %w", path, err)
	}
	return obj, nil
}

func UpdateObject(path string, change func(map[string]json.RawMessage)) error {
	obj, err := ReadObject(path)
	if err != nil {
		return err
	}
	change(obj)
	if len(obj) == 0 {
		err := os.Remove(path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	data, err := json.MarshalIndent(obj, "", " ")
	if err != nil {
		return err
	}
	return WriteFile(path, append(data, '\n'), false)
}

func WriteFile(path string, data []byte, exclusive bool) error {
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
