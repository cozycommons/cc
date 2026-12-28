package archive

import (
	"bufio"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"strings"

	"golang.org/x/crypto/chacha20poly1305"
)

type Layout struct {
	Path         string
	Offset       uint64
	Packed       uint64
	Size         uint64
	Mode         string
	Block        int
	Runs         []Run // nil means every block but the last holds Block bytes
	Lens         []uint32
	SealedSHA256 string
}

func (m Member) Layout(block int) Layout {
	return Layout{
		Path: m.Path, Offset: m.Offset, Packed: m.Packed, Size: m.Size, Mode: m.Mode,
		Block: block, Runs: m.Runs, Lens: m.BlockLens, SealedSHA256: m.SealedSHA256,
	}
}

func BlockCount(size uint64, block int) int {
	if block <= 0 {
		return 0
	}
	if size == 0 {
		return 1
	}
	return int((size + uint64(block) - 1) / uint64(block))
}

func (l Layout) Check() error {
	fail := func(format string, args ...any) error {
		return fmt.Errorf("%w: %s: %s", ErrLayout, l.Path, fmt.Sprintf(format, args...))
	}
	if !strings.HasPrefix(l.Mode, sealedPrefix) {
		return fail("mode %q is not sealed", l.Mode)
	}
	if l.Block <= 0 || l.Block > MaxBlock {
		return fail("block size %d", l.Block)
	}
	if l.Runs != nil {
		want, err := checkRuns(l.Runs, l.Size)
		if err != nil {
			return fmt.Errorf("%w: %s", err, l.Path)
		}
		if uint64(len(l.Lens)) != want {
			return fail("%d block lengths, want %d", len(l.Lens), want)
		}
	} else if want := BlockCount(l.Size, l.Block); len(l.Lens) != want {
		return fail("%d block lengths for %d bytes in %d-byte blocks, want %d", len(l.Lens), l.Size, l.Block, want)
	}
	var total uint64
	for n, length := range l.Lens {
		if length < chacha20poly1305.Overhead || length > maxSealedLen {
			return fail("block %d length %d", n, length)
		}
		total += 4 + uint64(length)
	}
	if total != l.Packed {
		return fail("block lengths cover %d bytes, member packs %d", total, l.Packed)
	}
	if len(l.SealedSHA256) != 64 {
		return fail("sealed sha256 %q", l.SealedSHA256)
	}
	if _, err := hex.DecodeString(l.SealedSHA256); err != nil {
		return fail("sealed sha256 %q", l.SealedSHA256)
	}
	return nil
}

func (l Layout) Offsets() []uint64 {
	out := make([]uint64, len(l.Lens)+1)
	out[0] = l.Offset
	for n, length := range l.Lens {
		out[n+1] = out[n] + 4 + uint64(length)
	}
	return out
}

func (l Layout) BlockRange(n int) (int64, int64) {
	start := l.Offset
	for _, length := range l.Lens[:n] {
		start += 4 + uint64(length)
	}
	return int64(start), 4 + int64(l.Lens[n])
}

func (l Layout) PlainRange(n int) (uint64, uint64) {
	if l.Runs != nil {
		var start uint64
		left := uint64(n)
		for _, r := range l.Runs {
			size, count := uint64(r[0]), uint64(r[1])
			if left < count {
				return start + left*size, size
			}
			start += size * count
			left -= count
		}
		return start, 0
	}
	start := uint64(n) * uint64(l.Block)
	if start >= l.Size {
		return start, 0
	}
	return start, min(uint64(l.Block), l.Size-start)
}

func (l Layout) BlockFor(plainOffset uint64) int {
	if l.Runs != nil {
		n := 0
		for _, r := range l.Runs {
			size, count := uint64(r[0]), uint64(r[1])
			if plainOffset < size*count {
				return n + int(plainOffset/size)
			}
			plainOffset -= size * count
			n += int(count)
		}
		return n - 1
	}
	n := int(plainOffset / uint64(l.Block))
	return min(n, len(l.Lens)-1)
}

func OpenBlock(dataKey []byte, l Layout, n int, framed []byte) ([]byte, error) {
	if err := l.Check(); err != nil {
		return nil, err
	}
	if n < 0 || n >= len(l.Lens) {
		return nil, fmt.Errorf("%w: %s has %d blocks, asked for block %d", ErrLayout, l.Path, len(l.Lens), n)
	}
	if strings.TrimPrefix(l.Mode, sealedPrefix) == "dict" {
		return nil, ErrNeedsDict
	}
	aead, err := chacha20poly1305.New(dataKey)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNeedsKey, err)
	}
	if len(framed) < 4 || binary.LittleEndian.Uint32(framed) != l.Lens[n] || len(framed) != 4+int(l.Lens[n]) {
		return nil, fmt.Errorf("%w: block %d of %s does not match its recorded length %d", ErrBadLength, n, l.Path, l.Lens[n])
	}
	sealed := append([]byte(nil), framed[4:]...)
	final := n == len(l.Lens)-1
	dec, err := getBlockDecoder(nil)
	if err != nil {
		return nil, err
	}
	defer putBlockDecoder(nil, dec)
	m := Member{Path: l.Path, Offset: l.Offset}
	plain, err := openBlock(aead, dec, m, uint32(n), final, sealed, 0)
	if err != nil {
		return nil, err
	}
	if _, want := l.PlainRange(n); uint64(len(plain)) != want {
		return nil, fmt.Errorf("%w: block %d of %s holds %d bytes, want %d", ErrChecksum, n, l.Path, len(plain), want)
	}
	return plain, nil
}

