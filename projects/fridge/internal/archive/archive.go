package archive

import (
	"bufio"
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
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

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
	MinBlock     = 64 << 10
	MaxBlock     = DefaultBlock
	MediaBlock   = 2 << 20
	maxSealedLen = MaxBlock + (1 << 20)
	maxKeyHeader = 64 << 10
	maxIndexLen  = 256 << 20

	poolSmallCap = 512 << 10
	poolMedCap   = 2 << 20
	poolLargeCap = DefaultBlock + (64 << 10)
	poolMinSize  = 64 << 10
	plainJobSize = 32 << 20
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
	ErrKeyHeader  = errors.New("archive key header is damaged")
	ErrIndex      = errors.New("archive index failed authentication")
	ErrBadLength  = errors.New("sealed block length is out of range")
	ErrLayout     = errors.New("member block layout is inconsistent")
)

var (
	smallBufPool   sync.Pool
	medBufPool     sync.Pool
	largeBufPool   sync.Pool
	sealedEncPools sync.Map
	plainEncPools  sync.Map
	blockDecPool   sync.Pool
)

type plainEncKey struct {
	level   zstd.EncoderLevel
	workers int
}

func getSealedEncoder(level zstd.EncoderLevel) (*zstd.Encoder, error) {
	v, _ := sealedEncPools.LoadOrStore(level, &sync.Pool{})
	pool := v.(*sync.Pool)
	if enc, ok := pool.Get().(*zstd.Encoder); ok {
		return enc, nil
	}
	return zstd.NewWriter(nil, zstd.WithEncoderLevel(level), zstd.WithEncoderCRC(true), zstd.WithEncoderConcurrency(1))
}

func putSealedEncoder(level zstd.EncoderLevel, enc *zstd.Encoder) {
	if enc == nil {
		return
	}
	v, _ := sealedEncPools.LoadOrStore(level, &sync.Pool{})
	v.(*sync.Pool).Put(enc)
}

func getPlainEncoder(level zstd.EncoderLevel, workers int) (*zstd.Encoder, error) {
	key := plainEncKey{level: level, workers: workers}
	v, _ := plainEncPools.LoadOrStore(key, &sync.Pool{})
	pool := v.(*sync.Pool)
	if enc, ok := pool.Get().(*zstd.Encoder); ok {
		return enc, nil
	}
	encOpts := []zstd.EOption{
		zstd.WithEncoderLevel(level),
		zstd.WithEncoderCRC(true),
		zstd.WithEncoderConcurrency(workers),
	}
	if workers > 1 {
		encOpts = append(encOpts, zstd.WithConcurrentBlocks(true))
	}
	return zstd.NewWriter(nil, encOpts...)
}

func putPlainEncoder(level zstd.EncoderLevel, workers int, enc *zstd.Encoder) {
	if enc == nil {
		return
	}
	_ = enc.Close()
	enc.Reset(nil)
	key := plainEncKey{level: level, workers: workers}
	v, _ := plainEncPools.LoadOrStore(key, &sync.Pool{})
	v.(*sync.Pool).Put(enc)
}

func getBlockDecoder(dictOpts []zstd.DOption) (*zstd.Decoder, error) {
	if len(dictOpts) == 0 {
		if dec, ok := blockDecPool.Get().(*zstd.Decoder); ok {
			return dec, nil
		}
		return zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	}
	decOpts := append([]zstd.DOption{zstd.WithDecoderConcurrency(1)}, dictOpts...)
	return zstd.NewReader(nil, decOpts...)
}

func putBlockDecoder(dictOpts []zstd.DOption, dec *zstd.Decoder) {
	if dec == nil {
		return
	}
	if len(dictOpts) == 0 {
		blockDecPool.Put(dec)
		return
	}
	dec.Close()
}

func getBuf(n int) []byte {
	if n < poolMinSize || n > poolLargeCap {
		return make([]byte, n)
	}
	var pool *sync.Pool
	var allocCap int
	switch {
	case n <= poolSmallCap:
		pool = &smallBufPool
		allocCap = poolSmallCap
	case n <= poolMedCap:
		pool = &medBufPool
		allocCap = poolMedCap
	default:
		pool = &largeBufPool
		allocCap = poolLargeCap
	}
	if p, ok := pool.Get().(*[]byte); ok {
		b := *p
		if cap(b) >= n {
			return b[:n]
		}
	}
	return make([]byte, n, allocCap)
}

