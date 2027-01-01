package drive

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/oauth2"
)

var (
	ErrRcloneConfig    = errors.New("drive: rclone config not found")
	ErrRcloneEncrypted = errors.New("drive: rclone config is encrypted")
	ErrRcloneRemote    = errors.New("drive: rclone remote is missing or not a Drive remote")
	ErrRcloneShared    = errors.New("drive: shared drive remotes are not supported")
)

type Env struct {
	Getenv   func(string) string
	Home     string
	LookPath func(string) (string, error)
	GOOS     string
}

func SystemEnv() Env {
	home, _ := os.UserHomeDir()
	return Env{Getenv: os.Getenv, Home: home, LookPath: exec.LookPath, GOOS: runtime.GOOS}
}

func RcloneConfigCandidates(e Env) []string {
	if v := e.Getenv("RCLONE_CONFIG"); v != "" {
		return []string{v}
	}
	var out []string
	if exe, err := e.LookPath("rclone"); err == nil {
		out = append(out, filepath.Join(filepath.Dir(exe), "rclone.conf"))
	}
	if x := e.Getenv("XDG_CONFIG_HOME"); x != "" {
		out = append(out, filepath.Join(x, "rclone", "rclone.conf"))
	}
	if e.GOOS == "windows" {
		if a := e.Getenv("APPDATA"); a != "" {
			out = append(out, filepath.Join(a, "rclone", "rclone.conf"))
		}
	}
	if e.Home != "" {
		out = append(out,
			filepath.Join(e.Home, ".config", "rclone", "rclone.conf"),
			filepath.Join(e.Home, ".rclone.conf"))
	}
	return out
}

func FindRcloneConfig(e Env) (string, error) {
	for _, p := range RcloneConfigCandidates(e) {
		if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
			return p, nil
		}
	}
	return "", ErrRcloneConfig
}

func parseINI(data []byte) (map[string]map[string]string, error) {
	out := map[string]map[string]string{}
	var cur map[string]string
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	first := true
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if first {
			line = strings.TrimPrefix(line, "\uFEFF")
		}
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if first && strings.HasPrefix(line, "RCLONE_ENCRYPT_V") {
			return nil, ErrRcloneEncrypted
		}
		first = false
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			cur = map[string]string{}
			out[strings.TrimSpace(line[1:len(line)-1])] = cur
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || cur == nil {
			continue
		}
		cur[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return out, scanner.Err()
}

func Adopt(configPath, spec string, fallback Client) (Credentials, error) {
	name, root, _ := strings.Cut(spec, ":")
	root = strings.Trim(root, "/")
	if root == "" {
		root = DefaultRoot
	}
	data, err := os.ReadFile(configPath)
	if errors.Is(err, os.ErrNotExist) {
		return Credentials{}, ErrRcloneConfig
	}
	if err != nil {
		return Credentials{}, err
	}
	sections, err := parseINI(data)
	if err != nil {
		return Credentials{}, err
	}
	sec, ok := sections[name]
	if !ok || sec["type"] != "drive" {
		return Credentials{}, ErrRcloneRemote
	}
	if sec["team_drive"] != "" {
		return Credentials{}, ErrRcloneShared
	}
	client := Client{ID: sec["client_id"], Secret: sec["client_secret"]}
	if client.ID == "" {
		client = fallback
	}
	var tok oauth2.Token
	if sec["token"] == "" || json.Unmarshal([]byte(sec["token"]), &tok) != nil {
		return Credentials{}, ErrNoToken
	}
	creds := Credentials{Client: client, Token: &tok, Root: root, RootFolderID: sec["root_folder_id"]}
	return creds, creds.Validate()
}
