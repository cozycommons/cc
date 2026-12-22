package config

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/keystore"
)

type untouchable struct{ t *testing.T }

func (u untouchable) Get(string) ([]byte, error) { u.t.Fatal("keychain read"); return nil, nil }
func (u untouchable) Set(string, []byte) error   { u.t.Fatal("keychain write"); return nil }
func (u untouchable) Delete(string) error        { u.t.Fatal("keychain delete"); return nil }

func env(t *testing.T, home, keystoreMode string) string {
	user := t.TempDir()
	t.Setenv("HOME", user)
	t.Setenv("USERPROFILE", user)
	t.Setenv("FRIDGE_HOME", home)
	t.Setenv("FRIDGE_IDENTITY", "")
	t.Setenv("FRIDGE_RECIPIENTS", "")
	t.Setenv("FRIDGE_KEYSTORE", keystoreMode)
	return filepath.Join(user, ".fridge")
}

func TestSelection(t *testing.T) {
	env(t, t.TempDir(), "")
	p, err := ResolveWith(untouchable{t})
	if err != nil || p.Secrets().Backend() != BackendFile {
		t.Fatalf("alternate home: %v", err)
	}
	if _, err := p.Secrets().Get(NodeToken); !errors.Is(err, keystore.ErrNotFound) {
		t.Fatal(err)
	}
	if err := p.Secrets().Set(NodeToken, []byte("fnode_x")); err != nil {
		t.Fatal(err)
	}
	p.Secrets().Status()

	def := env(t, "", "")
	p, _ = ResolveWith(&keystore.Memory{})
	if p.Home != def || p.Secrets().Backend() != BackendOS {
		t.Fatalf("default home %s backend %s", p.Home, p.Secrets().Backend())
	}
	env(t, "", "")
	if p, _ = ResolveWith(&keystore.Memory{Broken: true}); p.Secrets().Backend() != BackendFile {
		t.Fatal("failed probe must fall back to file")
	}
	def = env(t, "", "")
	t.Setenv("FRIDGE_HOME", def+string(filepath.Separator))
	if p, _ = ResolveWith(&keystore.Memory{}); p.Secrets().Backend() != BackendOS {
		t.Fatal("FRIDGE_HOME set to the default home is not an alternate home")
	}
	env(t, t.TempDir(), "os")
	if p, _ = ResolveWith(&keystore.Memory{Broken: true}); p.Secrets().Backend() != BackendOS {
		t.Fatal("FRIDGE_KEYSTORE=os wins over the home rule")
	}
	env(t, "", "file")
	if p, _ = ResolveWith(untouchable{t}); p.Secrets().Backend() != BackendFile {
		t.Fatal("FRIDGE_KEYSTORE=file")
	}
	env(t, "", "keychain")
	if _, err := ResolveWith(&keystore.Memory{}); !errors.Is(err, ErrBadKeystore) {
		t.Fatal(err)
	}
}

func osHome(t *testing.T, keychain keystore.Store) Paths {
	env(t, t.TempDir(), "os")
	p, err := ResolveWith(keychain)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestIdentityOverridePinsToFile(t *testing.T) {
	keychain := &keystore.Memory{}
	p := osHome(t, keychain)
	t.Setenv("FRIDGE_IDENTITY", filepath.Join(t.TempDir(), "id.txt"))
	p, _ = ResolveWith(keychain)
	if err := p.Secrets().Set(OwnerIdentity, []byte("AGE-SECRET-KEY-X")); err != nil {
		t.Fatal(err)
	}
	if len(keychain.Entries) != 0 {
		t.Fatal("FRIDGE_IDENTITY must keep the identity in its file")
	}
}

func legacyHome(t *testing.T, p Paths) map[string]string {
	os.MkdirAll(p.Home, 0o700)
	os.WriteFile(p.Machine, []byte("# machine\nAGE-SECRET-KEY-MACHINE\n"), 0o600)
	os.WriteFile(p.Identity, []byte("# owner\nAGE-SECRET-KEY-OWNER\n"), 0o600)
	os.WriteFile(p.Drive, []byte(`{"client":{"id":"cid","secret":"csecret"},"token":{"access_token":"a","refresh_token":"r"},"root":"coldstore"}`), 0o600)
	os.WriteFile(p.Node, []byte(`{"server":"https://api","node_id":"node-1","node_token":"fnode_tok","name":"pc"}`), 0o600)
	want := map[string]string{}
	for _, name := range Accounts {
		v, err := p.Secrets().Get(name)
		if err != nil {
			t.Fatal(name, err)
		}
		want[name] = string(v)
	}
	return want
}

func TestMigrate(t *testing.T) {
	keychain := &keystore.Memory{}
	p := osHome(t, keychain)
	want := legacyHome(t, p)
	if st := p.Secrets().Status(); len(st.Warnings) != len(Accounts) {
		t.Fatalf("%+v", st)
	}
	moved, err := p.Secrets().Migrate()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range moved {
		if m.State != "moved" {
			t.Fatalf("%+v", moved)
		}
	}
	for _, f := range []string{p.Machine, p.Identity} {
		if _, err := os.Stat(f); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s left behind", f)
		}
	}
	for _, f := range []string{p.Drive, p.Node} {
		data, _ := os.ReadFile(f)
		if bytes.Contains(data, []byte("secret")) || bytes.Contains(data, []byte("token")) {
			t.Fatalf("%s still holds secrets: %s", f, data)
		}
	}
	if data, _ := os.ReadFile(p.Drive); !bytes.Contains(data, []byte("coldstore")) {
		t.Fatal("drive config lost")
	}
	if data, _ := os.ReadFile(p.Node); !bytes.Contains(data, []byte("node-1")) {
		t.Fatal("node config lost")
	}
	for name, v := range want {
		got, err := p.Secrets().Get(name)
		if err != nil || string(got) != v || string(keychain.Entries[name]) != v {
			t.Fatalf("%s: %q %v", name, got, err)
		}
		if where, _ := p.Secrets().Where(name); where != BackendOS {
			t.Fatalf("%s in %s", name, where)
		}
	}
	if st := p.Secrets().Status(); st.Backend != BackendOS || len(st.Warnings) != 0 {
		t.Fatalf("%+v", st)
	}
	again, err := p.Secrets().Migrate()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range again {
		if m.State != "in_keychain" {
			t.Fatalf("%+v", again)
		}
	}
}

