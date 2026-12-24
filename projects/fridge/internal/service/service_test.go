package service

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type recorder struct {
	calls []string
	fail  map[string]bool
}

func (r *recorder) run(name string, args ...string) ([]byte, error) {
	call := name + " " + strings.Join(args, " ")
	r.calls = append(r.calls, call)
	for prefix := range r.fail {
		if strings.HasPrefix(call, prefix) {
			return nil, errors.New("denied")
		}
	}
	return []byte("active\n"), nil
}

func TestInstallWritesLoginServices(t *testing.T) {
	dir := t.TempDir()
	base := Spec{Exe: "/opt/fridge & co/fridge", Home: "/data/fridge", Log: "/data/fridge/serve.log", UserDir: dir, UID: 501}

	mac := base
	mac.OS = "darwin"
	r := &recorder{}
	if _, err := Install(mac, r.run); err != nil {
		t.Fatal(err)
	}
	plist, _ := os.ReadFile(filepath.Join(dir, "Library", "LaunchAgents", Label+".plist"))
	for _, want := range []string{"<string>/opt/fridge &amp; co/fridge</string>", "<string>serve</string>", "<key>FRIDGE_HOME</key>", "<key>RunAtLoad</key>"} {
		if !strings.Contains(string(plist), want) {
			t.Errorf("plist misses %q", want)
		}
	}
	if r.calls[len(r.calls)-1] != "launchctl bootstrap gui/501 "+mac.PlistPath() {
		t.Errorf("calls %v", r.calls)
	}

	linux := base
	linux.OS = "linux"
	r = &recorder{}
	if _, err := Install(linux, r.run); err != nil {
		t.Fatal(err)
	}
	unit, _ := os.ReadFile(linux.UnitPath())
	if !strings.Contains(string(unit), `ExecStart="/opt/fridge & co/fridge" serve`) || !strings.Contains(string(unit), `Environment="FRIDGE_HOME=/data/fridge"`) || !strings.Contains(string(unit), "WantedBy=default.target") {
		t.Errorf("unit:\n%s", unit)
	}
	if strings.Join(r.calls, ";") != "systemctl --user daemon-reload;systemctl --user enable --now "+Unit {
		t.Errorf("calls %v", r.calls)
	}
	if st, _ := Status(linux, r.run); !st.Present || !st.Running {
		t.Errorf("status %+v", st)
	}
	if _, err := Uninstall(linux, r.run); err != nil || exists(linux.UnitPath()) {
		t.Fatalf("uninstall %v", err)
	}

	win := base
	win.OS = "windows"
	win.Exe, win.Log = `C:\Users\me\fridge.exe`, `C:\Users\me\.fridge\serve.log`
	r = &recorder{}
	res, err := Install(win, r.run)
	if err != nil || res.Method != "schtasks" {
		t.Fatalf("res %+v err %v", res, err)
	}
	if !strings.Contains(r.calls[0], `/SC ONLOGON`) || !strings.Contains(r.calls[0], `conhost.exe --headless "C:\Users\me\fridge.exe" serve --log "C:\Users\me\.fridge\serve.log"`) {
		t.Errorf("calls %v", r.calls)
	}
	r = &recorder{fail: map[string]bool{"schtasks /Create": true}}
	if res, err := Install(win, r.run); err != nil || res.Method != "run-key" {
		t.Fatalf("fallback %+v %v", res, err)
	}

	if _, err := Install(Spec{OS: "plan9"}, r.run); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("got %v", err)
	}
}