func putBuf(b []byte) {
	c := cap(b)
	var pool *sync.Pool
	switch c {
	case poolSmallCap:
		pool = &smallBufPool
	case poolMedCap:
		pool = &medBufPool
	case poolLargeCap:
		pool = &largeBufPool
	default:
		return
	}
	b = b[:c]
	pool.Put(&b)
}

func resolveWorkers(n int) int {
	if n <= 0 {
		n = runtime.GOMAXPROCS(0)
	}
	if n < 1 {
		return 1
	}
	return n
}

type Member struct {
	Path         string   `json:"path"`
	Offset       uint64   `json:"offset"`
	Packed       uint64   `json:"packed"`
	Size         uint64   `json:"size"`
	SHA256       string   `json:"sha256"`
	Mode         string   `json:"mode"`
	Runs         []Run    `json:"-"`
	BlockLens    []uint32 `json:"-"`
	SealedSHA256 string   `json:"-"`
}

// Schedules sits beside Members because cold rejects a member field it does not know.
type index struct {
	Block     int              `json:"block"`
	DictID    *string          `json:"dict_id"`
	Format    int              `json:"format"`
	Members   []Member         `json:"members"`
	Schedules map[string][]Run `json:"schedules,omitempty"`
}

var ErrCompression = errors.New("compression must be fast, default, better or best")

func CompressionLevel(name string) (zstd.EncoderLevel, error) {
	switch name {
	case "fast":
		return zstd.SpeedFastest, nil
	case "default":
		return zstd.SpeedDefault, nil
	case "better":
		return zstd.SpeedBetterCompression, nil
	case "best":
		return zstd.SpeedBestCompression, nil
	default:
		return 0, ErrCompression
	}
}

type Options struct {
	Level   zstd.EncoderLevel
	Block   int
	Profile Profile // empty means fixed; plain archives have no blocks and ignore it
	Keys    *keys.Keyring
	Workers int
}