func ReadBlock(r io.ReaderAt, dataKey []byte, l Layout, n int) ([]byte, error) {
	if err := l.Check(); err != nil {
		return nil, err
	}
	if n < 0 || n >= len(l.Lens) {
		return nil, fmt.Errorf("%w: %s has %d blocks, asked for block %d", ErrLayout, l.Path, len(l.Lens), n)
	}
	start, length := l.BlockRange(n)
	framed := make([]byte, length)
	if err := readFull(r, framed, start); err != nil {
		return nil, fmt.Errorf("%w: block %d of %s: %v", ErrTruncated, n, l.Path, err)
	}
	return OpenBlock(dataKey, l, n, framed)
}

// ReadRange returns length plaintext bytes from off, stopping at the member's end.
// It fetches only the blocks that cover them, in one read.
func ReadRange(r io.ReaderAt, dataKey []byte, l Layout, off, length uint64) ([]byte, error) {
	if err := l.Check(); err != nil {
		return nil, err
	}
	if off >= l.Size || length == 0 {
		return nil, nil
	}
	length = min(length, l.Size-off)
	first, last := l.BlockFor(off), l.BlockFor(off+length-1)
	offsets := l.Offsets()
	sealed := make([]byte, offsets[last+1]-offsets[first])
	if err := readFull(r, sealed, int64(offsets[first])); err != nil {
		return nil, fmt.Errorf("%w: blocks %d to %d of %s: %v", ErrTruncated, first, last, l.Path, err)
	}
	out := make([]byte, 0, length)
	for n := first; n <= last; n++ {
		plain, err := OpenBlock(dataKey, l, n, sealed[offsets[n]-offsets[first]:offsets[n+1]-offsets[first]])
		if err != nil {
			return nil, err
		}
		start, size := l.PlainRange(n)
		from := max(off, start) - start
		to := min(off+length, start+size) - start
		out = append(out, plain[from:to]...)
	}
	return out, nil
}

func DeriveLayout(r io.ReaderAt, block int, m Member, dataKey []byte) (Layout, error) {
	l := m.Layout(block)
	l.Lens = nil
	l.SealedSHA256 = ""
	if !strings.HasPrefix(m.Mode, sealedPrefix) {
		return l, fmt.Errorf("%w: %s: mode %q is not sealed", ErrLayout, m.Path, m.Mode)
	}
	var aead cipherAEAD
	if dataKey != nil {
		var err error
		if aead, err = chacha20poly1305.New(dataKey); err != nil {
			return l, fmt.Errorf("%w: %v", ErrNeedsKey, err)
		}
	}
	h := sha256.New()
	src := bufio.NewReaderSize(io.NewSectionReader(r, int64(m.Offset), int64(m.Packed)), 8<<20)
	limited := &io.LimitedReader{R: io.TeeReader(src, h), N: int64(m.Packed)}
	var scratch []byte
	for n := uint32(0); limited.N > 0 || n == 0; n++ {
		sealed, final, err := readSealedBlock(limited, m, n)
		if err != nil {
			return l, err
		}
		if aead != nil {
			var nb [chacha20poly1305.NonceSize]byte
			putNonce(nb[:], m.Offset, n)
			if scratch, err = aead.Open(scratch[:0], nb[:], sealed, aad(final)); err != nil {
				putBuf(sealed)
				return l, fmt.Errorf("%w: block %d of %s", ErrAuth, n, m.Path)
			}
		}
		l.Lens = append(l.Lens, uint32(len(sealed)))
		putBuf(sealed)
	}
	l.SealedSHA256 = hex.EncodeToString(h.Sum(nil))
	return l, l.Check()
}

func CheckSealed(r io.ReaderAt, l Layout) error {
	if err := l.Check(); err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(h, io.NewSectionReader(r, int64(l.Offset), int64(l.Packed)))
	if err != nil {
		return fmt.Errorf("%w: %s: %v", ErrTruncated, l.Path, err)
	}
	if uint64(n) != l.Packed {
		return fmt.Errorf("%w: %s: read %d of %d sealed bytes", ErrTruncated, l.Path, n, l.Packed)
	}
	if hex.EncodeToString(h.Sum(nil)) != l.SealedSHA256 {
		return fmt.Errorf("%w: sealed bytes of %s", ErrChecksum, l.Path)
	}
	return nil
}

func (a *Archive) Layout(m Member) (Layout, error) {
	return DeriveLayout(a.r, a.Block, m, a.dataKey)
}

func EncodeLens(lens []uint32) string {
	return base64.StdEncoding.EncodeToString(LensBytes(lens))
}

func DecodeLens(s string) ([]uint32, error) {
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, fmt.Errorf("%w: block lengths are not base64", ErrLayout)
	}
	return LensFromBytes(raw)
}

func LensFromBytes(raw []byte) ([]uint32, error) {
	if len(raw)%4 != 0 {
		return nil, fmt.Errorf("%w: block lengths are not u32le", ErrLayout)
	}
	out := make([]uint32, len(raw)/4)
	for i := range out {
		out[i] = binary.LittleEndian.Uint32(raw[4*i:])
	}
	return out, nil
}

func LensBytes(lens []uint32) []byte {
	raw := make([]byte, 4*len(lens))
	for i, n := range lens {
		binary.LittleEndian.PutUint32(raw[4*i:], n)
	}
	return raw
}