func TestMigrateInterruptedBeforeDelete(t *testing.T) {
	keychain := &keystore.Memory{}
	p := osHome(t, keychain)
	want := legacyHome(t, p)
	keychain.Set(NodeToken, []byte("fnode_stale"))
	if got, _ := p.Secrets().Get(NodeToken); string(got) != want[NodeToken] {
		t.Fatal("an unmigrated file must win over the keychain")
	}
	if err := p.Secrets().Set(NodeToken, []byte("fnode_new")); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(p.Node); !strings.Contains(string(data), "fnode_new") {
		t.Fatal("writes must go where the secret lives")
	}
	if _, err := p.Secrets().Migrate(); err != nil {
		t.Fatal(err)
	}
	if string(keychain.Entries[NodeToken]) != "fnode_new" {
		t.Fatal("rerun did not copy the file value")
	}
}

type lying struct{ keystore.Memory }

func (l *lying) Get(string) ([]byte, error) { return []byte("wrong"), nil }

func TestMigrateKeepsFileOnMismatch(t *testing.T) {
	p := osHome(t, &lying{})
	legacyHome(t, p)
	if _, err := p.Secrets().Migrate(); !errors.Is(err, ErrMigrateCheck) {
		t.Fatal(err)
	}
	if _, err := os.Stat(p.Machine); err != nil {
		t.Fatal("file deleted despite mismatch")
	}
}

func TestMigrateOversizeStaysInFile(t *testing.T) {
	p := osHome(t, &keystore.Memory{Limit: 39})
	legacyHome(t, p)
	moved, err := p.Secrets().Migrate()
	if err != nil {
		t.Fatal(err)
	}
	states := map[string]string{}
	for _, m := range moved {
		states[m.Account] = m.State
	}
	if states[DriveToken] != "too_large_kept_in_file" || states[NodeToken] != "moved" {
		t.Fatalf("%v", states)
	}
	if where, _ := p.Secrets().Where(DriveToken); where != BackendFile {
		t.Fatal(where)
	}
}

func TestMigrateNeedsKeychain(t *testing.T) {
	env(t, t.TempDir(), "")
	p, _ := ResolveWith(untouchable{t})
	if _, err := p.Secrets().Migrate(); !errors.Is(err, ErrFileKeystore) {
		t.Fatal(err)
	}
}

type readOnlyKeychain struct{ *keystore.Memory }

func (readOnlyKeychain) Set(string, []byte) error { return errors.New("wrote to the keychain") }

func TestSavedLoginIsReadWithoutProbing(t *testing.T) {
	keychain := readOnlyKeychain{&keystore.Memory{Entries: map[string][]byte{DriveClient: []byte("client")}}}
	s := newSecrets(Paths{Home: t.TempDir()}, keychain, map[string]bool{}, "")
	if v, err := s.Get(DriveClient); err != nil || string(v) != "client" {
		t.Fatalf("%q %v", v, err)
	}
}