type Result struct {
	SHA256   string   `json:"sha256"`
	Packed   uint64   `json:"packed"`
	Unpacked uint64   `json:"unpacked"`
	Sealed   bool     `json:"sealed"`
	Block    int      `json:"block"`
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

func putNonce(dst []byte, offset uint64, block uint32) {
	binary.LittleEndian.PutUint64(dst, offset)
	binary.LittleEndian.PutUint32(dst[8:], block)
}

var (
	aadMid   = []byte(MagicSealed + "\x00")
	aadFinal = []byte(MagicSealed + "\x01")
)

func aad(final bool) []byte {
	if final {
		return aadFinal
	}
	return aadMid
}

func sealFramed(aead cipherAEAD, offset uint64, block uint32, final bool, comp []byte) []byte {
	var n [chacha20poly1305.NonceSize]byte
	putNonce(n[:], offset, block)
	need := 4 + len(comp) + chacha20poly1305.Overhead
	buf := getBuf(need)
	sealed := aead.Seal(buf[:4], n[:], comp, aad(final))
	binary.LittleEndian.PutUint32(sealed[:4], uint32(len(sealed)-4))
	return sealed
}

type sealedPacker struct {
	level    zstd.EncoderLevel
	workers  int
	aead     cipherAEAD
	encoders []*zstd.Encoder
	compBufs [][]byte
}

func newSealedPacker(level zstd.EncoderLevel, workers int, aead cipherAEAD) *sealedPacker {
	return &sealedPacker{
		level:    level,
		workers:  workers,
		aead:     aead,
		encoders: make([]*zstd.Encoder, workers),
		compBufs: make([][]byte, workers),
	}
}

func (p *sealedPacker) encoder(i int) (*zstd.Encoder, error) {
	if p.encoders[i] != nil {
		return p.encoders[i], nil
	}
	enc, err := getSealedEncoder(p.level)
	if err != nil {
		return nil, err
	}
	p.encoders[i] = enc
	return enc, nil
}

func (p *sealedPacker) close() {
	for i, enc := range p.encoders {
		if enc != nil {
			putSealedEncoder(p.level, enc)
			p.encoders[i] = nil
		}
	}
	for i, b := range p.compBufs {
		if b != nil {
			putBuf(b)
			p.compBufs[i] = nil
		}
	}
}

type packJob struct {
	block  uint32
	final  bool
	plain  []byte
	sealed []byte
	done   chan struct{}
}

func (p *sealedPacker) packMember(w *countingWriter, f file, blockSize int, profile Profile) (Member, error) {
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
	sealedHash := sha256.New()
	plan := Layout{Size: size, Block: blockSize, Runs: profile.Plan(f.rel, size, blockSize)}
	blocks := uint64(BlockCount(size, blockSize))
	largest := blockSize
	if plan.Runs != nil {
		blocks, largest = 0, 0
		for _, r := range plan.Runs {
			blocks += uint64(r[1])
			largest = max(largest, int(r[0]))
		}
	}
	lens := make([]uint32, 0, blocks)
	record := func(sealed []byte) {
		lens = append(lens, uint32(len(sealed)-4))
		sealedHash.Write(sealed)
	}
	finish := func() Member {
		return Member{f.rel, start, w.count - start, size, hex.EncodeToString(plainHash.Sum(nil)), sealedPrefix + "zstd", plan.Runs, lens, hex.EncodeToString(sealedHash.Sum(nil))}
	}

	if p.workers == 1 || blocks == 1 {
		enc, err := p.encoder(0)
		if err != nil {
			return Member{}, err
		}
		var read uint64
		for b := uint64(0); b < blocks; b++ {
			_, want := plan.PlainRange(int(b))
			plain := getBuf(int(want))
			n, err := io.ReadFull(in, plain)
			if err != nil && !(errors.Is(err, io.EOF) && want == 0) {
				putBuf(plain)
				return Member{}, fmt.Errorf("changed while packing: %w", err)
			}
			plainHash.Write(plain[:n])
			read += uint64(n)
			if p.compBufs[0] == nil && n >= poolMinSize {
				compCap := n + (64 << 10)
				if compCap > poolLargeCap {
					compCap = poolLargeCap
				}
				p.compBufs[0] = getBuf(compCap)[:0]
			}
			comp := enc.EncodeAll(plain[:n], p.compBufs[0][:0])
			p.compBufs[0] = comp
			putBuf(plain)
			sealed := sealFramed(p.aead, start, uint32(b), b == blocks-1, comp)
			record(sealed)
			_, writeErr := w.Write(sealed)
			putBuf(sealed)
			if writeErr != nil {
				return Member{}, writeErr
			}
		}
		if read != size {
			return Member{}, errors.New("changed while packing")
		}
		return finish(), nil
	}

	wCount := p.workers
	if uint64(wCount) > blocks {
		wCount = int(blocks)
	}
	for i := 0; i < wCount; i++ {
		if _, err := p.encoder(i); err != nil {
			return Member{}, err
		}
	}

	maxInFlight := 2 * wCount
	sem := make(chan struct{}, maxInFlight)
	jobs := make(chan *packJob, maxInFlight)
	ordered := make(chan *packJob, maxInFlight)
	var cancelled atomic.Bool

	compInitCap := largest + (64 << 10)
	if compInitCap > poolLargeCap {
		compInitCap = poolLargeCap
	}

	var workerWG sync.WaitGroup
	workerWG.Add(wCount)
	for id := 0; id < wCount; id++ {
		enc := p.encoders[id]
		compBuf := p.compBufs[id]
		if compBuf == nil && compInitCap >= poolMinSize {
			compBuf = getBuf(compInitCap)[:0]
		}
		go func(id int, enc *zstd.Encoder, compBuf []byte) {
			defer func() {
				p.compBufs[id] = compBuf
				workerWG.Done()
			}()
			for job := range jobs {
				if !cancelled.Load() {
					comp := enc.EncodeAll(job.plain, compBuf[:0])
					compBuf = comp
					job.sealed = sealFramed(p.aead, start, job.block, job.final, comp)
				}
				putBuf(job.plain)
				job.plain = nil
				close(job.done)
			}
		}(id, enc, compBuf)
	}

	var readErr error
	var readBytes uint64
	var readerWG sync.WaitGroup
	readerWG.Add(1)
	go func() {
		defer func() {
			close(jobs)
			close(ordered)
			readerWG.Done()
		}()
		for b := uint64(0); b < blocks; b++ {
			if cancelled.Load() {
				return
			}
			sem <- struct{}{}
			if cancelled.Load() {
				<-sem
				return
			}
			_, want := plan.PlainRange(int(b))
			plain := getBuf(int(want))
			n, err := io.ReadFull(in, plain)
			if err != nil && !(errors.Is(err, io.EOF) && want == 0) {
				putBuf(plain)
				<-sem
				readErr = fmt.Errorf("changed while packing: %w", err)
				cancelled.Store(true)
				return
			}
			plainHash.Write(plain[:n])
			readBytes += uint64(n)
			job := &packJob{
				block: uint32(b),
				final: b == blocks-1,
				plain: plain[:n],
				done:  make(chan struct{}),
			}
			ordered <- job
			jobs <- job
		}
	}()

	var writeErr error
	for job := range ordered {
		<-job.done
		if writeErr == nil && !cancelled.Load() {
			record(job.sealed)
			if _, err := w.Write(job.sealed); err != nil {
				writeErr = err
				cancelled.Store(true)
			}
		}
		if job.sealed != nil {
			putBuf(job.sealed)
			job.sealed = nil
		}
		<-sem
	}

	readerWG.Wait()
	workerWG.Wait()
	if writeErr != nil {
		return Member{}, writeErr
	}
	if readErr != nil {
		return Member{}, readErr
	}
	if readBytes != size {
		return Member{}, errors.New("changed while packing")
	}
	return finish(), nil
}

func packMemberPlain(w *countingWriter, sw *zstd.Encoder, f file) (Member, error) {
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

	sw.ResetContentSize(w, int64(size))
	n, err := io.Copy(sw, io.LimitReader(src, int64(size)))
	if err != nil {
		return Member{}, err
	}
	if err := sw.Close(); err != nil {
		return Member{}, err
	}
	if uint64(n) != size {
		return Member{}, errors.New("changed while packing")
	}
	return Member{Path: f.rel, Offset: start, Packed: w.count - start, Size: size, SHA256: hex.EncodeToString(plainHash.Sum(nil)), Mode: "zstd"}, nil
}

func Pack(src, dst string, opts Options) (*Result, error) {
	return pack(src, dst, opts, nil, nil)
}

func pack(src, dst string, opts Options, fixedKey, fixedWrapped []byte) (*Result, error) {
	if opts.Block <= 0 {
		opts.Block = DefaultBlock
	}
	if opts.Block > MaxBlock {
		return nil, fmt.Errorf("%w: block size %d is above %d", ErrBadLength, opts.Block, MaxBlock)
	}
	if opts.Level == 0 {
		opts.Level = zstd.SpeedBestCompression
	}
	workers := resolveWorkers(opts.Workers)
	files, err := sourceFiles(src)
	if err != nil {
		return nil, err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	defer out.Close()
	bw := bufio.NewWriterSize(out, 256<<10)
	w := &countingWriter{w: bw, hash: sha256.New()}

	var aead cipherAEAD
	if opts.Keys != nil {
		dataKey := fixedKey
		if dataKey == nil {
			dataKey = make([]byte, chacha20poly1305.KeySize)
			if _, err := rand.Read(dataKey); err != nil {
				return nil, err
			}
		}
		if aead, err = chacha20poly1305.New(dataKey); err != nil {
			return nil, err
		}
		wrapped := fixedWrapped
		if wrapped == nil {
			wrapped, err = opts.Keys.Seal(dataKey)
			if err != nil {
				return nil, err
			}
		}
		header := make([]byte, keyHeaderLen, keyHeaderLen+len(wrapped))
		copy(header, keyMagic)
		binary.LittleEndian.PutUint32(header[8:], uint32(len(wrapped)))
		if _, err := w.Write(append(header, wrapped...)); err != nil {
			return nil, err
		}
	}

	members := make([]Member, 0, len(files))
	var indexEnc *zstd.Encoder
	if aead != nil {
		packer := newSealedPacker(opts.Level, workers, aead)
		defer packer.close()
		for _, f := range files {
			m, err := packer.packMember(w, f, opts.Block, opts.Profile)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", f.rel, err)
			}
			members = append(members, m)
		}
		indexEnc, err = packer.encoder(0)
		if err != nil {
			return nil, err
		}
	} else {
		var maxSize uint64
		for _, f := range files {
			if info, err := os.Stat(f.path); err == nil && uint64(info.Size()) > maxSize {
				maxSize = uint64(info.Size())
			}
		}
		plainWorkers := workers
		if maxSize > 0 {
			maxJobs := int((maxSize + plainJobSize - 1) / plainJobSize)
			if maxJobs < 1 {
				maxJobs = 1
			}
			if maxJobs < plainWorkers {
				plainWorkers = maxJobs
			}
		} else {
			plainWorkers = 1
		}
		plainEnc, err := getPlainEncoder(opts.Level, plainWorkers)
		if err != nil {
			return nil, err
		}
		defer putPlainEncoder(opts.Level, plainWorkers, plainEnc)
		for _, f := range files {
			m, err := packMemberPlain(w, plainEnc, f)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", f.rel, err)
			}
			members = append(members, m)
		}
		indexEnc = plainEnc
	}

	format := 1
	if aead != nil {
		format = 2
	}
	schedules := map[string][]Run{}
	for _, m := range members {
		if m.Runs != nil {
			schedules[m.Path] = m.Runs
		}
	}
	raw, err := json.Marshal(index{Block: opts.Block, Format: format, Members: members, Schedules: schedules})
	if err != nil {
		return nil, err
	}
	frame := indexEnc.EncodeAll(raw, nil)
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
	if err := bw.Flush(); err != nil {
		return nil, err
	}
	if err := out.Close(); err != nil {
		return nil, err
	}
	var unpacked uint64
	for _, m := range members {
		unpacked += m.Size
	}
	return &Result{hex.EncodeToString(w.hash.Sum(nil)), w.count, unpacked, aead != nil, opts.Block, members}, nil
}

