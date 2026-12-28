package catalog

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/archive"
)

func blockRecord(t *testing.T, id, sha string) Record {
	t.Helper()
	members := []Member{
		{Path: "a.bin", Offset: 100, Packed: 4 + 40 + 4 + 30, Size: 1500, SHA256: strings.Repeat("a", 64), Mode: "sealed-zstd"},
		{Path: "b", Offset: 178, Packed: 4 + 20, Size: 0, SHA256: strings.Repeat("b", 64), Mode: "sealed-zstd"},
	}
	layouts := []archive.Layout{
		{Path: "a.bin", Lens: []uint32{40, 30}, SealedSHA256: strings.Repeat("c", 64)},
		{Path: "b", Lens: []uint32{20}, SealedSHA256: strings.Repeat("d", 64)},
	}
	meta, err := json.Marshal(map[string]any{"fridge": map[string]any{"class": "cited", "blocks": NewBlocksMeta(1024, layouts)}})
	if err != nil {
		t.Fatal(err)
	}
	return Record{Op: "object", ID: id, Kind: "payload", Namespace: "n", Name: "x", RemotePath: "_sealed/" + sha + ".cold", SHA256: sha, Meta: meta, Members: members}
}

func checkLayouts(t *testing.T, c *Catalog, id string) {
	t.Helper()
	got, err := c.Layouts(id)
	if err != nil {
		t.Fatal(err)
	}
	a := got["a.bin"]
	if len(got) != 2 || a.Block != 1024 || a.Offset != 100 || a.Size != 1500 || !slices.Equal(a.Lens, []uint32{40, 30}) || a.SealedSHA256 != strings.Repeat("c", 64) {
		t.Fatalf("layouts = %+v", got)
	}
	if err := a.Check(); err != nil {
		t.Fatal(err)
	}
	single, ok, err := c.Layout(id, "a.bin")
	if err != nil || !ok || single.Block != a.Block || single.Offset != a.Offset || single.Size != a.Size || !slices.Equal(single.Lens, a.Lens) || single.SealedSHA256 != a.SealedSHA256 {
		t.Fatalf("Layout(a.bin) = %+v, %v, %v", single, ok, err)
	}
	if _, ok, err := c.Layout(id, "missing.bin"); err != nil || ok {
		t.Fatalf("Layout(missing.bin) = %v, %v", ok, err)
	}
}

