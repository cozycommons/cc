package catalog

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type latencySummary struct {
	Name string
	N    int
	P50  time.Duration
	P95  time.Duration
	Max  time.Duration
}

func summarizeDurations(name string, d []time.Duration) latencySummary {
	cp := append([]time.Duration(nil), d...)
	slices.Sort(cp)
	n := len(cp)
	if n == 0 {
		return latencySummary{Name: name}
	}
	p50 := cp[n/2]
	p95Idx := (n*95 + 99) / 100 - 1
	if p95Idx < 0 {
		p95Idx = 0
	}
	if p95Idx >= n {
		p95Idx = n - 1
	}
	return latencySummary{
		Name: name,
		N:    n,
		P50:  p50,
		P95:  cp[p95Idx],
		Max:  cp[n-1],
	}
}

func fmtDur(d time.Duration) string {
	if d >= time.Second {
		return fmt.Sprintf("%.2fs", d.Seconds())
	}
	return fmt.Sprintf("%.2fms", float64(d)/float64(time.Millisecond))
}

func TestCatalogPerfReport(t *testing.T) {
	if os.Getenv("FRIDGE_CATALOG_BENCH") == "" {
		t.Skip("set FRIDGE_CATALOG_BENCH=1 to run the 50k/2M scale benchmark")
	}

	dir := os.Getenv("FRIDGE_BENCH_DIR")
	if dir == "" {
		dir = t.TempDir()
	} else if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(dir, "optimized.sqlite")
	spec := synthSpec{Objects: 50000, Members: 2000000, HeroMembers: 30000, Items: 500}

	var fix *synthFixture
	var buildDur time.Duration
	if os.Getenv("FRIDGE_REUSE_OPT") != "" {
		if _, err := os.Stat(dbPath); err == nil {
			var err error
			fix, err = synthFixtureFromDB(dbPath)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	if fix == nil {
		_ = os.Remove(dbPath)
		_ = os.Remove(dbPath + "-wal")
		_ = os.Remove(dbPath + "-shm")
		t0 := time.Now()
		var err error
		fix, err = buildSynthCatalog(dbPath, spec, 1000)
		if err != nil {
			t.Fatal(err)
		}
		buildDur = time.Since(t0)
	}

	chk, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = chk.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	var objCount, memCount int64
	if err := chk.db.QueryRow("SELECT COUNT(*) FROM objects").Scan(&objCount); err != nil {
		t.Fatal(err)
	}
	if err := chk.db.QueryRow("SELECT COUNT(*) FROM members").Scan(&memCount); err != nil {
		t.Fatal(err)
	}
	chk.Close()
	if objCount != 50000 || memCount != 2000000 {
		t.Fatalf("counts = %d objects, %d members", objCount, memCount)
	}

	st, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("BUILD 50k objects / 2M members via ApplySegment: %s (db size: %.1f MiB)", fmtDur(buildDur), float64(st.Size())/(1<<20))

	coldOpens := make([]time.Duration, 0, 15)
	for i := 0; i < 15; i++ {
		s := time.Now()
		cat, err := Open(dbPath)
		coldOpens = append(coldOpens, time.Since(s))
		if err != nil {
			t.Fatal(err)
		}
		cat.Close()
	}

	measureCold := func(name string, samples int, fn func(*Catalog, int) error) latencySummary {
		durs := make([]time.Duration, 0, samples)
		for i := 0; i < samples; i++ {
			cat, err := Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			s := time.Now()
			err = fn(cat, i)
			durs = append(durs, time.Since(s))
			cat.Close()
			if err != nil {
				t.Fatalf("%s cold: %v", name, err)
			}
		}
		return summarizeDurations(name+" (cold)", durs)
	}

	measureWarm := func(name string, samples int, fn func(*Catalog, int) error) latencySummary {
		cat, err := Open(dbPath)
		if err != nil {
			t.Fatal(err)
		}
		defer cat.Close()
		for i := 0; i < 3; i++ {
			if err := fn(cat, i); err != nil {
				t.Fatalf("%s warmup: %v", name, err)
			}
		}
		durs := make([]time.Duration, 0, samples)
		for i := 0; i < samples; i++ {
			s := time.Now()
			err := fn(cat, i)
			durs = append(durs, time.Since(s))
			if err != nil {
				t.Fatalf("%s warm: %v", name, err)
			}
		}
		return summarizeDurations(name+" (warm)", durs)
	}

	leafs := []string{
		"courses/cs101/term-01", "courses/math/linear-algebra/term-02",
		"games/rpg/eldoria/build-01", "games/fps/strike/build-03",
		"datasets/rl/replays/split-01", "media/photos/2025/set-01", "backups/desktop/set-04",
	}

	results := []latencySummary{
		summarizeDurations("cold open", coldOpens),
		measureCold("find (object text)", 15, func(cat *Catalog, i int) error {
			_, err := cat.Find(fix.FindQueries[i%len(fix.FindQueries)], 100)
			return err
		}),
		measureWarm("find (object text)", 45, func(cat *Catalog, i int) error {
			_, err := cat.Find(fix.FindQueries[i%len(fix.FindQueries)], 100)
			return err
		}),
		measureCold("member exact path", 15, func(cat *Catalog, i int) error {
			m, err := cat.MembersByPath(fix.ExactPaths[i%len(fix.ExactPaths)], 100)
			if err == nil && len(m) == 0 {
				return fmt.Errorf("missing exact path %q", fix.ExactPaths[i%len(fix.ExactPaths)])
			}
			return err
		}),
		measureWarm("member exact path", 45, func(cat *Catalog, i int) error {
			m, err := cat.MembersByPath(fix.ExactPaths[i%len(fix.ExactPaths)], 100)
			if err == nil && len(m) == 0 {
				return fmt.Errorf("missing exact path %q", fix.ExactPaths[i%len(fix.ExactPaths)])
			}
			return err
		}),
		measureCold("member path substring", len(fix.Substrings), func(cat *Catalog, i int) error {
			_, err := cat.FindMembers(fix.Substrings[i%len(fix.Substrings)], 100)
			return err
		}),
		measureWarm("member path substring", len(fix.Substrings)*3, func(cat *Catalog, i int) error {
			_, err := cat.FindMembers(fix.Substrings[i%len(fix.Substrings)], 100)
			return err
		}),
		measureCold("ls leaf namespace", 14, func(cat *Catalog, i int) error {
			_, err := cat.List(leafs[i%len(leafs)])
			return err
		}),
		measureWarm("ls leaf namespace", 35, func(cat *Catalog, i int) error {
			_, err := cat.List(leafs[i%len(leafs)])
			return err
		}),
		measureCold("ls namespace (incl parents)", 12, func(cat *Catalog, i int) error {
			_, err := cat.List(fix.Namespaces[i%len(fix.Namespaces)])
			return err
		}),
		measureWarm("ls namespace (incl parents)", 36, func(cat *Catalog, i int) error {
			_, err := cat.List(fix.Namespaces[i%len(fix.Namespaces)])
			return err
		}),
		measureCold("Object(id)", 15, func(cat *Catalog, i int) error {
			o, err := cat.Object(fix.ObjectIDs[i%len(fix.ObjectIDs)])
			if err == nil && o == nil {
				return fmt.Errorf("missing object")
			}
			return err
		}),
		measureWarm("Object(id)", 45, func(cat *Catalog, i int) error {
			o, err := cat.Object(fix.ObjectIDs[i%len(fix.ObjectIDs)])
			if err == nil && o == nil {
				return fmt.Errorf("missing object")
			}
			return err
		}),
		measureCold("Object(sha prefix)", 15, func(cat *Catalog, i int) error {
			o, err := cat.Object(fix.ObjectSHAs[i%len(fix.ObjectSHAs)][:10])
			if err == nil && o == nil {
				return fmt.Errorf("missing object by sha prefix")
			}
			return err
		}),
		measureWarm("Object(sha prefix)", 45, func(cat *Catalog, i int) error {
			o, err := cat.Object(fix.ObjectSHAs[i%len(fix.ObjectSHAs)][:10])
			if err == nil && o == nil {
				return fmt.Errorf("missing object by sha prefix")
			}
			return err
		}),
		measureCold("Object(ns/name)", 15, func(cat *Catalog, i int) error {
			o, err := cat.Object(fix.NamespaceNames[i%len(fix.NamespaceNames)])
			if err == nil && o == nil {
				return fmt.Errorf("missing object")
			}
			return err
		}),
		measureWarm("Object(ns/name)", 45, func(cat *Catalog, i int) error {
			o, err := cat.Object(fix.NamespaceNames[i%len(fix.NamespaceNames)])
			if err == nil && o == nil {
				return fmt.Errorf("missing object")
			}
			return err
		}),
		measureCold("ByContent", 15, func(cat *Catalog, i int) error {
			k := fix.ByContentKeys[i%len(fix.ByContentKeys)]
			o, err := cat.ByContent(k[0], k[1])
			if err == nil && o == nil {
				return fmt.Errorf("missing bycontent")
			}
			return err
		}),
		measureWarm("ByContent", 45, func(cat *Catalog, i int) error {
			k := fix.ByContentKeys[i%len(fix.ByContentKeys)]
			o, err := cat.ByContent(k[0], k[1])
			if err == nil && o == nil {
				return fmt.Errorf("missing bycontent")
			}
			return err
		}),
		measureCold("Members(30k)", 10, func(cat *Catalog, i int) error {
			m, err := cat.Members(fix.HeroObjectID)
			if err == nil && len(m) != 30000 {
				return fmt.Errorf("got %d members", len(m))
			}
			return err
		}),
		measureWarm("Members(30k)", 20, func(cat *Catalog, i int) error {
			m, err := cat.Members(fix.HeroObjectID)
			if err == nil && len(m) != 30000 {
				return fmt.Errorf("got %d members", len(m))
			}
			return err
		}),
		measureCold("Stats", 15, func(cat *Catalog, i int) error {
			_, err := cat.Stats()
			return err
		}),
		measureWarm("Stats", 45, func(cat *Catalog, i int) error {
			_, err := cat.Stats()
			return err
		}),
	}

	var sb strings.Builder
	sb.WriteString("\n| Operation | N | p50 | p95 | max |\n| --- | ---: | ---: | ---: | ---: |\n")
	for _, r := range results {
		fmt.Fprintf(&sb, "| %s | %d | %s | %s | %s |\n", r.Name, r.N, fmtDur(r.P50), fmtDur(r.P95), fmtDur(r.Max))
	}

	segRecs1 := makeBatchSegmentRecords(9001, 10000, 1)
	segDB := filepath.Join(dir, "seg10k-opt.sqlite")
	_ = os.Remove(segDB)
	_ = os.Remove(segDB + "-wal")
	_ = os.Remove(segDB + "-shm")
	segCat, err := Open(segDB)
	if err != nil {
		t.Fatal(err)
	}
	sSeg := time.Now()
	if err := segCat.ApplySegment("seg-10k-1m.jsonl", segRecs1); err != nil {
		t.Fatal(err)
	}
	segDur1 := time.Since(sSeg)
	segCat.Close()

	snapTarget := filepath.Join(dir, "snap-restore-opt.sqlite")
	_ = os.Remove(snapTarget)
	_ = os.Remove(snapTarget + "-wal")
	_ = os.Remove(snapTarget + "-shm")
	snapCat, err := Open(snapTarget)
	if err != nil {
		t.Fatal(err)
	}
	sSnap := time.Now()
	replaced, err := snapCat.ReplaceFromSnapshot(dbPath)
	snapDur := time.Since(sSnap)
	snapCat.Close()
	if err != nil || !replaced {
		t.Fatalf("ReplaceFromSnapshot = %v %v", replaced, err)
	}

	fmt.Fprintf(&sb, "\nApplySegment (10,000 records, 1 member/obj): %s\n", fmtDur(segDur1))
	fmt.Fprintf(&sb, "ReplaceFromSnapshot (50k objects / 2M members): %s\n", fmtDur(snapDur))
	t.Log(sb.String())
}

var (
	benchOnce sync.Once
	benchDir  string
	benchDB   string
	benchFix  *synthFixture
	benchErr  error
)

func getBenchCatalog(b *testing.B) (string, *synthFixture) {
	b.Helper()
	benchOnce.Do(func() {
		if d := os.Getenv("FRIDGE_BENCH_DIR"); d != "" {
			p := filepath.Join(d, "optimized.sqlite")
			if _, err := os.Stat(p); err == nil {
				benchDB = p
				benchFix, benchErr = synthFixtureFromDB(p)
				return
			}
		}
		dir, err := os.MkdirTemp("", "fridge-cat-bench-*")
		if err != nil {
			benchErr = err
			return
		}
		benchDir = dir
		benchDB = filepath.Join(dir, "catalog.sqlite")
		spec := synthSpec{Objects: 50000, Members: 2000000, HeroMembers: 30000, Items: 500}
		benchFix, benchErr = buildSynthCatalog(benchDB, spec, 1000)
	})
	if benchErr != nil {
		b.Fatal(benchErr)
	}
	return benchDB, benchFix
}

func BenchmarkCatalogColdOpen(b *testing.B) {
	dbPath, _ := getBenchCatalog(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c, err := Open(dbPath)
		if err != nil {
			b.Fatal(err)
		}
		c.Close()
	}
}

func BenchmarkCatalogFind(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.Find(fix.FindQueries[i%len(fix.FindQueries)], 100); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogMembersByPath(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.MembersByPath(fix.ExactPaths[i%len(fix.ExactPaths)], 100); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogFindMembers(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.FindMembers(fix.Substrings[i%len(fix.Substrings)], 100); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogListNamespace(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.List(fix.Namespaces[i%len(fix.Namespaces)]); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogObjectByID(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.Object(fix.ObjectIDs[i%len(fix.ObjectIDs)]); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogByContent(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		k := fix.ByContentKeys[i%len(fix.ByContentKeys)]
		if _, err := c.ByContent(k[0], k[1]); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogMembers30k(b *testing.B) {
	dbPath, fix := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.Members(fix.HeroObjectID); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogStats(b *testing.B) {
	dbPath, _ := getBenchCatalog(b)
	c, err := Open(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer c.Close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := c.Stats(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCatalogApplySegment10k(b *testing.B) {
	recs := makeBatchSegmentRecords(9001, 10000, 1)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		p := filepath.Join(b.TempDir(), "seg.sqlite")
		c, err := Open(p)
		if err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		if err := c.ApplySegment("seg-10k.jsonl", recs); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		c.Close()
	}
}

func BenchmarkCatalogReplaceFromSnapshot(b *testing.B) {
	dbPath, _ := getBenchCatalog(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		p := filepath.Join(b.TempDir(), "target.sqlite")
		c, err := Open(p)
		if err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		replaced, err := c.ReplaceFromSnapshot(dbPath)
		if err != nil || !replaced {
			b.Fatalf("ReplaceFromSnapshot = %v %v", replaced, err)
		}
		b.StopTimer()
		c.Close()
	}
}
