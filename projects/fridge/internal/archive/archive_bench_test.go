package archive

import (
	"encoding/binary"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/keys"
)

const benchCorpusSize = 256 << 20

func writeBenchCorpus(b *testing.B, dir string) string {
	b.Helper()
	path := filepath.Join(dir, "mixed.bin")
	f, err := os.Create(path)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()

	rng := rand.New(rand.NewPCG(0x667269646765, 0x636f72707573))
	chunk := make([]byte, DefaultBlock)
	words := []string{
		"alpha", "bravo", "charlie", "delta", "echo", "foxtrot",
		"archive", "storage", "snapshot", "replica", "verified", "transfer",
		"session", "payload", "checksum", "metadata", "segment", "catalog",
	}

	blocks := benchCorpusSize / DefaultBlock
	for blk := 0; blk < blocks; blk++ {
		if blk%2 == 0 {
			pos := 0
			line := 0
			for pos < len(chunk) {
				s := fmt.Sprintf(
					"2026-12-16T00:%02d:%02dZ level=info blk=%02d seq=%06d op=%s target=%s/%s bytes=%d status=ok\n",
					(blk+line/60)%60,
					line%60,
					blk,
					line,
					words[(line+blk)%len(words)],
					words[(line*3+blk)%len(words)],
					words[(line*7+blk)%len(words)],
					1024+(line*97)%65536,
				)
				n := copy(chunk[pos:], s)
				pos += n
				line++
			}
		} else {
			for i := 0; i < len(chunk); i += 8 {
				binary.LittleEndian.PutUint64(chunk[i:], rng.Uint64())
			}
		}
		if _, err := f.Write(chunk); err != nil {
			b.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		b.Fatal(err)
	}
	return path
}

func benchKeys(b *testing.B) *keys.Keyring {
	b.Helper()
	k, err := keys.Load(filepath.Join(fixtures, "TEST-ONLY-identity.txt"), filepath.Join(b.TempDir(), "none"))
	if err != nil || k == nil {
		b.Fatalf("load test identity: %v", err)
	}
	return k
}

func benchmarkPack(b *testing.B, sealed bool) {
	srcDir := b.TempDir()
	src := writeBenchCorpus(b, srcDir)
	var k *keys.Keyring
	if sealed {
		k = benchKeys(b)
	}
	outDir := b.TempDir()
	b.SetBytes(benchCorpusSize)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		dst := filepath.Join(outDir, fmt.Sprintf("out-%d.cold", i))
		if _, err := Pack(src, dst, Options{Keys: k}); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		_ = os.Remove(dst)
		b.StartTimer()
	}
}

func benchmarkUnpack(b *testing.B, sealed bool) {
	srcDir := b.TempDir()
	src := writeBenchCorpus(b, srcDir)
	var k *keys.Keyring
	if sealed {
		k = benchKeys(b)
	}
	archivePath := filepath.Join(b.TempDir(), "bench.cold")
	if _, err := Pack(src, archivePath, Options{Keys: k}); err != nil {
		b.Fatal(err)
	}
	outBase := b.TempDir()
	b.SetBytes(benchCorpusSize)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		dest := filepath.Join(outBase, fmt.Sprintf("out-%d", i))
		if _, err := Unpack(archivePath, dest, k, nil); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		_ = os.RemoveAll(dest)
		b.StartTimer()
	}
}

func BenchmarkPackSealed(b *testing.B) {
	benchmarkPack(b, true)
}

func BenchmarkUnpackSealed(b *testing.B) {
	benchmarkUnpack(b, true)
}

func BenchmarkPackPlain(b *testing.B) {
	benchmarkPack(b, false)
}

func BenchmarkUnpackPlain(b *testing.B) {
	benchmarkUnpack(b, false)
}