func TestBlocksSurviveSegmentsAndColdSnapshots(t *testing.T) {
	dir := t.TempDir()
	c, err := Open(filepath.Join(dir, "a.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	sha := strings.Repeat("e", 64)
	if err := c.ApplySegment("s1.jsonl", []Record{blockRecord(t, "e1", sha)}); err != nil {
		t.Fatal(err)
	}
	checkLayouts(t, c, "e1")
	if found, err := c.Find(strings.Repeat("c", 64), 5); err != nil || len(found) != 0 {
		t.Fatalf("block metadata leaked into search: %v %v", found, err)
	}

	snap := filepath.Join(dir, "snap.sqlite")
	if _, err := c.db.Exec("VACUUM INTO ?", snap); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(snap))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("DROP TABLE member_blocks"); err != nil {
		t.Fatal(err)
	}
	db.Close()

	fresh, err := Open(filepath.Join(dir, "b.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if replaced, err := fresh.ReplaceFromSnapshot(snap); err != nil || !replaced {
		t.Fatalf("replace = %v, %v", replaced, err)
	}
	checkLayouts(t, fresh, "e1")
}

func TestSegmentsCannotRedefineObjects(t *testing.T) {
	c, err := Open(filepath.Join(t.TempDir(), "c.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	r := blockRecord(t, "f1", strings.Repeat("f", 64))
	if err := c.ApplySegment("s1.jsonl", []Record{r}); err != nil {
		t.Fatal(err)
	}
	if err := c.ApplySegment("s2.jsonl", []Record{r}); err != nil {
		t.Fatalf("identical replay: %v", err)
	}
	forged := r
	forged.SHA256 = strings.Repeat("0", 64)
	if err := c.ApplySegment("s3.jsonl", []Record{forged}); !errors.Is(err, ErrBadSegment) {
		t.Fatalf("redefinition: %v", err)
	}
	applied, _ := c.AppliedSegments()
	if applied["s3.jsonl"] {
		t.Fatal("rejected segment marked applied")
	}
	bad := blockRecord(t, "f2", strings.Repeat("9", 64))
	bad.Members[0].Packed++
	if err := c.ApplySegment("s4.jsonl", []Record{bad}); !errors.Is(err, ErrBadSegment) {
		t.Fatalf("inconsistent layout: %v", err)
	}
	if o, _ := c.Object("f2"); o != nil {
		t.Fatal("inconsistent object applied")
	}
}

func variableRecord(t *testing.T, id, sha string) Record {
	t.Helper()
	r := blockRecord(t, id, sha)
	layouts := []archive.Layout{
		{Path: "a.bin", Runs: []archive.Run{{500, 1}, {1000, 1}}, Lens: []uint32{40, 30}, SealedSHA256: strings.Repeat("c", 64)},
		{Path: "b", Lens: []uint32{20}, SealedSHA256: strings.Repeat("d", 64)},
	}
	var err error
	if r.Meta, err = json.Marshal(map[string]any{"fridge": map[string]any{"class": "cited", "blocks": NewBlocksMeta(1024, layouts)}}); err != nil {
		t.Fatal(err)
	}
	return r
}

func checkVariable(t *testing.T, c *Catalog, id string) {
	t.Helper()
	all, err := c.Layouts(id)
	if err != nil {
		t.Fatal(err)
	}
	one, ok, err := c.Layout(id, "a.bin")
	if err != nil || !ok {
		t.Fatalf("Layout = %v, %v", ok, err)
	}
	for _, l := range []archive.Layout{all["a.bin"], one} {
		if err := l.Check(); err != nil || !slices.Equal(l.Runs, []archive.Run{{500, 1}, {1000, 1}}) || l.BlockFor(500) != 1 {
			t.Fatalf("variable layout = %+v, %v", l, err)
		}
	}
	if all["b"].Runs != nil || all["b"].Check() != nil {
		t.Fatalf("fixed layout = %+v", all["b"])
	}
}

func TestVariableBlocksSurviveSnapshotsAndUpgrades(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.sqlite")
	c, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.ApplySegment("s1.jsonl", []Record{variableRecord(t, "e1", strings.Repeat("e", 64))}); err != nil {
		t.Fatal(err)
	}
	checkVariable(t, c, "e1")
	if found, err := c.Find("500", 5); err != nil || len(found) != 0 {
		t.Fatalf("block sizes leaked into search: %v %v", found, err)
	}

	snap := filepath.Join(dir, "snap.sqlite")
	if _, err := c.db.Exec("VACUUM INTO ?", snap); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(snap))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("DROP TABLE member_blocks; DROP TABLE member_runs"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	fresh, err := Open(filepath.Join(dir, "b.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if replaced, err := fresh.ReplaceFromSnapshot(snap); err != nil || !replaced {
		t.Fatalf("replace = %v, %v", replaced, err)
	}
	checkVariable(t, fresh, "e1")

	// What an older client leaves behind: the segment applied, the variable layout skipped.
	var shared int
	if err := c.db.QueryRow("SELECT COUNT(*) FROM member_blocks WHERE path='a.bin'").Scan(&shared); err != nil || shared != 0 {
		t.Fatalf("older clients would read %d variable layouts, %v", shared, err)
	}
	if _, err := c.db.Exec("DROP TABLE member_runs"); err != nil {
		t.Fatal(err)
	}
	c.Close()
	if c, err = Open(path); err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	checkVariable(t, c, "e1")
}

func TestOlderClientsSeeNoLayoutTheyWouldReject(t *testing.T) {
	r := variableRecord(t, "e1", strings.Repeat("e", 64))
	var old struct {
		Fridge struct {
			Blocks struct {
				Block   int                     `json:"block"`
				Members map[string]BlocksMember `json:"members"`
			} `json:"blocks"`
		} `json:"fridge"`
	}
	if err := json.Unmarshal(r.Meta, &old); err != nil {
		t.Fatal(err)
	}
	if _, variable := old.Fridge.Blocks.Members["a.bin"]; variable || len(old.Fridge.Blocks.Members) != 1 {
		t.Fatalf("members = %v", old.Fridge.Blocks.Members)
	}
	if fixed := blockRecord(t, "e2", strings.Repeat("e", 64)); strings.Contains(string(fixed.Meta), "variable") {
		t.Fatalf("fixed blocks changed shape: %s", fixed.Meta)
	}
}

func TestBadVariableLayoutsRejectTheSegment(t *testing.T) {
	c, err := Open(filepath.Join(t.TempDir(), "c.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	good := string(variableRecord(t, "f1", strings.Repeat("f", 64)).Meta)
	for name, change := range map[string][2]string{
		"size":    {"[[500,1],[1000,1]]", "[[500,1],[999,1]]"},
		"count":   {"[[500,1],[1000,1]]", "[[500,3]]"},
		"huge":    {"[[500,1],[1000,1]]", "[[8388608,4294967295]]"},
		"none":    {"[[500,1],[1000,1]]", "[]"},
		"unknown": {`"variable":{"a.bin"`, `"variable":{"zz.bin"`},
		"both":    {`"variable":{"a.bin"`, `"variable":{"b"`},
	} {
		r := variableRecord(t, "f1", strings.Repeat("f", 64))
		if r.Meta = json.RawMessage(strings.Replace(good, change[0], change[1], 1)); string(r.Meta) == good {
			t.Fatalf("%s: nothing changed in %s", name, good)
		}
		if err := c.ApplySegment(name+".jsonl", []Record{r}); !errors.Is(err, ErrBadSegment) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

// applyAsOlderClient leaves what 0.4.0 leaves: the object with its whole meta, and no trace of the variable layouts.
func applyAsOlderClient(t *testing.T, c *Catalog, segment string, r Record) {
	t.Helper()
	meta := r.Meta
	var err error
	if r.Meta, err = json.Marshal(map[string]any{"fridge": map[string]any{"class": "cited", "blocks": NewBlocksMeta(1024, []archive.Layout{
		{Path: "b", Lens: []uint32{20}, SealedSHA256: strings.Repeat("d", 64)},
	})}}); err != nil {
		t.Fatal(err)
	}
	if err := c.ApplySegment(segment, []Record{r}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.db.Exec("UPDATE objects SET meta=? WHERE id=?", string(meta), r.ID); err != nil {
		t.Fatal(err)
	}
}

func reopen(t *testing.T, c *Catalog, path string) *Catalog {
	t.Helper()
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	next, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { next.Close() })
	return next
}

func checkNoVariable(t *testing.T, c *Catalog, id string) {
	t.Helper()
	if l, ok, err := c.Layout(id, "a.bin"); err != nil || ok {
		t.Fatalf("%s: bad layout kept: %+v, %v", id, l, err)
	}
	if l, ok, err := c.Layout(id, "b"); err != nil || !ok || l.Check() != nil {
		t.Fatalf("%s: fixed layout lost: %+v, %v, %v", id, l, ok, err)
	}
}

func TestBadVariableLayoutsFromOlderClientsDoNotBlockOpen(t *testing.T) {
	const runs = "[[500,1],[1000,1]]"
	good := string(variableRecord(t, "x", strings.Repeat("a", 64)).Meta)
	var parsed struct {
		Fridge struct {
			Blocks struct {
				Variable json.RawMessage `json:"variable"`
			} `json:"blocks"`
		} `json:"fridge"`
	}
	if err := json.Unmarshal([]byte(good), &parsed); err != nil {
		t.Fatal(err)
	}
	variable := string(parsed.Fridge.Blocks.Variable)
	bad := map[string][2]string{
		"size":      {runs, "[[500,1],[999,1]]"},
		"huge":      {runs, "[[8388608,4294967295]]"},
		"none":      {runs, "[]"},
		"runs-type": {runs, `"x"`},
		"unknown":   {`"variable":{"a.bin"`, `"variable":{"zz.bin"`},
		"both":      {`"variable":{"a.bin"`, `"variable":{"b"`},
		"map-type":  {variable, "[1]"},
		"null":      {variable, "null"},
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "a.sqlite")
	c, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	for name, change := range bad {
		r := variableRecord(t, name, strings.Repeat("f", 64))
		if r.Meta = json.RawMessage(strings.Replace(good, change[0], change[1], 1)); string(r.Meta) == good {
			t.Fatalf("%s: nothing changed in %s", name, good)
		}
		applyAsOlderClient(t, c, name+".jsonl", r)
	}
	// One bad member must not cost the others in its object their layouts.
	mixed := variableRecord(t, "mixed", strings.Repeat("e", 64))
	mixed.Meta = json.RawMessage(strings.Replace(good, `"variable":{`, `"variable":{"zz.bin":{"sha256":"","lens":"","runs":[[1,1]]},`, 1))
	applyAsOlderClient(t, c, "mixed.jsonl", mixed)

	check := func(c *Catalog) {
		t.Helper()
		checkVariable(t, c, "mixed")
		for name := range bad {
			checkNoVariable(t, c, name)
		}
	}
	for _, before := range []string{"DROP INDEX IF EXISTS objects_variable; DROP TABLE member_runs", ""} {
		if _, err := c.db.Exec(before); err != nil {
			t.Fatal(err)
		}
		c = reopen(t, c, path)
		check(c)
	}

	snap := filepath.Join(dir, "snap.sqlite")
	if _, err := c.db.Exec("VACUUM INTO ?", snap); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"swap", "sql"} {
		fresh, err := Open(filepath.Join(dir, name+".sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		defer fresh.Close()
		if name == "sql" {
			fresh.path = ""
		}
		if replaced, err := fresh.ReplaceFromSnapshot(snap); err != nil || !replaced {
			t.Fatalf("%s: replace = %v, %v", name, replaced, err)
		}
		check(fresh)
	}
}

func TestVariableLayoutsSyncedDuringARollbackAreBackfilled(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.sqlite")
	c, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.ApplySegment("s1.jsonl", []Record{variableRecord(t, "before", strings.Repeat("a", 64))}); err != nil {
		t.Fatal(err)
	}
	applyAsOlderClient(t, c, "s2.jsonl", variableRecord(t, "during", strings.Repeat("b", 64)))
	checkNoVariable(t, c, "during")

	c = reopen(t, c, path)
	checkVariable(t, c, "before")
	checkVariable(t, c, "during")

	rows, err := c.db.Query("EXPLAIN QUERY PLAN " + missingRunsSQL)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if all := strings.Join(plan, "\n"); !strings.Contains(all, "objects_variable") || !strings.Contains(all, "SEARCH r USING") {
		t.Fatalf("every open would read the whole catalog:\n%s", all)
	}
}
