package keystore

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestFileFields(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "node.json")
	os.WriteFile(path, []byte(`{"server":"https://x","node_token":"fnode_abc"}`), 0o600)
	f := File{
		"token":  {Path: path, Field: "node_token", Text: true},
		"whole":  {Path: filepath.Join(dir, "machine.txt")},
		"object": {Path: path, Field: "obj"},
	}
	if v, err := f.Get("token"); err != nil || string(v) != "fnode_abc" {
		t.Fatalf("%q %v", v, err)
	}
	if _, err := f.Get("object"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err := f.Set("object", []byte(`{"a":1}`)); err != nil {
		t.Fatal(err)
	}
	if err := f.Set("object", []byte(`not json`)); err == nil {
		t.Fatal("non-JSON field accepted")
	}
	if v, err := f.Get("object"); err != nil || string(v) != `{"a":1}` {
		t.Fatalf("%q %v", v, err)
	}
	if err := f.Delete("token"); err != nil {
		t.Fatal(err)
	}
	obj, _ := ReadObject(path)
	if _, ok := obj["node_token"]; ok || string(obj["server"]) != `"https://x"` || !strings.Contains(string(obj["obj"]), `"a": 1`) {
		t.Fatalf("%v", obj)
	}
	if err := f.Create("whole", []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := f.Create("whole", []byte("two")); !errors.Is(err, os.ErrExist) {
		t.Fatal(err)
	}
	if err := f.Delete("whole"); err != nil {
		t.Fatal(err)
	}
	if err := f.Delete("whole"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Get("whole"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}

func TestOSKeychainRoundTrip(t *testing.T) {
	if os.Getenv("FRIDGE_TEST_OS_KEYCHAIN") != "1" {
		t.Skip("set FRIDGE_TEST_OS_KEYCHAIN=1 to write a dummy entry to the real OS keychain")
	}
	k := OS{Service: "cozy-fridge-test"}
	name := "dummy"
	t.Cleanup(func() { k.Delete(name) })
	want := []byte(`{"dummy":"` + strings.Repeat("x", 600) + `"}`)
	if err := k.Set(name, want); err != nil {
		t.Fatal(err)
	}
	got, err := k.Get(name)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("%q %v", got, err)
	}
	if err := k.Delete(name); err != nil {
		t.Fatal(err)
	}
	if _, err := k.Get(name); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err := k.Delete(name); err != nil {
		t.Fatal(err)
	}
	if !Probe(k) {
		t.Fatal("probe failed")
	}
	if runtime.GOOS == "windows" {
		if err := k.Set(name, bytes.Repeat([]byte("x"), WindowsLimit+1)); !errors.Is(err, ErrTooLarge) {
			t.Fatal(err)
		}
		if err := k.Set(name, bytes.Repeat([]byte("x"), WindowsLimit)); err != nil {
			t.Fatal(err)
		}
	}
}