type cipherAEAD interface {
	Seal(dst, nonce, plaintext, additionalData []byte) []byte
	Open(dst, nonce, ciphertext, additionalData []byte) ([]byte, error)
}

type Archive struct {
	r       io.ReaderAt
	DictID  *string
	Members []Member
	Sealed  bool
	Block   int
	Wrapped []byte
	aead    cipherAEAD
	dataKey []byte
}

func readFull(r io.ReaderAt, buf []byte, off int64) error {
	n, err := r.ReadAt(buf, off)
	if n == len(buf) {
		return nil
	}
	if err == nil || errors.Is(err, io.EOF) {
		return io.ErrUnexpectedEOF
	}
	return err
}

func ReadKeyHeader(r io.ReaderAt) ([]byte, error) {
	head := make([]byte, keyHeaderLen)
	if err := readFull(r, head, 0); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrKeyHeader, err)
	}
	if string(head[:8]) != keyMagic {
		return nil, fmt.Errorf("%w: bad magic", ErrKeyHeader)
	}
	n := binary.LittleEndian.Uint32(head[8:])
	if n == 0 || n > maxKeyHeader {
		return nil, fmt.Errorf("%w: wrapped key length %d", ErrKeyHeader, n)
	}
	wrapped := make([]byte, n)
	if err := readFull(r, wrapped, keyHeaderLen); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrKeyHeader, err)
	}
	return wrapped, nil
}

