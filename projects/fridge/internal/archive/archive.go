package archive

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/klauspost/compress/zstd"
	"golang.org/x/crypto/chacha20poly1305"

	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

const (
	MagicPlain   = "COLDAR01"
	MagicSealed  = "COLDAR02"
	keyMagic     = "COLDKEY1"
	sealedPrefix = "sealed-"
	footerSize   = 24
	keyHeaderLen = 12
	DefaultBlock = 8 << 20
)

var (
	ErrNotArchive = errors.New("not a coldstore archive")
	ErrAuth       = errors.New("sealed block failed authentication")
	ErrTruncated  = errors.New("sealed member is truncated")
	ErrChecksum   = errors.New("member failed its sha256 check")
	ErrNeedsKey   = errors.New("sealed archive needs an identity")
	ErrNeedsDict  = errors.New("member needs its zstd dictionary")
	ErrPathEscape = errors.New("member path escapes the destination")
	ErrExists     = errors.New("refusing to overwrite an existing file")
)

type Member struct {
	Path   string `json:"path"`
	Offset uint64 `json:"offset"`
	Packed uint64 `json:"packed"`
	Size   uint64 `json:"size"`
	SHA256 string `json:"sha256"`
	Mode   string `json:"mode"`
}

type index struct {
	Block   int      `json:"block"`
	DictID  *string  `json:"dict_id"`
	Format  int      `json:"format"`
	Members []Member `json:"members"`
}

type Options struct {
	Level zstd.EncoderLevel
	Block int
	Keys  *keys.Keyring
}

type Result struct {
	SHA256   string   `json:"sha256"`
	Packed   uint64   `json:"packed"`
	Unpacked uint64   `json:"unpacked"`
	Sealed   bool     `json:"sealed"`
	Members  []Member `json:"members"`
}

type countingWriter struct {
	w     io.Writer
	hash  hash.Hash
	count uint64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.hash.Write(p[:n])
	c.count += uint64(n)
	return n, err
}

type file struct {
	rel  string
	path string
}

func sourceFiles(src string) ([]file, error) {
	info, err := os.Stat(src)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return []file{{filepath.Base(src), src}}, nil
	}
	var out []file
	err = filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		out = append(out, file{filepath.ToSlash(rel), path})
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].rel < out[j].rel })
	return out, err
}

func nonce(offset uint64, block uint32) []byte {
	n := make([]byte, chacha20poly1305.NonceSize)
	binary.LittleEndian.PutUint64(n, offset)
	binary.LittleEndian.PutUint32(n[8:], block)
	return n
}

func aad(final bool) []byte {
	if final {
		return []byte(MagicSealed + "\x01")
	}
	return []byte(MagicSealed + "\x00")
}

func Pack(src, dst string, opts Options) (*Result, error) {
	if opts.Block <= 0 {
		opts.Block = DefaultBlock
	}
	if opts.Level == 0 {
		opts.Level = zstd.SpeedBestCompression
	}
	files, err := sourceFiles(src)
	if err != nil {
		return nil, err
	}
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(opts.Level), zstd.WithEncoderCRC(true))
	if err != nil {
		return nil, err
	}
	defer enc.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	defer out.Close()
	w := &countingWriter{w: out, hash: sha256.New()}

	var aead cipherAEAD
	if opts.Keys != nil {
		dataKey := make([]byte, chacha20poly1305.KeySize)
		if _, err := rand.Read(dataKey); err != nil {
			return nil, err
		}
		if aead, err = chacha20poly1305.New(dataKey); err != nil {
			return nil, err
		}
		wrapped, err := opts.Keys.Seal(dataKey)
		if err != nil {
			return nil, err
		}
		header := make([]byte, keyHeaderLen, keyHeaderLen+len(wrapped))
		copy(header, keyMagic)
		binary.LittleEndian.PutUint32(header[8:], uint32(len(wrapped)))
		if _, err := w.Write(append(header, wrapped...)); err != nil {
			return nil, err
		}
	}

	members := make([]Member, 0, len(files))
	for _, f := range files {
		m, err := packMember(w, enc, f, aead, opts)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", f.rel, err)
		}
		members = append(members, m)
	}

	format := 1
	if aead != nil {
		format = 2
	}
	raw, err := json.Marshal(index{Block: opts.Block, Format: format, Members: members})
	if err != nil {
		return nil, err
	}
	frame := enc.EncodeAll(raw, nil)
	indexOffset := w.count
	magic := MagicPlain
	if aead != nil {
		frame = aead.Seal(nil, nonce(indexOffset, 0), frame, aad(true))
		magic = MagicSealed
	}
	if _, err := w.Write(frame); err != nil {
		return nil, err
	}
	footer := make([]byte, footerSize)
	copy(footer, magic)
	binary.LittleEndian.PutUint64(footer[8:], indexOffset)
	binary.LittleEndian.PutUint64(footer[16:], uint64(len(frame)))
	if _, err := w.Write(footer); err != nil {
		return nil, err
	}
	if err := out.Close(); err != nil {
		return nil, err
	}
	var unpacked uint64
	for _, m := range members {
		unpacked += m.Size
	}
	return &Result{hex.EncodeToString(w.hash.Sum(nil)), w.count, unpacked, aead != nil, members}, nil
}

