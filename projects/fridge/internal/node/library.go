package node

import (
	"context"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"

	"filippo.io/age"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
)

const MaxLibraryMembers = 20000

var (
	ErrForbidden    = errors.New("node: control plane refused the approval")
	ErrTooMany      = errors.New("node: object has more than 20000 members")
	ErrBadKind      = errors.New("node: kind must be media, site or game")
	ErrBadEntry     = errors.New("node: entry is not a member of the object")
	ErrNotPublished = errors.New("node: object is not published from this machine")
)

var LibraryKinds = map[string]bool{"media": true, "site": true, "game": true}

var fallbackTypes = map[string]string{
	".mp4":  "video/mp4",
	".m4v":  "video/mp4",
	".webm": "video/webm",
	".mkv":  "video/x-matroska",
	".vtt":  "text/vtt",
	".srt":  "application/x-subrip",
	".pdf":  "application/pdf",
	".html": "text/html",
	".htm":  "text/html",
	".txt":  "text/plain",
	".json": "application/json",
	".js":   "text/javascript",
	".mjs":  "text/javascript",
	".css":  "text/css",
	".wasm": "application/wasm",
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".svg":  "image/svg+xml",
	".mp3":  "audio/mpeg",
	".m4a":  "audio/mp4",
	".ogg":  "audio/ogg",
	".wav":  "audio/wav",
	".flac": "audio/flac",
}

func ContentType(name string) string {
	ext := strings.ToLower(path.Ext(name))
	if t, ok := fallbackTypes[ext]; ok {
		return t
	}
	if t := mime.TypeByExtension(ext); t != "" {
		if base, _, err := mime.ParseMediaType(t); err == nil {
			return base
		}
	}
	return "application/octet-stream"
}

type LibraryMember struct {
	Path        string `json:"path"`
	Size        uint64 `json:"size"`
	SHA256      string `json:"sha256"`
	ContentType string `json:"content_type"`
}

type LibraryEntry struct {
	ObjectSHA256 string          `json:"object_sha256"`
	Label        string          `json:"label"`
	Kind         string          `json:"kind"`
	Entry        string          `json:"entry"`
	Members      []LibraryMember `json:"members"`
}

func DefaultLabel(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	for strings.Contains(out, "--") {
		out = strings.ReplaceAll(out, "--", "-")
	}
	if len(out) > 48 {
		out = strings.Trim(out[:48], "-")
	}
	if out == "" {
		return "object"
	}
	return out
}

func BuildLibrary(o catalog.Object, members []catalog.Member, labelText, kind, entry string) (LibraryEntry, error) {
	if labelText == "" {
		labelText = DefaultLabel(o.Name)
	}
	if !label.MatchString(labelText) {
		return LibraryEntry{}, ErrBadLabel
	}
	if kind == "" {
		kind = "media"
	}
	if !LibraryKinds[kind] {
		return LibraryEntry{}, ErrBadKind
	}
	if len(members) > MaxLibraryMembers {
		return LibraryEntry{}, ErrTooMany
	}
	out := LibraryEntry{ObjectSHA256: o.ContentSHA256, Label: labelText, Kind: kind, Entry: entry, Members: make([]LibraryMember, len(members))}
	if out.ObjectSHA256 == "" {
		out.ObjectSHA256 = o.SHA256
	}
	found := entry == ""
	for i, m := range members {
		out.Members[i] = LibraryMember{Path: m.Path, Size: m.Size, SHA256: m.SHA256, ContentType: ContentType(m.Path)}
		found = found || m.Path == entry
	}
	if !found {
		return LibraryEntry{}, ErrBadEntry
	}
	return out, nil
}

func (c *Client) Publish(ctx context.Context, e LibraryEntry) (string, error) {
	var r struct {
		ID string `json:"library_id"`
	}
	if _, err := c.call(ctx, http.MethodPost, "/fridge/node/library", e, &r); err != nil {
		return "", err
	}
	if !safeID.MatchString(r.ID) {
		return "", ErrResponse
	}
	return r.ID, nil
}

func (c *Client) Unpublish(ctx context.Context, libraryID string) error {
	if !safeID.MatchString(libraryID) {
		return ErrNotPublished
	}
	_, err := c.call(ctx, http.MethodDelete, "/fridge/node/library/"+url.PathEscape(libraryID), nil, nil)
	return err
}

func (c *Client) ApproveEnrollment(ctx context.Context, enrollmentID, publicKey string) (string, error) {
	if !safeID.MatchString(enrollmentID) {
		return "", ErrBadTask
	}
	if _, err := age.ParseX25519Recipient(publicKey); err != nil {
		return "", ErrBadTask
	}
	var r struct {
		State string `json:"state"`
	}
	in := map[string]string{"age_public_key": publicKey, "witness": "tailnet_owner"}
	status, err := c.call(ctx, http.MethodPost, "/fridge/node/enrollments/"+url.PathEscape(enrollmentID)+"/approve", in, &r)
	if status == http.StatusForbidden {
		return "", ErrForbidden
	}
	if err != nil {
		return "", err
	}
	if r.State != "approved" {
		return "", ErrResponse
	}
	return r.State, nil
}