func UnwrapKey(wrapped []byte, k *keys.Keyring) ([]byte, error) {
	if k == nil {
		return nil, ErrNeedsKey
	}
	dataKey, err := k.Open(wrapped)
	if errors.Is(err, keys.ErrNotRecipient) {
		return nil, err
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrKeyHeader, err)
	}
	if len(dataKey) != chacha20poly1305.KeySize {
		return nil, fmt.Errorf("%w: data key is %d bytes", ErrKeyHeader, len(dataKey))
	}
	return dataKey, nil
}

func Open(r io.ReaderAt, size int64, k *keys.Keyring) (*Archive, error) {
	return open(r, size, k, nil)
}

func OpenWithKey(r io.ReaderAt, size int64, dataKey []byte) (*Archive, error) {
	if len(dataKey) != chacha20poly1305.KeySize {
		return nil, ErrNeedsKey
	}
	return open(r, size, nil, dataKey)
}

func NewSealed(dataKey []byte) (*Archive, error) {
	if len(dataKey) != chacha20poly1305.KeySize {
		return nil, ErrNeedsKey
	}
	aead, err := chacha20poly1305.New(dataKey)
	if err != nil {
		return nil, err
	}
	return &Archive{Sealed: true, aead: aead, dataKey: dataKey}, nil
}

