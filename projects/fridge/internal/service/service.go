package service

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	Label    = "dev.cozycommons.fridge"
	TaskName = "CozyFridge"
	Unit     = "cozy-fridge.service"
)

var ErrUnsupported = errors.New("service: this platform has no supported login service")

type Spec struct {
	OS      string
	Exe     string
	Home    string
	Log     string
	UserDir string
	UID     int
}

type Runner func(name string, args ...string) ([]byte, error)

func Exec(name string, args ...string) ([]byte, error) {
	return exec.Command(name, args...).CombinedOutput()
}

type Result struct {
	Platform string `json:"platform"`
	Method   string `json:"method"`
	Path     string `json:"path,omitempty"`
	Running  bool   `json:"running"`
	Present  bool   `json:"installed"`
}

func xmlText(s string) string {
	var b bytes.Buffer
	xml.EscapeText(&b, []byte(s))
	return b.String()
}

func (s Spec) PlistPath() string {
	return filepath.Join(s.UserDir, "Library", "LaunchAgents", Label+".plist")
}

func (s Spec) Plist() string {
	env := ""
	if s.Home != "" {
		env = "  <key>EnvironmentVariables</key>\n  <dict>\n    <key>FRIDGE_HOME</key>\n    <string>" + xmlText(s.Home) + "</string>\n  </dict>\n"
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>` + Label + `</string>
  <key>ProgramArguments</key>
  <array>
    <string>` + xmlText(s.Exe) + `</string>
    <string>serve</string>
  </array>
` + env + `  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardErrorPath</key>
  <string>` + xmlText(s.Log) + `</string>
  <key>StandardOutPath</key>
  <string>` + xmlText(s.Log) + `</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`
}

func (s Spec) UnitPath() string {
	return filepath.Join(s.UserDir, ".config", "systemd", "user", Unit)
}

func systemdQuote(v string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, "%", "%%", "$", "$$").Replace(v) + `"`
}

func (s Spec) UnitFile() string {
	env := ""
	if s.Home != "" {
		env = "Environment=" + systemdQuote("FRIDGE_HOME="+s.Home) + "\n"
	}
	return "[Unit]\nDescription=Cozy Fridge node agent\nAfter=network-online.target\nWants=network-online.target\n\n" +
		"[Service]\nExecStart=" + systemdQuote(s.Exe) + " serve\n" + env +
		"Restart=on-failure\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n"
}

func (s Spec) TaskCommand() string {
	return `conhost.exe --headless "` + s.Exe + `" serve --log "` + s.Log + `"`
}

func (s Spec) SchtasksCreate() []string {
	return []string{"/Create", "/TN", TaskName, "/TR", s.TaskCommand(), "/SC", "ONLOGON", "/RL", "LIMITED", "/F"}
}

const runKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`

func Install(s Spec, run Runner) (Result, error) {
	r := Result{Platform: s.OS, Present: true}
	switch s.OS {
	case "darwin":
		r.Method, r.Path = "launchd", s.PlistPath()
		if err := writeFile(r.Path, s.Plist()); err != nil {
			return r, err
		}
		target := "gui/" + strconv.Itoa(s.UID)
		run("launchctl", "bootout", target+"/"+Label)
		if _, err := run("launchctl", "bootstrap", target, r.Path); err != nil {
			return r, fmt.Errorf("launchctl bootstrap: %w", err)
		}
		r.Running = true
	case "linux":
		r.Method, r.Path = "systemd-user", s.UnitPath()
		if err := writeFile(r.Path, s.UnitFile()); err != nil {
			return r, err
		}
		if _, err := run("systemctl", "--user", "daemon-reload"); err != nil {
			return r, fmt.Errorf("systemctl daemon-reload: %w", err)
		}
		if _, err := run("systemctl", "--user", "enable", "--now", Unit); err != nil {
			return r, fmt.Errorf("systemctl enable: %w", err)
		}
		r.Running = true
	case "windows":
		r.Method = "schtasks"
		if _, err := run("schtasks", s.SchtasksCreate()...); err != nil {
			r.Method = "run-key"
			if _, err := run("reg", "add", runKey, "/v", TaskName, "/t", "REG_SZ", "/d", s.TaskCommand(), "/f"); err != nil {
				return r, fmt.Errorf("register login task: %w", err)
			}
			return r, nil
		}
		if _, err := run("schtasks", "/Run", "/TN", TaskName); err == nil {
			r.Running = true
		}
	default:
		return r, ErrUnsupported
	}
	return r, nil
}

func Uninstall(s Spec, run Runner) (Result, error) {
	r := Result{Platform: s.OS}
	switch s.OS {
	case "darwin":
		r.Method, r.Path = "launchd", s.PlistPath()
		run("launchctl", "bootout", "gui/"+strconv.Itoa(s.UID)+"/"+Label)
		return r, removeFile(r.Path)
	case "linux":
		r.Method, r.Path = "systemd-user", s.UnitPath()
		run("systemctl", "--user", "disable", "--now", Unit)
		if err := removeFile(r.Path); err != nil {
			return r, err
		}
		run("systemctl", "--user", "daemon-reload")
		return r, nil
	case "windows":
		r.Method = "schtasks"
		run("schtasks", "/End", "/TN", TaskName)
		run("schtasks", "/Delete", "/TN", TaskName, "/F")
		run("reg", "delete", runKey, "/v", TaskName, "/f")
		return r, nil
	}
	return r, ErrUnsupported
}

func Status(s Spec, run Runner) (Result, error) {
	r := Result{Platform: s.OS}
	switch s.OS {
	case "darwin":
		r.Method, r.Path = "launchd", s.PlistPath()
		r.Present = exists(r.Path)
		out, err := run("launchctl", "print", "gui/"+strconv.Itoa(s.UID)+"/"+Label)
		r.Running = err == nil && bytes.Contains(out, []byte("state = running"))
	case "linux":
		r.Method, r.Path = "systemd-user", s.UnitPath()
		r.Present = exists(r.Path)
		out, _ := run("systemctl", "--user", "is-active", Unit)
		r.Running = strings.TrimSpace(string(out)) == "active"
	case "windows":
		r.Method = "schtasks"
		out, err := run("schtasks", "/Query", "/TN", TaskName, "/FO", "LIST")
		if err == nil {
			r.Present = true
			r.Running = bytes.Contains(out, []byte("Running"))
			break
		}
		if _, err := run("reg", "query", runKey, "/v", TaskName); err == nil {
			r.Method, r.Present = "run-key", true
		}
	default:
		return r, ErrUnsupported
	}
	return r, nil
}

func writeFile(path, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), 0o644)
}

func removeFile(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