type cipherAEAD interface {
	Seal(dst, nonce, plaintext, additionalData []byte) []byte
	Open(dst, nonce, ciphertext, additionalData []byte) ([]byte, error)
}

func packMember(w *countingWriter, enc *zstd.Encoder, f file, aead cipherAEAD, opts Options) (Member, error) {
	in, err := os.Open(f.path)
	if err != nil {
		return Member{}, err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return Member{}, err
	}
	size := uint64(info.Size())
	start := w.count
	plainHash := sha256.New()
	src := io.TeeReader(in, plainHash)
	var read uint64
	mode := "zstd"

	if aead == nil {
		sw, err := zstd.NewWriter(w, zstd.WithEncoderLevel(opts.Level), zstd.WithEncoderCRC(true))
		if err != nil {
			return Member{}, err
		}
		sw.ResetContentSize(w, int64(size))
		n, err := io.Copy(sw, io.LimitReader(src, int64(size)))
		if err != nil {
			return Member{}, err
		}
		if err := sw.Close(); err != nil {
			return Member{}, err
		}
		read = uint64(n)
	} else {
		mode = sealedPrefix + mode
		blocks := (size + uint64(opts.Block) - 1) / uint64(opts.Block)
		if blocks == 0 {
			blocks = 1
		}
		buf := make([]byte, opts.Block)
		for b := uint64(0); b < blocks; b++ {
			want := uint64(opts.Block)
			if size-read < want {
				want = size - read
			}
			n, err := io.ReadFull(src, buf[:want])
			if err != nil && !(errors.Is(err, io.EOF) && want == 0) {
				return Member{}, fmt.Errorf("changed while packing: %w", err)
			}
			read += uint64(n)
			sealed := aead.Seal(nil, nonce(start, uint32(b)), enc.EncodeAll(buf[:n], nil), aad(b == blocks-1))
			var length [4]byte
			binary.LittleEndian.PutUint32(length[:], uint32(len(sealed)))
			if _, err := w.Write(length[:]); err != nil {
				return Member{}, err
			}
			if _, err := w.Write(sealed); err != nil {
				return Member{}, err
			}
		}
	}
	if read != size {
		return Member{}, errors.New("changed while packing")
	}
	return Member{f.rel, start, w.count - start, size, hex.EncodeToString(plainHash.Sum(nil)), mode}, nil
}

type Archive struct {
	r       io.ReaderAt
	DictID  *string
	Members []Member
	Sealed  bool
	aead    cipherAEAD
}

func ReadKeyHeader(r io.ReaderAt) ([]byte, error) {
	head := make([]byte, keyHeaderLen)
	if _, err := r.ReadAt(head, 0); err != nil {
		return nil, err
	}
	if string(head[:8]) != keyMagic {
		return nil, ErrNotArchive
	}
	wrapped := make([]byte, binary.LittleEndian.Uint32(head[8:]))
	if _, err := r.ReadAt(wrapped, keyHeaderLen); err != nil {
		return nil, err
	}
	return wrapped, nil
}

func unwrap(wrapped []byte, k *keys.Keyring) (cipherAEAD, error) {
	if k == nil {
		return nil, ErrNeedsKey
	}
	dataKey, err := k.Open(wrapped)
	if err != nil {
		return nil, err
	}
	if len(dataKey) != chacha20poly1305.KeySize {
		return nil, ErrNotArchive
	}
	return chacha20poly1305.New(dataKey)
}