func open(r io.ReaderAt, size int64, k *keys.Keyring, dataKey []byte) (*Archive, error) {
	if size < footerSize {
		return nil, fmt.Errorf("%w: %d bytes is shorter than a footer", ErrNotArchive, size)
	}
	footer := make([]byte, footerSize)
	if err := readFull(r, footer, size-footerSize); err != nil {
		return nil, err
	}
	magic := string(footer[:8])
	offset := binary.LittleEndian.Uint64(footer[8:])
	length := binary.LittleEndian.Uint64(footer[16:])
	end := uint64(size - footerSize)
	if magic != MagicPlain && magic != MagicSealed {
		return nil, fmt.Errorf("%w: bad footer magic", ErrNotArchive)
	}
	if offset > end || length != end-offset || length == 0 || length > maxIndexLen {
		return nil, fmt.Errorf("%w: footer index range %d+%d does not end at %d", ErrNotArchive, offset, length, end)
	}
	a := &Archive{r: r, Sealed: magic == MagicSealed}
	if a.Sealed {
		wrapped, err := ReadKeyHeader(r)
		if err != nil {
			return nil, err
		}
		a.Wrapped = wrapped
		if dataKey == nil {
			if dataKey, err = UnwrapKey(wrapped, k); err != nil {
				return nil, err
			}
		}
		if a.aead, err = chacha20poly1305.New(dataKey); err != nil {
			return nil, err
		}
		a.dataKey = dataKey
	}
	frame := make([]byte, length)
	if err := readFull(r, frame, int64(offset)); err != nil {
		return nil, err
	}
	if a.Sealed {
		var err error
		if frame, err = a.aead.Open(nil, nonce(offset, 0), frame, aad(true)); err != nil {
			return nil, ErrIndex
		}
	}
	dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	raw, err := dec.DecodeAll(frame, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: index does not decompress: %v", ErrNotArchive, err)
	}
	var idx index
	if err := json.Unmarshal(raw, &idx); err != nil {
		return nil, fmt.Errorf("%w: index is not JSON: %v", ErrNotArchive, err)
	}
	if err := checkMembers(idx.Members, offset, a.Sealed); err != nil {
		return nil, err
	}
	for i := range idx.Members {
		m := &idx.Members[i]
		if runs := idx.Schedules[m.Path]; runs != nil {
			if _, err := checkRuns(runs, m.Size); err != nil {
				return nil, fmt.Errorf("%w: %s", err, m.Path)
			}
			m.Runs = runs
		}
	}
	a.DictID, a.Members, a.Block = idx.DictID, idx.Members, idx.Block
	return a, nil
}

func checkMembers(members []Member, indexOffset uint64, sealed bool) error {
	seen := make(map[string]bool, len(members))
	for _, m := range members {
		if seen[m.Path] {
			return fmt.Errorf("%w: member %q appears twice", ErrNotArchive, m.Path)
		}
		seen[m.Path] = true
		if m.Offset > indexOffset || m.Packed > indexOffset-m.Offset {
			return fmt.Errorf("%w: member %q range %d+%d runs past the index at %d", ErrNotArchive, m.Path, m.Offset, m.Packed, indexOffset)
		}
		if strings.HasPrefix(m.Mode, sealedPrefix) != sealed {
			return fmt.Errorf("%w: member %q mode %q does not match the archive", ErrNotArchive, m.Path, m.Mode)
		}
	}
	return nil
}

func (a *Archive) DataKey() []byte { return a.dataKey }

func (a *Archive) Decode(m Member, dst io.Writer, dict []byte) error {
	return DecodeMember(io.NewSectionReader(a.r, int64(m.Offset), int64(m.Packed)), dst, m, a.aead, dict)
}

func (a *Archive) DecodeFrom(src io.Reader, m Member, dst io.Writer, dict []byte) error {
	return DecodeMember(src, dst, m, a.aead, dict)
}

func DecodeMember(src io.Reader, dst io.Writer, m Member, aead cipherAEAD, dict []byte) error {
	return decodeMember(src, dst, m, aead, dict, resolveWorkers(0))
}

