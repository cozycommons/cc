package catalog

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func refQueryObjects(t *testing.T, db *sql.DB, where string, args ...any) []Object {
	t.Helper()
	rows, err := db.Query("SELECT "+objectColumns+" FROM objects WHERE "+where, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := []Object{}
	for rows.Next() {
		var o Object
		var tags, meta string
		if err := rows.Scan(&o.ID, &o.Kind, &o.Namespace, &o.Name, &o.RemotePath, &o.SHA256, &o.ContentSHA256, &o.Packed, &o.Unpacked,
			&o.FileCount, &o.CreatedAt, &o.Host, &o.Owner, &o.Purpose, &o.Citation, &o.ReviewDate, &o.SourcePath, &o.ContentType,
			&tags, &meta, &o.DictID); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte(tags), &o.Tags); err != nil {
			t.Fatal(err)
		}
		o.Meta = json.RawMessage(meta)
		out = append(out, o)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func refFindMembers(t *testing.T, db *sql.DB, where, order string, limit int, args ...any) []MemberMatch {
	t.Helper()
	q := "SELECT m.object_id, o.namespace, o.name, m.path, m.offset, m.packed, m.size, m.sha256, m.mode FROM members m JOIN objects o ON o.id = m.object_id WHERE " + where + " ORDER BY " + order
	if limit > 0 {
		q += " LIMIT ?"
		args = append(args, limit)
	}
	rows, err := db.Query(q, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := []MemberMatch{}
	for rows.Next() {
		var mm MemberMatch
		if err := rows.Scan(&mm.ObjectID, &mm.Namespace, &mm.Name, &mm.Path, &mm.Offset, &mm.Packed, &mm.Size, &mm.SHA256, &mm.Mode); err != nil {
			t.Fatal(err)
		}
		out = append(out, mm)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestExactEquivalenceAgainstReferenceSQL(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "equiv.sqlite")
	spec := synthSpec{Objects: 600, Members: 20000, HeroMembers: 2000, Items: 100}
	fix, err := buildSynthCatalog(dbPath, spec, 100)
	if err != nil {
		t.Fatal(err)
	}
	c, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	for _, fq := range append(append([]string(nil), fix.FindQueries...), "nonexistent_term_xyz", "course shader", "   ") {
		for _, lim := range []int{0, 1, 5, 100, -1} {
			got, err := c.Find(fq, lim)
			if err != nil {
				t.Fatalf("Find(%q, %d): %v", fq, lim, err)
			}
			q := ftsQuery(fq)
			var want []Object
			if q == "" || lim == 0 {
				want = []Object{}
			} else if lim > 0 {
				want = refQueryObjects(t, c.db, "kind IN ('payload', 'table_part') AND id IN (SELECT id FROM objects_fts WHERE objects_fts MATCH ?) ORDER BY created_at, name LIMIT ?", q, lim)
			} else {
				want = refQueryObjects(t, c.db, "kind IN ('payload', 'table_part') AND id IN (SELECT id FROM objects_fts WHERE objects_fts MATCH ?) ORDER BY created_at, name", q)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("Find(%q, %d): got %d rows, want %d rows", fq, lim, len(got), len(want))
			}
		}
	}

	listCases := append([]string{"", "courses", "courses/", "games/rpg/eldoria/build-01", "nonexistent", "gam%"}, fix.Namespaces...)
	for _, ns := range listCases {
		got, err := c.List(ns)
		if err != nil {
			t.Fatalf("List(%q): %v", ns, err)
		}
		var want []Object
		if ns == "" {
			want = refQueryObjects(t, c.db, "kind != 'dict' ORDER BY namespace, created_at, name")
		} else {
			want = refQueryObjects(t, c.db, "kind != 'dict' AND (namespace=? OR namespace LIKE ? ESCAPE '\\') ORDER BY namespace, created_at, name",
				ns, likePrefix(strings.TrimRight(ns, "/"))+"/%")
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("List(%q): got %d rows, want %d rows", ns, len(got), len(want))
		}
	}

	for i := 0; i < min(20, len(fix.ObjectIDs)); i++ {
		for _, ref := range []string{fix.ObjectIDs[i], fix.RemotePaths[i], fix.NamespaceNames[i]} {
			got, err := c.Object(ref)
			if err != nil {
				t.Fatalf("Object(%q): %v", ref, err)
			}
			wantList := refQueryObjects(t, c.db, "id=? OR remote_path=? ORDER BY created_at DESC LIMIT 1", ref, ref)
			if len(wantList) == 0 {
				if idx := strings.LastIndex(ref, "/"); idx > 0 {
					wantList = refQueryObjects(t, c.db, "namespace=? AND name=? ORDER BY created_at DESC LIMIT 1", ref[:idx], ref[idx+1:])
				}
			}
			var want *Object
			if len(wantList) > 0 {
				want = &wantList[0]
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("Object(%q) mismatch: got %+v, want %+v", ref, got, want)
			}
		}
		byFullSHA, err := c.Object(fix.ObjectSHAs[i])
		if err != nil || byFullSHA == nil || byFullSHA.ID != fix.ObjectIDs[i] {
			t.Fatalf("Object(full sha) = %+v %v", byFullSHA, err)
		}
		byPrefix, err := c.Object(fix.ObjectSHAs[i][:10])
		if err != nil || byPrefix == nil || byPrefix.ID != fix.ObjectIDs[i] {
			t.Fatalf("Object(sha prefix) = %+v %v", byPrefix, err)
		}
	}
	if o, err := c.Object("definitely-missing"); err != nil || o != nil {
		t.Fatalf("Object(missing) = %+v %v", o, err)
	}

	for i := 0; i < min(20, len(fix.ByContentKeys)); i++ {
		k := fix.ByContentKeys[i]
		got, err := c.ByContent(k[0], k[1])
		if err != nil {
			t.Fatal(err)
		}
		wantList := refQueryObjects(t, c.db, "kind=? AND content_sha256=? ORDER BY created_at LIMIT 1", k[0], k[1])
		if len(wantList) != 1 || !reflect.DeepEqual(*got, wantList[0]) {
			t.Fatalf("ByContent mismatch")
		}
		if k[0] == "payload" {
			gotBySHA, err := c.BySHA256(k[1])
			if err != nil || gotBySHA == nil || !reflect.DeepEqual(*gotBySHA, wantList[0]) {
				t.Fatalf("BySHA256(content) mismatch: %+v %v", gotBySHA, err)
			}
			gotByArchiveSHA, err := c.BySHA256(fix.ObjectSHAs[i])
			if err != nil || gotByArchiveSHA == nil || gotByArchiveSHA.ID != fix.ObjectIDs[i] {
				t.Fatalf("BySHA256(archive) mismatch: %+v %v", gotByArchiveSHA, err)
			}
		}
	}

	for _, kind := range []string{"payload", "table_part", "dict"} {
		got, err := c.Kind(kind)
		if err != nil {
			t.Fatal(err)
		}
		want := refQueryObjects(t, c.db, "kind=? ORDER BY namespace, name", kind)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("Kind(%q) mismatch: got %d want %d", kind, len(got), len(want))
		}
	}

	gotMembers, err := c.Members(fix.HeroObjectID)
	if err != nil || len(gotMembers) != 2000 {
		t.Fatalf("Members(hero) = %d %v", len(gotMembers), err)
	}
	rows, err := c.db.Query("SELECT path, offset, packed, size, sha256, mode FROM members WHERE object_id=? ORDER BY offset", fix.HeroObjectID)
	if err != nil {
		t.Fatal(err)
	}
	var wantMembers []Member
	for rows.Next() {
		var m Member
		if err := rows.Scan(&m.Path, &m.Offset, &m.Packed, &m.Size, &m.SHA256, &m.Mode); err != nil {
			t.Fatal(err)
		}
		wantMembers = append(wantMembers, m)
	}
	rows.Close()
	if !reflect.DeepEqual(gotMembers, wantMembers) {
		t.Fatalf("Members(hero) differs from reference query")
	}

	for _, p := range append(fix.ExactPaths[:min(15, len(fix.ExactPaths))], "missing/exact/path.txt", "") {
		for _, lim := range []int{0, 1, 10, 100} {
			got, err := c.MembersByPath(p, lim)
			if err != nil {
				t.Fatalf("MembersByPath(%q, %d): %v", p, lim, err)
			}
			var want []MemberMatch
			if p == "" || lim == 0 {
				want = []MemberMatch{}
			} else {
				want = refFindMembers(t, c.db, "m.path = ?", "m.object_id, m.path", lim, p)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("MembersByPath(%q, %d): got %d want %d", p, lim, len(got), len(want))
			}
		}
	}

	subCases := append(append([]string(nil), fix.Substrings...),
		"", "a", ".p", "mp4", "GLOBALSHADERCACHE", "globalshadercache",
		"week04/lecture-07-dynamic-programming/slides-special-exact.pdf",
	)
	for _, sub := range subCases {
		for _, lim := range []int{0, 1, 10, 100} {
			got, err := c.FindMembers(sub, lim)
			if err != nil {
				t.Fatalf("FindMembers(%q, %d): %v", sub, lim, err)
			}
			var want []MemberMatch
			if sub == "" || lim == 0 {
				want = []MemberMatch{}
			} else {
				pat := "%" + likePrefix(sub) + "%"
				want = refFindMembers(t, c.db, "m.path LIKE ? ESCAPE '\\'", "m.rowid", lim, pat)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("FindMembers(%q, %d): got %d rows, want %d rows", sub, lim, len(got), len(want))
			}
		}
	}

	gotStats, err := c.Stats()
	if err != nil {
		t.Fatal(err)
	}
	sRows, err := c.db.Query("SELECT kind, namespace, COUNT(*), COALESCE(SUM(packed),0), COALESCE(SUM(unpacked),0), COALESCE(SUM(file_count),0) FROM objects GROUP BY kind, namespace ORDER BY kind, namespace")
	if err != nil {
		t.Fatal(err)
	}
	wantGroups := []Group{}
	for sRows.Next() {
		var g Group
		if err := sRows.Scan(&g.Kind, &g.Namespace, &g.Objects, &g.Packed, &g.Unpacked, &g.Files); err != nil {
			t.Fatal(err)
		}
		wantGroups = append(wantGroups, g)
	}
	sRows.Close()
	if !reflect.DeepEqual(gotStats.Namespaces, wantGroups) {
		t.Fatalf("Stats namespaces mismatch")
	}
	if gotStats.SegmentsApplied != fix.SegmentCount {
		t.Fatalf("SegmentsApplied = %d, want %d", gotStats.SegmentsApplied, fix.SegmentCount)
	}
	if gotStats.Items["match"]+gotStats.Items["lecture"]+gotStats.Items["checkpoint"] != 100 {
		t.Fatalf("Items = %+v", gotStats.Items)
	}
}

func TestHostileNamesAndFTSQueries(t *testing.T) {
	c, err := Open(filepath.Join(t.TempDir(), "hostile.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	rec := Record{
		Op:            "object",
		ID:            "hostile000000001",
		Kind:          "payload",
		Namespace:     "weird/ns",
		Name:          `odd"name'with;sql--and*fts^:()+{}`,
		RemotePath:    "_sealed/ho/hostile.cold",
		SHA256:        strings.Repeat("ab", 32),
		ContentSHA256: strings.Repeat("cd", 32),
		Packed:        100,
		Unpacked:      200,
		FileCount:     5,
		CreatedAt:     "2026-12-16T00:00:00.000000+00:00",
		Host:          "box",
		Owner:         "owner",
		Purpose:       `escaped "quotes" AND OR NOT NEAR(a b, 1) café 日本語`,
		ContentType:   "directory",
		Tags:          []string{`tag"quote`, `back\slash`, "normal"},
		Meta:          json.RawMessage(`{"note":"line1\nline2 \"quoted\"","fridge":{"wrapped_key":"SECRET_WRAPPED_KEY_999"}}`),
		Members: []Member{
			{Path: `dir/100%_match\literal.txt`, Offset: 0, Packed: 10, Size: 20, SHA256: strings.Repeat("11", 32), Mode: "sealed"},
			{Path: `dir/quotes"and'single/file(1)[2]{3}*^:+-!?.bin`, Offset: 10, Packed: 10, Size: 20, SHA256: strings.Repeat("22", 32), Mode: "sealed"},
			{Path: `unicode/café/日本語/файл_🚀.txt`, Offset: 20, Packed: 10, Size: 20, SHA256: strings.Repeat("33", 32), Mode: "sealed"},
			{Path: `rtl/HOSTILE<script>` + "\u202e" + `evil.html`, Offset: 30, Packed: 10, Size: 20, SHA256: strings.Repeat("44", 32), Mode: "sealed"},
			{Path: `sql/'; DROP TABLE objects; --/data.dat`, Offset: 40, Packed: 10, Size: 20, SHA256: strings.Repeat("55", 32), Mode: "sealed"},
		},
	}
	if err := c.ApplySegment("hostile.jsonl", []Record{rec}); err != nil {
		t.Fatal(err)
	}

	if got, err := c.Find("SECRET_WRAPPED_KEY_999", 10); err != nil || len(got) != 0 {
		t.Fatalf("wrapped_key leaked into objects_fts: %+v %v", got, err)
	}
	if got, err := c.Find("quoted", 10); err != nil || len(got) != 1 || got[0].ID != rec.ID {
		t.Fatalf("escaped meta text not indexed: %+v %v", got, err)
	}
	if got, err := c.Find(`tag"quote`, 10); err != nil || len(got) != 1 {
		t.Fatalf("escaped tag not found: %+v %v", got, err)
	}
	if got, err := c.Object(rec.ID); err != nil || got == nil || len(got.Tags) != 3 || got.Tags[0] != `tag"quote` || got.Tags[1] != `back\slash` {
		t.Fatalf("escaped tags roundtrip failed: %+v %v", got, err)
	}

	hostileQueries := []string{
		"",
		"   ",
		`"`,
		`""`,
		`"""`,
		`""""`,
		`'`,
		`'; DROP TABLE objects; --`,
		`") OR 1=1; DROP TABLE members; --`,
		`AND`,
		`OR`,
		`NOT`,
		`NEAR`,
		`NEAR(foo bar, 2)`,
		`name:foo`,
		`path:bar`,
		`*`,
		`***`,
		`^start`,
		`+a -b`,
		`((((((`,
		`{}[]()`,
		`%`,
		`%%`,
		`%%%`,
		`_`,
		`___`,
		`\`,
		`\\\`,
		"foo\x00bar",
		"\x00",
		"ab\x00cd",
		"HOSTILE<script>\u202e",
		strings.Repeat("abcdefghij/", 1000),
		strings.Repeat(`"`, 500),
	}
	for _, q := range hostileQueries {
		if _, err := c.Find(q, 10); err != nil {
			t.Fatalf("Find(%q) returned error: %v", q, err)
		}
		if _, err := c.FindMembers(q, 10); err != nil {
			t.Fatalf("FindMembers(%q) returned error: %v", q, err)
		}
		if _, err := c.MembersByPath(q, 10); err != nil {
			t.Fatalf("MembersByPath(%q) returned error: %v", q, err)
		}
		if _, err := c.List(q); err != nil {
			t.Fatalf("List(%q) returned error: %v", q, err)
		}
		if _, err := c.Object(q); err != nil {
			t.Fatalf("Object(%q) returned error: %v", q, err)
		}
	}

	for _, tc := range []struct {
		query string
		want  int
	}{
		{`100%_match\literal`, 1},
		{`%`, 1},
		{`_`, 2},
		{`quotes"and'single`, 1},
		{`(1)[2]{3}*^:+-!?`, 1},
		{`日本語`, 1},
		{`файл_🚀`, 1},
		{`DROP TABLE objects`, 1},
		{`%%%`, 0},
	} {
		got, err := c.FindMembers(tc.query, 20)
		if err != nil {
			t.Fatalf("FindMembers(%q): %v", tc.query, err)
		}
		if len(got) != tc.want {
			t.Fatalf("FindMembers(%q) = %d rows (%+v), want %d", tc.query, len(got), got, tc.want)
		}
	}

	stats, err := c.Stats()
	if err != nil || len(stats.Namespaces) != 1 || stats.Namespaces[0].Objects != 1 {
		t.Fatalf("table corrupted after hostile queries: %+v %v", stats, err)
	}
}

func createLegacyColdDB(t *testing.T, path string, misalignFTS bool) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+"?_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(baseSchema); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 5; i++ {
		id := fmt.Sprintf("%016x", i)
		sha := fmt.Sprintf("%064x", i)
		csha := fmt.Sprintf("%064x", i+1000)
		if _, err := db.Exec("INSERT INTO objects("+objectColumns+") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
			id, "payload", "games/legacy", fmt.Sprintf("old-%d", i), fmt.Sprintf("_sealed/00/%s.cold", sha),
			sha, csha, 100*i, 200*i, 2, fmt.Sprintf("2026-01-0%dT00:00:00+00:00", i),
			"oldhost", "owner", fmt.Sprintf("legacy object %d inferno", i), nil, nil, nil,
			"directory", `["cited"]`, `{"map":"inferno"}`, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec("INSERT INTO members VALUES(?,?,?,?,?,?,?)", id, fmt.Sprintf("maps/level_%d/intro.pak", i), 0, 50, 100, sha, "plain"); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec("INSERT INTO members VALUES(?,?,?,?,?,?,?)", id, fmt.Sprintf("maps/level_%d/boss_theme.ogg", i), 50, 50, 100, sha, "plain"); err != nil {
			t.Fatal(err)
		}
		ftsRowID := int64(i)
		if misalignFTS {
			ftsRowID = int64(i + 100)
		}
		if _, err := db.Exec("INSERT INTO objects_fts(rowid, id, name, purpose, tags, meta_text) VALUES(?,?,?,?,?,?)",
			ftsRowID, id, fmt.Sprintf("old-%d", i), fmt.Sprintf("legacy object %d inferno", i), "cited", "inferno"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec("INSERT INTO segments VALUES('legacy-seg-1.jsonl')"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO state VALUES('last_sync', '\"2026-01-05T00:00:00Z\"')"); err != nil {
		t.Fatal(err)
	}
}

func TestUpgradeLegacyCatalogInPlace(t *testing.T) {
	for _, misalign := range []bool{false, true} {
		t.Run(fmt.Sprintf("misalign_%v", misalign), func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "legacy.sqlite")
			createLegacyColdDB(t, p, misalign)

			c, err := Open(p)
			if err != nil {
				t.Fatal(err)
			}
			var ver int
			if err := c.db.QueryRow("PRAGMA user_version").Scan(&ver); err != nil || ver != schemaVersion {
				t.Fatalf("user_version = %d %v, want %d", ver, err, schemaVersion)
			}
			found, err := c.Find("inferno", 10)
			if err != nil || len(found) != 5 {
				t.Fatalf("Find after upgrade = %d %v", len(found), err)
			}
			sub, err := c.FindMembers("boss_theme", 10)
			if err != nil || len(sub) != 5 {
				t.Fatalf("FindMembers after upgrade = %d %v", len(sub), err)
			}
			exact, err := c.MembersByPath("maps/level_3/boss_theme.ogg", 10)
			if err != nil || len(exact) != 1 || exact[0].Name != "old-3" {
				t.Fatalf("MembersByPath after upgrade = %+v %v", exact, err)
			}
			stats, err := c.Stats()
			if err != nil || len(stats.Namespaces) != 1 || stats.Namespaces[0].Objects != 5 || stats.Namespaces[0].Files != 10 {
				t.Fatalf("Stats after upgrade = %+v %v", stats, err)
			}
			var lastSync string
			if ok, err := c.State("last_sync", &lastSync); err != nil || !ok || lastSync != "2026-01-05T00:00:00Z" {
				t.Fatalf("state lost during upgrade: %v %q %v", ok, lastSync, err)
			}

			newRec := Record{
				Op: "object", ID: "0000000000000006", Kind: "payload", Namespace: "games/legacy", Name: "new-6",
				RemotePath: "_sealed/00/new6.cold", SHA256: strings.Repeat("66", 32), ContentSHA256: strings.Repeat("77", 32),
				Packed: 600, Unpacked: 1200, FileCount: 1, CreatedAt: "2026-01-06T00:00:00+00:00",
				Host: "newhost", Owner: "owner", Purpose: "added after upgrade", ContentType: "directory",
				Tags: []string{"cited"}, Meta: json.RawMessage(`{}`),
				Members: []Member{{Path: "maps/level_6/boss_theme.ogg", Offset: 0, Packed: 600, Size: 1200, SHA256: strings.Repeat("88", 32), Mode: "sealed"}},
			}
			if err := c.ApplySegment("seg-2.jsonl", []Record{newRec}); err != nil {
				t.Fatal(err)
			}
			sub2, err := c.FindMembers("boss_theme", 10)
			if err != nil || len(sub2) != 6 {
				t.Fatalf("FindMembers after post-upgrade ApplySegment = %d %v", len(sub2), err)
			}
			stats2, err := c.Stats()
			if err != nil || stats2.Namespaces[0].Objects != 6 || stats2.Namespaces[0].Files != 11 || stats2.SegmentsApplied != 2 {
				t.Fatalf("Stats after post-upgrade ApplySegment = %+v %v", stats2, err)
			}
			c.Close()

			c2, err := Open(p)
			if err != nil {
				t.Fatal(err)
			}
			defer c2.Close()
			if sub3, err := c2.FindMembers("level_6/boss", 10); err != nil || len(sub3) != 1 {
				t.Fatalf("FindMembers after reopen = %+v %v", sub3, err)
			}
		})
	}
}

func TestReplaceFromSnapshotLegacyAndModern(t *testing.T) {
	dir := t.TempDir()
	legacySnap := filepath.Join(dir, "legacy-snap.sqlite")
	createLegacyColdDB(t, legacySnap, true)

	targetPath := filepath.Join(dir, "local.sqlite")
	local, err := Open(targetPath)
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	if err := local.SetState("local_marker", "keep-me"); err != nil {
		t.Fatal(err)
	}

	replaced, err := local.ReplaceFromSnapshot(legacySnap)
	if err != nil || !replaced {
		t.Fatalf("ReplaceFromSnapshot(legacy) = %v %v", replaced, err)
	}
	var marker string
	if ok, err := local.State("local_marker", &marker); err != nil || !ok || marker != "keep-me" {
		t.Fatalf("state not preserved: %v %q %v", ok, marker, err)
	}
	if m, err := local.FindMembers("boss_theme", 10); err != nil || len(m) != 5 {
		t.Fatalf("FindMembers after legacy snapshot = %d %v", len(m), err)
	}
	if f, err := local.Find("inferno", 10); err != nil || len(f) != 5 {
		t.Fatalf("Find after legacy snapshot = %d %v", len(f), err)
	}

	replacedAgain, err := local.ReplaceFromSnapshot(legacySnap)
	if err != nil || replacedAgain {
		t.Fatalf("ReplaceFromSnapshot(same) = %v %v, want false", replacedAgain, err)
	}

	modernSnap := filepath.Join(dir, "modern-snap.sqlite")
	ms, err := Open(modernSnap)
	if err != nil {
		t.Fatal(err)
	}
	recs := makeBatchSegmentRecords(77, 25, 4)
	if err := ms.ApplySegment("legacy-seg-1.jsonl", recs[:10]); err != nil {
		t.Fatal(err)
	}
	if err := ms.ApplySegment("modern-seg-2.jsonl", recs[10:]); err != nil {
		t.Fatal(err)
	}
	_, _ = ms.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	ms.Close()

	replacedModern, err := local.ReplaceFromSnapshot(modernSnap)
	if err != nil || !replacedModern {
		t.Fatalf("ReplaceFromSnapshot(modern) = %v %v", replacedModern, err)
	}
	if ok, err := local.State("local_marker", &marker); err != nil || !ok || marker != "keep-me" {
		t.Fatalf("state not preserved on modern snapshot: %v %q %v", ok, marker, err)
	}
	if stats, err := local.Stats(); err != nil || stats.SegmentsApplied != 2 {
		t.Fatalf("stats after modern snapshot = %+v %v", stats, err)
	}

	extra := makeBatchSegmentRecords(88, 1, 1)
	if err := local.ApplySegment("local-only-seg.jsonl", extra); err != nil {
		t.Fatal(err)
	}
	replacedDiverged, err := local.ReplaceFromSnapshot(modernSnap)
	if err != nil || replacedDiverged {
		t.Fatalf("ReplaceFromSnapshot(diverged) = %v %v, want false", replacedDiverged, err)
	}
}

func TestApplySegmentIdempotencyDuplicatesAndErrors(t *testing.T) {
	c, err := Open(filepath.Join(t.TempDir(), "idem.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	recs := makeBatchSegmentRecords(123, 20, 2)
	withDup := append(append([]Record(nil), recs...), recs[0], recs[19])
	encoded, err := EncodeSegment(withDup)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := ParseSegment(encoded)
	if err != nil || len(parsed) != len(withDup) {
		t.Fatalf("ParseSegment = %d %v", len(parsed), err)
	}

	if err := c.ApplySegment("seg-1.jsonl", parsed); err != nil {
		t.Fatal(err)
	}
	if err := c.ApplySegment("seg-1.jsonl", parsed); err != nil {
		t.Fatal(err)
	}
	stats, err := c.Stats()
	if err != nil {
		t.Fatal(err)
	}
	var totalObj, totalFiles int64
	for _, g := range stats.Namespaces {
		totalObj += g.Objects
		totalFiles += g.Files
	}
	if totalObj != 20 || totalFiles != 40 || stats.SegmentsApplied != 1 {
		t.Fatalf("duplicate accounting wrong: obj=%d files=%d segs=%d", totalObj, totalFiles, stats.SegmentsApplied)
	}

	if err := c.ApplySegment("seg-2.jsonl", []Record{recs[0]}); err != nil {
		t.Fatal(err)
	}
	stats2, err := c.Stats()
	if err != nil {
		t.Fatal(err)
	}
	totalObj = 0
	for _, g := range stats2.Namespaces {
		totalObj += g.Objects
	}
	if totalObj != 20 || stats2.SegmentsApplied != 2 {
		t.Fatalf("cross-segment duplicate counted: obj=%d segs=%d", totalObj, stats2.SegmentsApplied)
	}

	for _, bad := range [][]Record{
		{{Op: "bogus"}},
		{{Op: "object", ID: "", Kind: "payload"}},
		{{Op: "object", ID: "badmeta000000001", Kind: "payload", RemotePath: "x", SHA256: "y", Meta: json.RawMessage(`{bad`)}},
		{{Op: "item", ObjectID: "", Kind: "k"}},
		{{Op: "delete", ID: ""}},
	} {
		if err := c.ApplySegment("bad.jsonl", bad); !errors.Is(err, ErrBadSegment) {
			t.Fatalf("bad segment %+v: got %v, want ErrBadSegment", bad, err)
		}
	}
	if _, err := ParseSegment([]byte("{not json\n")); !errors.Is(err, ErrBadSegment) {
		t.Fatalf("ParseSegment bad json: %v", err)
	}
}

func TestApplySegmentDeleteRemovesRowsAndUpdatesStats(t *testing.T) {
	c, err := Open(filepath.Join(t.TempDir(), "del.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	recs := makeBatchSegmentRecords(321, 2, 2)
	del := expiryRecord(&recs[0])
	if err := c.ApplySegment("add.jsonl", recs); err != nil {
		t.Fatal(err)
	}
	if err := c.ApplySegment("del-1.jsonl", []Record{del}); err != nil {
		t.Fatal(err)
	}
	// Deleting an already-deleted ID is an idempotent no-op.
	if err := c.ApplySegment("del-2.jsonl", []Record{del}); err != nil {
		t.Fatal(err)
	}
	if got, err := c.Object(recs[0].ID); err != nil || got != nil {
		t.Fatalf("deleted object still present: %+v %v", got, err)
	}
	if mems, err := c.Members(recs[0].ID); err != nil || len(mems) != 0 {
		t.Fatalf("deleted object members still present: %d %v", len(mems), err)
	}
	if got, err := c.Object(recs[1].ID); err != nil || got == nil {
		t.Fatalf("surviving object missing: %+v %v", got, err)
	}
	stats, err := c.Stats()
	if err != nil {
		t.Fatal(err)
	}
	var totalObj int64
	for _, g := range stats.Namespaces {
		totalObj += g.Objects
	}
	if totalObj != 1 {
		t.Fatalf("total objects after delete = %d, want 1", totalObj)
	}
}
