package freezer

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
	"github.com/cozycommons/cc/projects/fridge/internal/keys"
	"github.com/cozycommons/cc/projects/fridge/internal/remote"
)

const (
	Segments       = "_catalog/segments"
	CatalogDir     = "_catalog"
	PayloadKind    = "payload"
	DictKind       = "dict"
	copyBufferSize = 8 << 20
)

var (
	ErrBadName           = errors.New("namespace, name or class is not allowed")
	ErrConflict          = errors.New("that name already holds different content, class or retention")
	ErrMismatch          = errors.New("remote object failed its size or sha256 check")
	ErrUnknownRef        = errors.New("no such object in the local catalog")
	ErrNoMember          = errors.New("the object has no such member")
	ErrChanged           = errors.New("source changed while freezing")
	ErrBlockSize         = errors.New("block size must be a power of two from 64 KiB to 8 MiB")
	ErrBadTTL            = errors.New("ttl must be a positive duration such as 14d or 72h")
	ErrPublishTTL        = errors.New("objects with a ttl cannot be published")
	ErrIrreplaceableTTL  = errors.New("irreplaceable objects cannot set a ttl")
	ErrDeleteUnsupported = errors.New("remote does not support deleting expired objects")

	Namespace = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$`)
	Name      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	Classes   = map[string]bool{"regenerable": true, "cited": true, "irreplaceable": true}
	hostChars = regexp.MustCompile(`[^a-z0-9-]+`)
)

type Freezer struct {
	Remote  remote.Remote
	Keys    *keys.Keyring
	Catalog *catalog.Catalog
	Home    string
	Host    string
	Now     func() time.Time

	archives openArchives
}

func Open(r remote.Remote, k *keys.Keyring, home, host string) (*Freezer, error) {
	c, err := catalog.Open(filepath.Join(home, "catalog.sqlite"))
	if err != nil {
		return nil, err
	}
	host = strings.Trim(hostChars.ReplaceAllString(strings.ToLower(host), "-"), "-")
	if host == "" {
		host = "host"
	}
	return &Freezer{Remote: r, Keys: k, Catalog: c, Home: home, Host: host, Now: time.Now}, nil
}

func (f *Freezer) Close() error { return f.Catalog.Close() }

func (f *Freezer) TempDir() (string, func(), error) {
	base := filepath.Join(f.Home, "tmp")
	if err := os.MkdirAll(base, 0o700); err != nil {
		return "", nil, err
	}
	dir, err := os.MkdirTemp(base, "fridge-")
	if err != nil {
		return "", nil, err
	}
	return dir, func() { os.RemoveAll(dir) }, nil
}

func Stamp(t time.Time) string {
	return strings.Replace(t.UTC().Format("20060102T150405.000000Z"), ".", "", 1)
}

func ISOTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000000-07:00")
}

func (f *Freezer) ReadAll(ctx context.Context, rel string) ([]byte, error) {
	obj, err := f.Remote.Open(ctx, rel)
	if err != nil {
		return nil, err
	}
	defer obj.Close()
	buf := make([]byte, obj.Size())
	if _, err := obj.ReadAt(buf, 0); err != nil && !(errors.Is(err, io.EOF) && obj.Size() == 0) {
		return nil, err
	}
	return buf, nil
}

func baseNames(infos []remote.Info, prefix string) []string {
	var out []string
	for _, i := range infos {
		rest := strings.TrimPrefix(i.Path, prefix+"/")
		if rest != i.Path && !strings.Contains(rest, "/") {
			out = append(out, rest)
		}
	}
	sort.Strings(out)
	return out
}

type SyncResult struct {
	SnapshotLoaded  *string `json:"snapshot_loaded"`
	SegmentsApplied int     `json:"segments_applied"`
	SegmentsListed  int     `json:"segments_listed"`
	AccessLogError  string  `json:"access_log_error,omitempty"`
}

const syncFetches = 6

func (f *Freezer) fetchInOrder(ctx context.Context, dir string, names []string, apply func(string, []byte) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type fetched struct {
		raw []byte
		err error
	}
	window := make(chan chan fetched, syncFetches-1)
	go func() {
		defer close(window)
		for _, name := range names {
			result := make(chan fetched, 1)
			select {
			case window <- result:
			case <-ctx.Done():
				return
			}
			go func() {
				raw, err := f.ReadAll(ctx, dir+"/"+name)
				result <- fetched{raw, err}
			}()
		}
	}()
	for _, name := range names {
		result, ok := <-window
		if !ok {
			return ctx.Err()
		}
		got := <-result
		if got.err != nil {
			return got.err
		}
		if err := apply(name, got.raw); err != nil {
			return err
		}
	}
	return nil
}

func (f *Freezer) applySealedSegment(name string, raw []byte) error {
	body, err := keys.OpenMaybe(raw, f.Keys)
	if errors.Is(err, keys.ErrNotRecipient) || errors.Is(err, keys.ErrNoIdentity) {
		return fmt.Errorf("segment %s: %w", name, err)
	}
	if err != nil {
		return fmt.Errorf("%w: segment %s does not open: %v", catalog.ErrBadSegment, name, err)
	}
	records, err := catalog.ParseSegment(body)
	if err == nil && !keys.IsSealed(raw) {
		for _, r := range records {
			if r.Op == "delete" {
				return fmt.Errorf("%w: unsealed delete in %s", catalog.ErrBadSegment, name)
			}
		}
	}
	if err == nil {
		err = f.Catalog.ApplySegment(name, records)
	}
	if err != nil {
		return fmt.Errorf("segment %s: %w", name, err)
	}
	return nil
}

func (f *Freezer) Sync(ctx context.Context) (*SyncResult, error) {
	infos, err := f.Remote.List(ctx, CatalogDir)
	if err != nil {
		return nil, err
	}
	loaded, err := f.loadSnapshot(ctx, infos)
	if err != nil {
		return nil, err
	}
	listed := baseNames(infos, Segments)
	applied, err := f.Catalog.AppliedSegments()
	if err != nil {
		return nil, err
	}
	var missing []string
	for _, name := range listed {
		if strings.HasSuffix(name, ".jsonl") && !applied[name] {
			missing = append(missing, name)
		}
	}
	if err := f.fetchInOrder(ctx, Segments, missing, f.applySealedSegment); err != nil {
		return nil, err
	}
	if err := f.Catalog.SetState("last_sync", ISOTime(f.Now())); err != nil {
		return nil, err
	}
	res := &SyncResult{SnapshotLoaded: loaded, SegmentsApplied: len(missing), SegmentsListed: len(listed)}
	if err := errors.Join(f.pushAccess(ctx), f.pullAccess(ctx, baseNames(infos, AccessDir))); err != nil {
		res.AccessLogError = err.Error()
	}
	return res, nil
}

func (f *Freezer) loadSnapshot(ctx context.Context, infos []remote.Info) (*string, error) {
	var snaps []string
	for _, n := range baseNames(infos, CatalogDir) {
		if strings.HasPrefix(n, "snapshot-") && strings.HasSuffix(n, ".sqlite.zst") {
			snaps = append(snaps, n)
		}
	}
	if len(snaps) == 0 {
		return nil, nil
	}
	latest := snaps[len(snaps)-1]
	var seen []string
	if _, err := f.Catalog.State("snapshots_seen", &seen); err != nil {
		return nil, err
	}
	for _, s := range seen {
		if s == latest {
			return nil, nil
		}
	}
	raw, err := f.ReadAll(ctx, CatalogDir+"/"+latest)
	if err != nil {
		return nil, err
	}
	packed, err := keys.OpenMaybe(raw, f.Keys)
	if err != nil {
		return nil, err
	}
	dec, err := zstd.NewReader(bytes.NewReader(packed))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	dir, done, err := f.TempDir()
	if err != nil {
		return nil, err
	}
	defer done()
	db := filepath.Join(dir, "snapshot.sqlite")
	out, err := os.Create(db)
	if err != nil {
		return nil, err
	}
	_, err = io.Copy(out, dec)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, err
	}
	replaced, err := f.Catalog.ReplaceFromSnapshot(db)
	if err != nil {
		return nil, err
	}
	seen = append(seen, latest)
	sort.Strings(seen)
	if err := f.Catalog.SetState("snapshots_seen", seen); err != nil {
		return nil, err
	}
	if !replaced {
		return nil, nil
	}
	return &latest, nil
}

func (f *Freezer) WriteSegment(ctx context.Context, records []catalog.Record) (string, error) {
	suffix := make([]byte, 4)
	if _, err := rand.Read(suffix); err != nil {
		return "", err
	}
	name := fmt.Sprintf("%s-%s-%s.jsonl", Stamp(f.Now()), f.Host, hex.EncodeToString(suffix))
	body, err := catalog.EncodeSegment(records)
	if err != nil {
		return "", err
	}
	if f.Keys == nil {
		return "", keys.ErrNoIdentity
	}
	sealed, err := f.Keys.Seal(body)
	if err != nil {
		return "", err
	}
	if err := f.uploadBytes(ctx, Segments+"/"+name, sealed); err != nil {
		return "", err
	}
	return name, f.Catalog.ApplySegment(name, records)
}

func (f *Freezer) uploadBytes(ctx context.Context, rel string, body []byte) error {
	sum := sha256.Sum256(body)
	return f.UploadVerified(ctx, rel, bytes.NewReader(body), int64(len(body)), hex.EncodeToString(sum[:]))
}

func (f *Freezer) UploadVerified(ctx context.Context, rel string, r io.Reader, size int64, sha string) error {
	info, err := f.Remote.Stat(ctx, rel)
	if errors.Is(err, remote.ErrNotFound) {
		if _, err := f.Remote.Put(ctx, rel, r, size); err != nil {
			return err
		}
		info, err = f.Remote.Stat(ctx, rel)
	}
	if err != nil {
		return err
	}
	if info.Size != size || info.SHA256 != sha {
		return fmt.Errorf("%w: %s", ErrMismatch, rel)
	}
	return nil
}

func (f *Freezer) UploadFile(ctx context.Context, rel, local, sha string) error {
	in, err := os.Open(local)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	return f.UploadVerified(ctx, rel, in, st.Size(), sha)
}

func (f *Freezer) Download(ctx context.Context, rel, dst string, size int64, sha string) error {
	obj, err := f.Remote.Open(ctx, rel)
	if err != nil {
		return err
	}
	defer obj.Close()
	if obj.Size() != size {
		return fmt.Errorf("%w: %s", ErrMismatch, rel)
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	h := sha256.New()
	var src io.Reader = io.NewSectionReader(obj, 0, size)
	var streamCloser io.Closer
	if s, ok := obj.(remote.Streamer); ok {
		rc := s.Stream(ctx, 0, size)
		streamCloser = rc
		src = rc
	}
	n, err := io.CopyBuffer(io.MultiWriter(out, h), src, make([]byte, copyBufferSize))
	if streamCloser != nil {
		if cerr := streamCloser.Close(); err == nil {
			err = cerr
		}
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && (n != size || hex.EncodeToString(h.Sum(nil)) != sha) {
		err = fmt.Errorf("%w: %s", ErrMismatch, rel)
	}
	if err != nil {
		os.Remove(dst)
	}
	return err
}

type sourceFile struct {
	rel  string
	path string
}

func sourceFiles(src string) ([]sourceFile, error) {
	info, err := os.Stat(src)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return []sourceFile{{filepath.Base(src), src}}, nil
	}
	var out []sourceFile
	err = filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		out = append(out, sourceFile{filepath.ToSlash(rel), p})
		return nil
	})
	return out, err
}

func ContentDigest(members []catalog.Member) string {
	sorted := append([]catalog.Member(nil), members...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Path < sorted[j].Path })
	h := sha256.New()
	for _, m := range sorted {
		fmt.Fprintf(h, "%s\x00%d\x00%s\n", m.Path, m.Size, m.SHA256)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func sourceDigest(src string) (string, error) {
	files, err := sourceFiles(src)
	if err != nil {
		return "", err
	}
	members := make([]catalog.Member, len(files))
	for i, sf := range files {
		in, err := os.Open(sf.path)
		if err != nil {
			return "", err
		}
		h := sha256.New()
		n, err := io.Copy(h, in)
		in.Close()
		if err != nil {
			return "", err
		}
		members[i] = catalog.Member{Path: sf.rel, Size: uint64(n), SHA256: hex.EncodeToString(h.Sum(nil))}
	}
	return ContentDigest(members), nil
}

type FreezeOptions struct {
	Namespace   string
	Name        string
	Class       string
	Purpose     string
	Block       int
	Profile     archive.Profile // empty means auto, or fixed when Block is set
	TTL         time.Duration
	Compression zstd.EncoderLevel
}

func (opts FreezeOptions) chunkProfile() (archive.Profile, error) {
	switch {
	case opts.Block != 0 && opts.Profile != "" && opts.Profile != archive.ProfileFixed:
		return "", archive.ErrProfile
	case opts.Block != 0:
		return archive.ProfileFixed, nil
	case opts.Profile == "":
		return archive.ProfileAuto, nil
	}
	return archive.ParseProfile(string(opts.Profile))
}

func ParseTTL(s string) (time.Duration, error) {
	duration, err := ParseGCGrace(s)
	if err != nil || duration == 0 {
		return 0, ErrBadTTL
	}
	return duration, nil
}

func ParseGCGrace(s string) (time.Duration, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, ErrBadTTL
	}
	if daysStr, ok := strings.CutSuffix(s, "d"); ok {
		days, err := strconv.Atoi(daysStr)
		if err != nil || days < 0 || days > 36500 {
			return 0, ErrBadTTL
		}
		return time.Duration(days) * 24 * time.Hour, nil
	}
	d, err := time.ParseDuration(s)
	if err != nil || d < 0 {
		return 0, ErrBadTTL
	}
	return d, nil
}

var mediaExtensions = map[string]bool{
	".mp4": true, ".m4v": true, ".mov": true, ".mkv": true, ".webm": true, ".avi": true, ".ts": true, ".m2ts": true,
	".mpg": true, ".mpeg": true, ".ogv": true, ".mp3": true, ".m4a": true, ".aac": true, ".flac": true, ".ogg": true,
	".oga": true, ".opus": true, ".wav": true,
}

func ValidBlock(block int) error {
	if block < archive.MinBlock || block > archive.MaxBlock || block&(block-1) != 0 {
		return ErrBlockSize
	}
	return nil
}

func ParseBlock(s string) (int, error) {
	units := []struct {
		suffix string
		scale  int
	}{{"KiB", 1 << 10}, {"MiB", 1 << 20}, {"K", 1 << 10}, {"M", 1 << 20}, {"k", 1 << 10}, {"m", 1 << 20}, {"", 1}}
	for _, u := range units {
		digits, ok := strings.CutSuffix(s, u.suffix)
		if !ok {
			continue
		}
		n, err := strconv.Atoi(digits)
		if err != nil || n <= 0 || n > archive.MaxBlock/u.scale {
			return 0, ErrBlockSize
		}
		return n * u.scale, ValidBlock(n * u.scale)
	}
	return 0, ErrBlockSize
}

func AutoBlock(src string) (int, error) {
	files, err := sourceFiles(src)
	if err != nil {
		return 0, err
	}
	var media, total int64
	for _, sf := range files {
		st, err := os.Stat(sf.path)
		if err != nil {
			return 0, err
		}
		total += st.Size()
		if mediaExtensions[strings.ToLower(path.Ext(sf.rel))] {
			media += st.Size()
		}
	}
	if total > 0 && 2*media >= total {
		return archive.MediaBlock, nil
	}
	return archive.DefaultBlock, nil
}

type Summary struct {
	Status        string   `json:"status,omitempty"`
	ID            string   `json:"id"`
	Kind          string   `json:"kind"`
	Namespace     string   `json:"namespace"`
	Name          string   `json:"name"`
	Purpose       string   `json:"purpose"`
	Tags          []string `json:"tags"`
	Host          string   `json:"host"`
	SourcePath    *string  `json:"source_path"`
	RemotePath    string   `json:"remote_path,omitempty"`
	SHA256        string   `json:"sha256,omitempty"`
	ContentSHA256 string   `json:"content_sha256"`
	Packed        int64    `json:"packed"`
	Unpacked      int64    `json:"unpacked"`
	FileCount     int64    `json:"file_count"`
	CreatedAt     string   `json:"created_at"`
	ExpiresAt     string   `json:"expires_at,omitempty"`
	Segment       string   `json:"segment,omitempty"`
}

func (opts FreezeOptions) compatible(o catalog.Object, now time.Time) bool {
	class, expiry := o.Retention()
	if class != opts.Class {
		return false
	}
	if opts.TTL == 0 {
		return expiry == ""
	}
	deadline, err := time.Parse(time.RFC3339Nano, expiry)
	return err == nil && !deadline.Before(now.Add(opts.TTL))
}

func Summarize(status string, o catalog.Object) Summary {
	_, expiresAt := o.Retention()
	return Summary{
		Status: status, ID: o.ID, Kind: o.Kind, Namespace: o.Namespace, Name: o.Name, Purpose: o.Purpose, Tags: o.Tags,
		Host: o.Host, SourcePath: o.SourcePath, RemotePath: o.RemotePath, SHA256: o.SHA256, ContentSHA256: o.ContentSHA256,
		Packed: o.Packed, Unpacked: o.Unpacked, FileCount: o.FileCount, CreatedAt: o.CreatedAt, ExpiresAt: expiresAt,
	}
}

func ValidName(namespace, name string) error {
	if !Namespace.MatchString(namespace) || !Name.MatchString(name) {
		return ErrBadName
	}
	return nil
}

func SealedPath(sha string) string {
	return path.Join("_sealed", sha[:2], sha+".cold")
}

func (f *Freezer) Freeze(ctx context.Context, src string, opts FreezeOptions) (*Summary, error) {
	if err := ValidName(opts.Namespace, opts.Name); err != nil {
		return nil, err
	}
	if !Classes[opts.Class] {
		return nil, ErrBadName
	}
	if opts.TTL < 0 {
		return nil, ErrBadTTL
	}
	if opts.TTL > 0 && opts.Class == "irreplaceable" {
		return nil, ErrIrreplaceableTTL
	}
	if f.Keys == nil {
		return nil, keys.ErrNoIdentity
	}
	if opts.Block != 0 {
		if err := ValidBlock(opts.Block); err != nil {
			return nil, err
		}
	}
	profile, err := opts.chunkProfile()
	if err != nil {
		return nil, err
	}
	abs, err := filepath.Abs(src)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	if _, err := f.Sync(ctx); err != nil {
		return nil, err
	}
	digest, err := sourceDigest(abs)
	if err != nil {
		return nil, err
	}
	prior, err := f.Catalog.ByName(PayloadKind, opts.Namespace, opts.Name)
	if err != nil {
		return nil, err
	}
	requestedAt := f.Now()
	for _, p := range prior {
		if p.ContentSHA256 != digest || !opts.compatible(p, requestedAt) {
			return nil, ErrConflict
		}
	}
	if len(prior) > 0 {
		s := Summarize("exists", prior[0])
		return &s, nil
	}
	matches, err := f.Catalog.ContentMatches(PayloadKind, digest)
	if err != nil {
		return nil, err
	}
	for _, same := range matches {
		if opts.compatible(same, requestedAt) {
			s := Summarize("deduplicated", same)
			return &s, nil
		}
	}

	dir, done, err := f.TempDir()
	if err != nil {
		return nil, err
	}
	defer done()
	local := filepath.Join(dir, "payload.cold")
	block := opts.Block
	if block == 0 {
		if block, err = AutoBlock(abs); err != nil {
			return nil, err
		}
	}
	res, err := archive.Pack(abs, local, archive.Options{Keys: f.Keys, Block: block, Profile: profile, Level: opts.Compression})
	if err != nil {
		return nil, err
	}
	members := make([]catalog.Member, len(res.Members))
	layouts := make([]archive.Layout, len(res.Members))
	for i, m := range res.Members {
		members[i] = catalog.Member{Path: m.Path, Offset: m.Offset, Packed: m.Packed, Size: m.Size, SHA256: m.SHA256, Mode: m.Mode}
		layouts[i] = m.Layout(res.Block)
		if err := layouts[i].Check(); err != nil {
			return nil, err
		}
	}
	if ContentDigest(members) != digest {
		return nil, ErrChanged
	}
	wrapped, err := wrappedKey(local)
	if err != nil {
		return nil, err
	}
	rel := SealedPath(res.SHA256)
	if err := f.UploadFile(ctx, rel, local, res.SHA256); err != nil {
		return nil, err
	}
	now := f.Now()
	fridgeMeta := map[string]any{
		"class":       opts.Class,
		"wrapped_key": base64.StdEncoding.EncodeToString(wrapped),
		"blocks":      catalog.NewBlocksMeta(res.Block, layouts),
	}
	if opts.TTL > 0 {
		fridgeMeta["expires_at"] = now.UTC().Add(opts.TTL).Format(time.RFC3339Nano)
	}
	meta, err := json.Marshal(map[string]any{"fridge": fridgeMeta})
	if err != nil {
		return nil, err
	}
	contentType := "file"
	if info.IsDir() {
		contentType = "directory"
	}
	record := catalog.Record{
		Op: "object", ID: res.SHA256[:16], Kind: PayloadKind, Namespace: opts.Namespace, Name: opts.Name,
		RemotePath: rel, SHA256: res.SHA256, ContentSHA256: digest, Packed: int64(res.Packed), Unpacked: int64(res.Unpacked),
		FileCount: int64(len(members)), CreatedAt: ISOTime(now), Host: f.Host, Owner: "fridge@" + f.Host,
		Purpose: opts.Purpose, SourcePath: &abs, ContentType: contentType, Tags: []string{opts.Class}, Meta: meta, Members: members,
	}
	segment, err := f.WriteSegment(ctx, []catalog.Record{record})
	if err != nil {
		return nil, err
	}
	o, err := f.Catalog.Object(record.ID)
	if err != nil {
		return nil, err
	}
	s := Summarize("stored", *o)
	s.Segment = segment
	return &s, nil
}

func wrappedKey(local string) ([]byte, error) {
	in, err := os.Open(local)
	if err != nil {
		return nil, err
	}
	defer in.Close()
	return archive.ReadKeyHeader(in)
}

func (f *Freezer) Resolve(ref string) (*catalog.Object, error) {
	o, err := f.Catalog.Object(ref)
	if err != nil {
		return nil, err
	}
	if o == nil {
		return nil, ErrUnknownRef
	}
	return o, nil
}

func (f *Freezer) Dictionary(ctx context.Context, dictID *string) ([]byte, error) {
	if dictID == nil || *dictID == "" {
		return nil, nil
	}
	o, err := f.Catalog.Object(*dictID)
	if err != nil {
		return nil, err
	}
	if o == nil || o.Kind != DictKind {
		return nil, archive.ErrNeedsDict
	}
	raw, err := f.ReadAll(ctx, o.RemotePath)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != o.SHA256 {
		return nil, fmt.Errorf("%w: %s", ErrMismatch, o.RemotePath)
	}
	return keys.OpenMaybe(raw, f.Keys)
}

const memberFetches = 8

type ThawResult struct {
	ID             string `json:"id"`
	Dest           string `json:"dest"`
	Files          int    `json:"files,omitempty"`
	Member         string `json:"member,omitempty"`
	BytesRead      int64  `json:"bytes_read"`
	SHA256Verified bool   `json:"sha256_verified"`
}

func (f *Freezer) Thaw(ctx context.Context, ref, dest string) (*ThawResult, error) {
	o, err := f.Resolve(ref)
	if err != nil {
		return nil, err
	}
	dict, err := f.Dictionary(ctx, o.DictID)
	if err != nil {
		return nil, err
	}
	dir, done, err := f.TempDir()
	if err != nil {
		return nil, err
	}
	defer done()
	local := filepath.Join(dir, "payload.cold")
	if err := f.Download(ctx, o.RemotePath, local, o.Packed, o.SHA256); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return nil, err
	}
	members, err := archive.Unpack(local, dest, f.Keys, dict)
	if err != nil {
		return nil, objectErr(o, err)
	}
	f.NoteAccess(Access{Via: ViaThaw, Object: o.ID, Bytes: o.Packed})
	return &ThawResult{ID: o.ID, Dest: dest, Files: len(members), BytesRead: o.Packed, SHA256Verified: true}, nil
}

type countingReaderAt struct {
	r io.ReaderAt
	n int64
}

func (c *countingReaderAt) ReadAt(p []byte, off int64) (int, error) {
	n, err := c.r.ReadAt(p, off)
	c.n += int64(n)
	return n, err
}

func objectErr(o *catalog.Object, err error) error {
	return fmt.Errorf("%s (%s): %w", o.RemotePath, o.ID, err)
}

func (f *Freezer) ThawMember(ctx context.Context, ref, member, dest string) (*ThawResult, error) {
	o, err := f.Resolve(ref)
	if err != nil {
		return nil, err
	}
	target := dest
	if st, err := os.Stat(dest); err == nil && st.IsDir() {
		if target, err = archive.SafeTarget(dest, path.Base(member)); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return nil, err
	}
	var read int64
	err = archive.WriteFile(target, func(w io.Writer) error {
		var err error
		read, err = f.StreamMember(ctx, o, member, w)
		return err
	})
	if err != nil {
		return nil, err
	}
	f.NoteAccess(Access{Via: ViaMember, Object: o.ID, Member: member, Bytes: read})
	return &ThawResult{ID: o.ID, Dest: target, Member: member, BytesRead: read, SHA256Verified: true}, nil
}

func memberPattern(glob string) *regexp.Regexp {
	pattern := strings.NewReplacer(`\*`, `.*`, `\?`, `.`).Replace(regexp.QuoteMeta(glob))
	return regexp.MustCompile(`^(?:.*/)?` + pattern + `$`)
}

func (f *Freezer) ThawMatching(ctx context.Context, ref, glob, dest string) (*ThawResult, error) {
	o, err := f.Resolve(ref)
	if err != nil {
		return nil, err
	}
	members, err := f.Catalog.Members(o.ID)
	if err != nil {
		return nil, err
	}
	pattern := memberPattern(glob)
	members = slices.DeleteFunc(members, func(m catalog.Member) bool { return !pattern.MatchString(m.Path) })
	if len(members) == 0 {
		return nil, objectErr(o, fmt.Errorf("%w: %s", ErrNoMember, glob))
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	read := make([]int64, len(members))
	slots := make(chan struct{}, memberFetches)
	var wg sync.WaitGroup
	for i, m := range members {
		slots <- struct{}{}
		if ctx.Err() != nil {
			break
		}
		wg.Go(func() {
			defer func() { <-slots }()
			target, err := archive.SafeTarget(dest, m.Path)
			if err == nil {
				err = os.MkdirAll(filepath.Dir(target), 0o755)
			}
			if err == nil {
				err = archive.WriteFile(target, func(w io.Writer) error {
					var err error
					read[i], err = f.StreamMember(ctx, o, m.Path, w)
					return err
				})
			}
			if err != nil {
				cancel(err)
			}
		})
	}
	wg.Wait()
	if err := context.Cause(ctx); err != nil {
		return nil, err
	}
	var total int64
	for _, n := range read {
		total += n
	}
	f.NoteAccess(Access{Via: ViaMember, Object: o.ID, Member: glob, Bytes: total})
	return &ThawResult{ID: o.ID, Dest: dest, Files: len(members), Member: glob, BytesRead: total, SHA256Verified: true}, nil
}

func WrappedKey(o *catalog.Object) ([]byte, error) {
	var meta struct {
		Fridge struct {
			WrappedKey string `json:"wrapped_key"`
		} `json:"fridge"`
	}
	if len(o.Meta) == 0 || json.Unmarshal(o.Meta, &meta) != nil || meta.Fridge.WrappedKey == "" {
		return nil, nil
	}
	return base64.StdEncoding.DecodeString(meta.Fridge.WrappedKey)
}

type openedArchive struct {
	obj          remote.Object
	counted      *countingReaderAt
	archive      *archive.Archive
	direct       bool
	fromStoredID bool
}

func (f *Freezer) openArchive(ctx context.Context, o *catalog.Object) (*openedArchive, error) {
	obj, err := f.Remote.Open(ctx, o.RemotePath)
	if err != nil {
		return nil, objectErr(o, err)
	}
	if obj.Size() != o.Packed {
		obj.Close()
		return nil, objectErr(o, fmt.Errorf("%w: remote holds %d bytes, catalog says %d", ErrMismatch, obj.Size(), o.Packed))
	}
	counted := &countingReaderAt{r: obj}
	a, err := f.openVerified(o, counted, obj.Size())
	if err != nil {
		obj.Close()
		return nil, objectErr(o, err)
	}
	return &openedArchive{obj: obj, counted: counted, archive: a}, nil
}

func (f *Freezer) memberArchive(ctx context.Context, o *catalog.Object, want *catalog.Member, wrapped []byte, allowStoredID bool) (*openedArchive, error) {
	if known := f.archives.get(o.ID); known != nil && (!known.direct || want != nil) {
		return &openedArchive{
			obj:          known.obj,
			counted:      &countingReaderAt{r: known.obj},
			archive:      known.archive,
			direct:       known.direct,
			fromStoredID: known.fromStoredID,
		}, nil
	}
	canDirect := want != nil && wrapped != nil && strings.HasPrefix(want.Mode, "sealed-") &&
		o.Packed >= 0 && want.Offset <= uint64(o.Packed) && want.Packed <= uint64(o.Packed)-want.Offset
	if canDirect {
		dataKey, err := archive.UnwrapKey(wrapped, f.Keys)
		if err != nil {
			return nil, objectErr(o, err)
		}
		a, err := archive.NewSealed(dataKey)
		if err != nil {
			return nil, objectErr(o, err)
		}
		loc, hasLoc := f.Remote.(remote.Locator)
		if allowStoredID && hasLoc {
			var cached cachedRemoteID
			if ok, err := f.Catalog.State(remoteIDKey(o.ID), &cached); err == nil && ok &&
				cached.Scope == loc.Scope() && cached.RemotePath == o.RemotePath && cached.Size == o.Packed && cached.ID != "" {
				obj := loc.OpenID(context.Background(), cached.ID, o.Packed)
				if _, isStream := obj.(remote.Streamer); isStream {
					oa := &openedArchive{obj: obj, counted: &countingReaderAt{r: obj}, archive: a, direct: true, fromStoredID: true}
					f.archives.put(o.ID, oa)
					return oa, nil
				}
				obj.Close()
			}
		}
		obj, err := f.Remote.Open(ctx, o.RemotePath)
		if err != nil {
			return nil, objectErr(o, err)
		}
		if obj.Size() != o.Packed {
			obj.Close()
			return nil, objectErr(o, fmt.Errorf("%w: remote holds %d bytes, catalog says %d", ErrMismatch, obj.Size(), o.Packed))
		}
		if _, isStream := obj.(remote.Streamer); isStream {
			if hasLoc {
				if id := loc.ObjectID(obj); id != "" {
					_ = f.Catalog.SetState(remoteIDKey(o.ID), cachedRemoteID{
						Scope: loc.Scope(), RemotePath: o.RemotePath, ID: id, Size: o.Packed,
					})
				}
			}
			oa := &openedArchive{obj: obj, counted: &countingReaderAt{r: obj}, archive: a, direct: true}
			f.archives.put(o.ID, oa)
			return oa, nil
		}
		counted := &countingReaderAt{r: obj}
		full, err := f.openVerified(o, counted, obj.Size())
		if err != nil {
			obj.Close()
			return nil, objectErr(o, err)
		}
		return &openedArchive{obj: obj, counted: counted, archive: full}, nil
	}
	oa, err := f.openArchive(ctx, o)
	if err != nil {
		return nil, err
	}
	if _, ok := oa.obj.(remote.Streamer); ok {
		f.archives.put(o.ID, oa)
	}
	return oa, nil
}

func (oa *openedArchive) section(ctx context.Context, off, length int64) io.ReadCloser {
	if s, ok := oa.obj.(remote.Streamer); ok {
		return &countingReader{s.Stream(ctx, off, length), &oa.counted.n}
	}
	return io.NopCloser(io.NewSectionReader(oa.counted, off, length))
}

func (f *Freezer) openVerified(o *catalog.Object, r io.ReaderAt, size int64) (*archive.Archive, error) {
	cataloged, err := WrappedKey(o)
	if err != nil {
		return nil, fmt.Errorf("%w: catalog wrapped_key is not base64", catalog.ErrBadSegment)
	}
	if cataloged == nil {
		return archive.Open(r, size, f.Keys)
	}
	dataKey, err := archive.UnwrapKey(cataloged, f.Keys)
	if err != nil {
		return nil, err
	}
	a, err := archive.OpenWithKey(r, size, dataKey)
	if err != nil {
		return nil, err
	}
	if !a.Sealed {
		return nil, fmt.Errorf("%w: catalog holds a wrapped key but the archive is plain", ErrMismatch)
	}
	if !bytes.Equal(cataloged, a.Wrapped) {
		return nil, fmt.Errorf("%w: header differs from the catalog's wrapped key", archive.ErrKeyHeader)
	}
	return a, nil
}

func (f *Freezer) catalogMember(o *catalog.Object, member string) (*catalog.Member, error) {
	members, err := f.Catalog.Members(o.ID)
	if err != nil {
		return nil, err
	}
	for i := range members {
		if members[i].Path == member {
			return &members[i], nil
		}
	}
	if len(members) == 0 {
		return nil, nil
	}
	return nil, objectErr(o, fmt.Errorf("%w: %s", ErrNoMember, member))
}

func findMember(a *archive.Archive, member string) *archive.Member {
	for i := range a.Members {
		if a.Members[i].Path == member {
			return &a.Members[i]
		}
	}
	return nil
}

func sameMember(c catalog.Member, m archive.Member) bool {
	return c.Path == m.Path && c.Offset == m.Offset && c.Packed == m.Packed && c.Size == m.Size && c.SHA256 == m.SHA256 && c.Mode == m.Mode
}

func (f *Freezer) StreamMember(ctx context.Context, o *catalog.Object, member string, w io.Writer) (int64, error) {
	want, err := f.catalogMember(o, member)
	if err != nil {
		return 0, err
	}
	dict, err := f.Dictionary(ctx, o.DictID)
	if err != nil {
		return 0, err
	}
	wrapped, err := WrappedKey(o)
	if err != nil {
		return 0, objectErr(o, fmt.Errorf("%w: catalog wrapped_key is not base64", catalog.ErrBadSegment))
	}
	read, wrote, fromStored, err := f.streamOnce(ctx, o, member, want, wrapped, dict, true, w)
	if err != nil && fromStored && !wrote && ctx.Err() == nil {
		_ = f.Catalog.DeleteState(remoteIDKey(o.ID))
		read2, _, _, err2 := f.streamOnce(ctx, o, member, want, wrapped, dict, false, w)
		return read + read2, err2
	}
	return read, err
}

func (f *Freezer) streamOnce(ctx context.Context, o *catalog.Object, member string, want *catalog.Member, wrapped, dict []byte, allowStoredID bool, w io.Writer) (int64, bool, bool, error) {
	oa, err := f.memberArchive(ctx, o, want, wrapped, allowStoredID)
	if err != nil {
		return 0, false, false, err
	}
	defer oa.obj.Close()
	tw := &trackWriter{w: w}
	read, err := f.streamFrom(ctx, oa, o, member, want, dict, tw)
	if err != nil {
		f.archives.drop(o.ID)
	}
	return read, tw.wrote, oa.fromStoredID, err
}

func (f *Freezer) streamFrom(ctx context.Context, oa *openedArchive, o *catalog.Object, member string, want *catalog.Member, dict []byte, w io.Writer) (int64, error) {
	var m archive.Member
	if oa.direct && want != nil {
		m = archive.Member{
			Path:   want.Path,
			Offset: want.Offset,
			Packed: want.Packed,
			Size:   want.Size,
			SHA256: want.SHA256,
			Mode:   want.Mode,
		}
	} else {
		found := findMember(oa.archive, member)
		if found == nil {
			return oa.counted.n, objectErr(o, fmt.Errorf("%w: %s", ErrNoMember, member))
		}
		if want != nil && !sameMember(*want, *found) {
			return oa.counted.n, objectErr(o, fmt.Errorf("%w: archive index entry for %s differs from the catalog", ErrMismatch, member))
		}
		m = *found
	}
	layout, hasLayout, err := f.Catalog.Layout(o.ID, member)
	if err != nil {
		return oa.counted.n, err
	}
	sealedHash := sha256.New()
	section := oa.section(ctx, int64(m.Offset), int64(m.Packed))
	defer section.Close()
	src := bufio.NewReaderSize(io.TeeReader(section, sealedHash), copyBufferSize)
	if err := oa.archive.DecodeFrom(src, m, w, dict); err != nil {
		return oa.counted.n, objectErr(o, err)
	}
	if hasLayout && hex.EncodeToString(sealedHash.Sum(nil)) != layout.SealedSHA256 {
		return oa.counted.n, objectErr(o, fmt.Errorf("%w: sealed bytes of %s differ from the catalog's sealed sha256", ErrMismatch, member))
	}
	return oa.counted.n, nil
}

func (f *Freezer) MemberLayout(ctx context.Context, o *catalog.Object, member string) (archive.Layout, error) {
	if l, ok, err := f.Catalog.Layout(o.ID, member); err != nil {
		return archive.Layout{}, err
	} else if ok {
		return l, nil
	}
	want, err := f.catalogMember(o, member)
	if err != nil {
		return archive.Layout{}, err
	}
	oa, err := f.openArchive(ctx, o)
	if err != nil {
		return archive.Layout{}, err
	}
	defer oa.obj.Close()
	m := findMember(oa.archive, member)
	if m == nil {
		return archive.Layout{}, objectErr(o, fmt.Errorf("%w: %s", ErrNoMember, member))
	}
	if want != nil && !sameMember(*want, *m) {
		return archive.Layout{}, objectErr(o, fmt.Errorf("%w: archive index entry for %s differs from the catalog", ErrMismatch, member))
	}
	l, err := oa.archive.Layout(*m)
	if err != nil {
		return archive.Layout{}, objectErr(o, err)
	}
	return l, nil
}

func (f *Freezer) DataKey(ctx context.Context, o *catalog.Object) ([]byte, error) {
	wrapped, err := WrappedKey(o)
	if err != nil {
		return nil, objectErr(o, fmt.Errorf("%w: catalog wrapped_key is not base64", catalog.ErrBadSegment))
	}
	if wrapped == nil {
		obj, err := f.Remote.Open(ctx, o.RemotePath)
		if err != nil {
			return nil, objectErr(o, err)
		}
		defer obj.Close()
		if wrapped, err = archive.ReadKeyHeader(obj); err != nil {
			return nil, objectErr(o, err)
		}
	}
	key, err := archive.UnwrapKey(wrapped, f.Keys)
	if err != nil {
		return nil, objectErr(o, err)
	}
	return key, nil
}

func (f *Freezer) BySHA256(sha string) (*catalog.Object, error) {
	o, err := f.Catalog.BySHA256(sha)
	if err != nil {
		return nil, err
	}
	if o == nil {
		return nil, ErrUnknownRef
	}
	return o, nil
}