func readSealedBlock(limited *io.LimitedReader, m Member, block uint32) ([]byte, bool, error) {
	var length [4]byte
	if _, err := io.ReadFull(limited, length[:]); err != nil {
		return nil, false, fmt.Errorf("%w: block %d of %s: %v", ErrTruncated, block, m.Path, err)
	}
	n := binary.LittleEndian.Uint32(length[:])
	if n < chacha20poly1305.Overhead || n > maxSealedLen {
		return nil, false, fmt.Errorf("%w: block %d of %s claims %d bytes", ErrBadLength, block, m.Path, n)
	}
	if uint64(n) > uint64(limited.N) {
		return nil, false, fmt.Errorf("%w: block %d of %s claims %d bytes, %d remain", ErrTruncated, block, m.Path, n, limited.N)
	}
	sealed := getBuf(int(n))
	if _, err := io.ReadFull(limited, sealed); err != nil {
		putBuf(sealed)
		return nil, false, fmt.Errorf("%w: block %d of %s: %v", ErrTruncated, block, m.Path, err)
	}
	return sealed, limited.N == 0, nil
}

func openBlock(aead cipherAEAD, dec *zstd.Decoder, m Member, block uint32, final bool, sealed []byte, plainHint int) ([]byte, error) {
	var n [chacha20poly1305.NonceSize]byte
	putNonce(n[:], m.Offset, block)
	frame, err := aead.Open(sealed[:0], n[:], sealed, aad(final))
	if err != nil {
		return nil, fmt.Errorf("%w: block %d of %s", ErrAuth, block, m.Path)
	}
	var dst []byte
	if plainHint > 0 {
		dst = getBuf(plainHint)[:0]
	}
	plain, err := dec.DecodeAll(frame, dst)
	if err != nil {
		if dst != nil {
			putBuf(dst)
		}
		return nil, fmt.Errorf("block %d of %s does not decompress: %w", block, m.Path, err)
	}
	return plain, nil
}

type decodeJob struct {
	block  uint32
	final  bool
	sealed []byte
	plain  []byte
	err    error
	done   chan struct{}
}

func decodeSealed(limited *io.LimitedReader, out *countingWriter, m Member, aead cipherAEAD, dictOpts []zstd.DOption, workers int) error {
	if limited.N == 0 {
		return nil
	}
	plainHint := DefaultBlock
	if m.Size < uint64(plainHint) {
		plainHint = int(m.Size)
	}

	firstSealed, firstFinal, err := readSealedBlock(limited, m, 0)
	if err != nil {
		return err
	}

	if firstFinal || workers == 1 {
		dec, err := getBlockDecoder(dictOpts)
		if err != nil {
			putBuf(firstSealed)
			return err
		}
		defer putBlockDecoder(dictOpts, dec)
		plain, err := openBlock(aead, dec, m, 0, firstFinal, firstSealed, plainHint)
		putBuf(firstSealed)
		if err != nil {
			return err
		}
		_, writeErr := out.Write(plain)
		putBuf(plain)
		if writeErr != nil {
			return writeErr
		}
		for block := uint32(1); limited.N > 0; block++ {
			sealed, final, err := readSealedBlock(limited, m, block)
			if err != nil {
				return err
			}
			plain, err := openBlock(aead, dec, m, block, final, sealed, plainHint)
			putBuf(sealed)
			if err != nil {
				return err
			}
			_, writeErr := out.Write(plain)
			putBuf(plain)
			if writeErr != nil {
				return writeErr
			}
		}
		return nil
	}

	decoders := make([]*zstd.Decoder, workers)
	for i := 0; i < workers; i++ {
		dec, err := getBlockDecoder(dictOpts)
		if err != nil {
			for j := 0; j < i; j++ {
				putBlockDecoder(dictOpts, decoders[j])
			}
			putBuf(firstSealed)
			return err
		}
		decoders[i] = dec
	}
	defer func() {
		for _, dec := range decoders {
			putBlockDecoder(dictOpts, dec)
		}
	}()

	maxInFlight := 2 * workers
	sem := make(chan struct{}, maxInFlight)
	jobs := make(chan *decodeJob, maxInFlight)
	ordered := make(chan *decodeJob, maxInFlight)
	var cancelled atomic.Bool

	var workerWG sync.WaitGroup
	workerWG.Add(workers)
	for id := 0; id < workers; id++ {
		dec := decoders[id]
		go func(dec *zstd.Decoder) {
			defer workerWG.Done()
			for job := range jobs {
				if !cancelled.Load() {
					job.plain, job.err = openBlock(aead, dec, m, job.block, job.final, job.sealed, plainHint)
				}
				putBuf(job.sealed)
				job.sealed = nil
				close(job.done)
			}
		}(dec)
	}

	var readErr error
	var readerWG sync.WaitGroup
	readerWG.Add(1)
	go func() {
		defer func() {
			close(jobs)
			close(ordered)
			readerWG.Done()
		}()
		sem <- struct{}{}
		firstJob := &decodeJob{
			block:  0,
			final:  firstFinal,
			sealed: firstSealed,
			done:   make(chan struct{}),
		}
		ordered <- firstJob
		jobs <- firstJob

		for block := uint32(1); limited.N > 0; block++ {
			if cancelled.Load() {
				return
			}
			sem <- struct{}{}
			if cancelled.Load() {
				<-sem
				return
			}
			sealed, final, err := readSealedBlock(limited, m, block)
			if err != nil {
				<-sem
				readErr = err
				return
			}
			job := &decodeJob{
				block:  block,
				final:  final,
				sealed: sealed,
				done:   make(chan struct{}),
			}
			ordered <- job
			jobs <- job
		}
	}()

	var firstErr error
	for job := range ordered {
		<-job.done
		if firstErr == nil {
			if job.err != nil {
				firstErr = job.err
				cancelled.Store(true)
			} else if _, err := out.Write(job.plain); err != nil {
				firstErr = err
				cancelled.Store(true)
			}
		}
		if job.plain != nil {
			putBuf(job.plain)
			job.plain = nil
		}
		<-sem
	}

	readerWG.Wait()
	workerWG.Wait()
	if firstErr != nil {
		return firstErr
	}
	return readErr
}