func Open(r io.ReaderAt, size int64, k *keys.Keyring) (*Archive, error) {
	if size < footerSize {
		return nil, ErrNotArchive
	}
	footer := make([]byte, footerSize)
	if _, err := r.ReadAt(footer, size-footerSize); err != nil {
		return nil, err
	}
	magic := string(footer[:8])
	offset := binary.LittleEndian.Uint64(footer[8:])
	length := binary.LittleEndian.Uint64(footer[16:])
	if magic != MagicPlain && magic != MagicSealed || offset+length > uint64(size) {
		return nil, ErrNotArchive
	}
	a := &Archive{r: r, Sealed: magic == MagicSealed}
	if a.Sealed {
		wrapped, err := ReadKeyHeader(r)
		if err != nil {
			return nil, err
		}
		if a.aead, err = unwrap(wrapped, k); err != nil {
			return nil, err
		}
	}
	frame := make([]byte, length)
	if _, err := r.ReadAt(frame, int64(offset)); err != nil {
		return nil, err
	}
	if a.Sealed {
		var err error
		if frame, err = a.aead.Open(nil, nonce(offset, 0), frame, aad(true)); err != nil {
			return nil, ErrAuth
		}
	}
	dec, err := zstd.NewReader(nil)
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	raw, err := dec.DecodeAll(frame, nil)
	if err != nil {
		return nil, err
	}
	var idx index
	if err := json.Unmarshal(raw, &idx); err != nil {
		return nil, err
	}
	a.DictID, a.Members = idx.DictID, idx.Members
	return a, nil
}

func (a *Archive) Decode(m Member, dst io.Writer, dict []byte) error {
	return DecodeMember(io.NewSectionReader(a.r, int64(m.Offset), int64(m.Packed)), dst, m, a.aead, dict)
}

func DecodeMember(src io.Reader, dst io.Writer, m Member, aead cipherAEAD, dict []byte) error {
	mode := strings.TrimPrefix(m.Mode, sealedPrefix)
	decOpts := []zstd.DOption{zstd.WithDecoderConcurrency(1)}
	if mode == "dict" {
		if dict == nil {
			return ErrNeedsDict
		}
		decOpts = append(decOpts, zstd.WithDecoderDicts(dict))
	}
	plainHash := sha256.New()
	out := &countingWriter{w: io.MultiWriter(dst, plainHash), hash: sha256.New()}
	limited := &io.LimitedReader{R: src, N: int64(m.Packed)}

	if !strings.HasPrefix(m.Mode, sealedPrefix) {
		dec, err := zstd.NewReader(limited, decOpts...)
		if err != nil {
			return err
		}
		defer dec.Close()
		if _, err := io.Copy(out, dec); err != nil {
			return err
		}
	} else {
		if aead == nil {
			return ErrNeedsKey
		}
		dec, err := zstd.NewReader(nil, decOpts...)
		if err != nil {
			return err
		}
		defer dec.Close()
		var length [4]byte
		for block := uint32(0); limited.N > 0; block++ {
			if _, err := io.ReadFull(limited, length[:]); err != nil {
				return ErrTruncated
			}
			sealed := make([]byte, binary.LittleEndian.Uint32(length[:]))
			if _, err := io.ReadFull(limited, sealed); err != nil {
				return ErrTruncated
			}
			frame, err := aead.Open(nil, nonce(m.Offset, block), sealed, aad(limited.N == 0))
			if err != nil {
				return fmt.Errorf("%w: block %d of %s", ErrAuth, block, m.Path)
			}
			plain, err := dec.DecodeAll(frame, nil)
			if err != nil {
				return err
			}
			if _, err := out.Write(plain); err != nil {
				return err
			}
		}
	}
	if out.count != m.Size || hex.EncodeToString(plainHash.Sum(nil)) != m.SHA256 {
		return fmt.Errorf("%w: %s", ErrChecksum, m.Path)
	}
	return nil
}

func SafeTarget(dest, rel string) (string, error) {
	root, err := filepath.Abs(dest)
	if err != nil {
		return "", err
	}
	target := filepath.Join(root, filepath.FromSlash(rel))
	if back, err := filepath.Rel(root, target); err != nil || back == ".." || strings.HasPrefix(back, ".."+string(filepath.Separator)) || filepath.IsAbs(back) {
		return "", fmt.Errorf("%w: %s", ErrPathEscape, rel)
	}
	return target, nil
}

func Unpack(path, dest string, k *keys.Keyring, dict []byte) ([]Member, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	a, err := Open(f, info.Size(), k)
	if err != nil {
		return nil, err
	}
	targets := make([]string, len(a.Members))
	for i, m := range a.Members {
		if targets[i], err = SafeTarget(dest, m.Path); err != nil {
			return nil, err
		}
		if _, err := os.Stat(targets[i]); err == nil {
			return nil, fmt.Errorf("%w: %s", ErrExists, targets[i])
		}
	}
	for i, m := range a.Members {
		if err := os.MkdirAll(filepath.Dir(targets[i]), 0o755); err != nil {
			return nil, err
		}
		if err := writeMember(a, m, targets[i], dict); err != nil {
			return nil, err
		}
	}
	return a.Members, nil
}

func writeMember(a *Archive, m Member, target string, dict []byte) error {
	part := target + ".part"
	out, err := os.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	err = a.Decode(m, out, dict)
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(part)
		return err
	}
	return os.Rename(part, target)
}

func SHA256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