func decodeMember(src io.Reader, dst io.Writer, m Member, aead cipherAEAD, dict []byte, workers int) error {
	workers = resolveWorkers(workers)
	mode := strings.TrimPrefix(m.Mode, sealedPrefix)
	var dictOpts []zstd.DOption
	if mode == "dict" {
		if dict == nil {
			return ErrNeedsDict
		}
		dictOpts = append(dictOpts, zstd.WithDecoderDicts(dict))
	}
	out := &countingWriter{w: dst, hash: sha256.New()}
	limited := &io.LimitedReader{R: src, N: int64(m.Packed)}

	if !strings.HasPrefix(m.Mode, sealedPrefix) {
		plainWorkers := workers
		if plainWorkers > 4 {
			plainWorkers = 4
		}
		decOpts := append([]zstd.DOption{zstd.WithDecoderConcurrency(plainWorkers)}, dictOpts...)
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
		if err := decodeSealed(limited, out, m, aead, dictOpts, workers); err != nil {
			return err
		}
	}
	if out.count != m.Size || hex.EncodeToString(out.hash.Sum(nil)) != m.SHA256 {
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
		if err := WriteMember(a, m, targets[i], dict); err != nil {
			return nil, err
		}
	}
	return a.Members, nil
}

func WriteMember(a *Archive, m Member, target string, dict []byte) error {
	return WriteFile(target, func(w io.Writer) error { return a.Decode(m, w, dict) })
}

func WriteFile(target string, fill func(io.Writer) error) error {
	if _, err := os.Lstat(target); err == nil {
		return fmt.Errorf("%w: %s", ErrExists, target)
	}
	out, err := os.CreateTemp(filepath.Dir(target), "."+filepath.Base(target)+".*.part")
	if err != nil {
		return err
	}
	part := out.Name()
	bw := bufio.NewWriterSize(out, 1<<20)
	err = fill(bw)
	if flushErr := bw.Flush(); err == nil {
		err = flushErr
	}
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Chmod(part, 0o644)
	}
	if err == nil {
		if _, statErr := os.Lstat(target); statErr == nil {
			err = fmt.Errorf("%w: %s", ErrExists, target)
		}
	}
	if err == nil {
		err = os.Rename(part, target)
	}
	if err != nil {
		os.Remove(part)
	}
	return err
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
