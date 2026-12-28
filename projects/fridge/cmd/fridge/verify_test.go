package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVerifyCLI(t *testing.T) {
	isolate(t)
	freezerRoot := t.TempDir()
	t.Setenv("FRIDGE_FREEZER", freezerRoot)
	if _, code, raw := runCLI(t, "key", "init"); code != 0 {
		t.Fatalf("key init: %d %s", code, raw)
	}

	// Empty catalog succeeds with 0 checked and empty results array.
	doc, code, raw := runCLI(t, "verify")
	if code != 0 || doc["checked"].(float64) != 0 || doc["ok"].(float64) != 0 || doc["failed"].(float64) != 0 || doc["full"] != false {
		t.Fatalf("empty verify: %d %s", code, raw)
	}
	if results, ok := doc["results"].([]any); !ok || len(results) != 0 {
		t.Fatalf("empty results should be [], got %s", raw)
	}

	// Freeze two archives and put one sealed table part.
	src1 := filepath.Join(t.TempDir(), "alpha")
	os.MkdirAll(src1, 0o755)
	os.WriteFile(filepath.Join(src1, "a.txt"), bytes.Repeat([]byte("alpha line\n"), 500), 0o644)
	os.WriteFile(filepath.Join(src1, "b.bin"), bytes.Repeat([]byte{0x42}, 128<<10), 0o644)
	f1, code, raw := runCLI(t, "freeze", src1, "--ns", "games/test", "--name", "alpha", "--block-size", "64KiB")
	if code != 0 {
		t.Fatalf("freeze 1: %d %s", code, raw)
	}

	for _, flags := range [][]string{{"--chunk-profile", "tiny"}, {"--chunk-profile", "video", "--block-size", "64KiB"}} {
		args := append([]string{"freeze", src1, "--ns", "games/test", "--name", "bad"}, flags...)
		if _, code, raw := runCLI(t, args...); code != 64 || !strings.Contains(raw, "bad_chunk_profile") {
			t.Fatalf("%v: %d %s", flags, code, raw)
		}
	}

	src2 := filepath.Join(t.TempDir(), "beta.txt")
	os.WriteFile(src2, []byte("beta content"), 0o644)
	f2, code, raw := runCLI(t, "freeze", src2, "--ns", "games/test", "--name", "beta")
	if code != 0 {
		t.Fatalf("freeze 2: %d %s", code, raw)
	}

	tblSrc := filepath.Join(t.TempDir(), "rows.jsonl")
	os.WriteFile(tblSrc, []byte("{\"step\":1,\"reward\":2.5}\n{\"step\":2,\"reward\":3.5}\n"), 0o644)
	tp, code, raw := runCLI(t, "table", "put", tblSrc, "--table", "rl/scores", "--partition", "2026-12", "--name", "part-1")
	if code != 0 {
		t.Fatalf("table put: %d %s", code, raw)
	}

	// Fast verify all 3 objects.
	doc, code, raw = runCLI(t, "verify")
	if code != 0 || doc["checked"].(float64) != 3 || doc["ok"].(float64) != 3 || doc["failed"].(float64) != 0 || doc["full"] != false {
		t.Fatalf("verify all fast: %d %s", code, raw)
	}

	// Fast verify with --limit 2.
	doc, code, raw = runCLI(t, "verify", "--limit", "2")
	if code != 0 || doc["checked"].(float64) != 2 || doc["ok"].(float64) != 2 || doc["failed"].(float64) != 0 {
		t.Fatalf("verify --limit 2: %d %s", code, raw)
	}

	// Full verify all 3 objects (2 sealed archives + 1 sealed table part).
	doc, code, raw = runCLI(t, "verify", "--full")
	if code != 0 || doc["checked"].(float64) != 3 || doc["ok"].(float64) != 3 || doc["failed"].(float64) != 0 || doc["full"] != true {
		t.Fatalf("verify all full: %d %s", code, raw)
	}

	// Full verify single REF.
	doc, code, raw = runCLI(t, "verify", "games/test/alpha", "--full")
	if code != 0 || doc["checked"].(float64) != 1 || doc["ok"].(float64) != 1 {
		t.Fatalf("verify ref full: %d %s", code, raw)
	}
	item := doc["results"].([]any)[0].(map[string]any)
	if item["id"] != f1["id"] || item["namespace"] != "games/test" || item["name"] != "alpha" || item["ok"] != true || item["members_verified"].(float64) != 2 || item["error_code"] != nil {
		t.Fatalf("single item = %v", item)
	}

	// Corrupt a block inside alpha's remote archive.
	alphaPath := filepath.Join(freezerRoot, filepath.FromSlash(f1["remote_path"].(string)))
	origAlpha, err := os.ReadFile(alphaPath)
	if err != nil {
		t.Fatal(err)
	}
	badAlpha := bytes.Clone(origAlpha)
	badAlpha[len(badAlpha)/2] ^= 0x01
	if err := os.WriteFile(alphaPath, badAlpha, 0o644); err != nil {
		t.Fatal(err)
	}

	doc, code, raw = runCLI(t, "verify", "--full")
	if code == 0 || doc["checked"].(float64) != 3 || doc["ok"].(float64) != 2 || doc["failed"].(float64) != 1 {
		t.Fatalf("verify --full with 1 corrupt: %d %s", code, raw)
	}
	foundFailed := false
	for _, entry := range doc["results"].([]any) {
		m := entry.(map[string]any)
		if m["id"] == f1["id"] {
			foundFailed = true
			if m["ok"] != false || m["error_code"] != "integrity" {
				t.Fatalf("corrupt item = %v", m)
			}
		} else if m["ok"] != true {
			t.Fatalf("healthy item failed: %v", m)
		}
	}
	if !foundFailed {
		t.Fatalf("missing alpha in results: %s", raw)
	}
	os.WriteFile(alphaPath, origAlpha, 0o644)

	// Corrupt sealed table part.
	partPath := filepath.Join(freezerRoot, filepath.FromSlash(tp["remote_path"].(string)))
	origPart, _ := os.ReadFile(partPath)
	badPart := bytes.Clone(origPart)
	badPart[len(badPart)-1] ^= 0x01
	os.WriteFile(partPath, badPart, 0o644)
	doc, code, raw = runCLI(t, "verify", tp["id"].(string), "--full")
	if code == 0 || doc["failed"].(float64) != 1 || doc["results"].([]any)[0].(map[string]any)["error_code"] != "integrity" {
		t.Fatalf("corrupt table part: %d %s", code, raw)
	}
	os.WriteFile(partPath, origPart, 0o644)

	// Delete beta's remote file -> not_found.
	betaPath := filepath.Join(freezerRoot, filepath.FromSlash(f2["remote_path"].(string)))
	os.Remove(betaPath)
	doc, code, raw = runCLI(t, "verify", "games/test/beta")
	if code == 0 || doc["failed"].(float64) != 1 || doc["results"].([]any)[0].(map[string]any)["error_code"] != "not_found" {
		t.Fatalf("missing beta: %d %s", code, raw)
	}

	// Unknown REF returns exit 2 not_found.
	doc, code, raw = runCLI(t, "verify", "games/test/nope")
	if code != 2 || doc["error"].(map[string]any)["code"] != "not_found" {
		t.Fatalf("unknown ref: %d %s", code, raw)
	}

	// Usage errors return exit 64.
	for _, bad := range [][]string{
		{"verify", "--limit", "0"},
		{"verify", "--limit", "-3"},
		{"verify", "--limit", "abc"},
		{"verify", "--bogus"},
		{"verify", "--full=maybe"},
		{"verify", "ref1", "ref2"},
	} {
		if _, code, raw := runCLI(t, bad...); code != 64 {
			t.Fatalf("%v: exit %d %s", bad, code, raw)
		}
	}
}

func TestVerifyCLIColdFreezer(t *testing.T) {
	isolate(t)
	t.Setenv("FRIDGE_FREEZER", filepath.Join("..", "..", "testdata", "coldfreezer"))
	t.Setenv("FRIDGE_IDENTITY", filepath.Join("..", "..", "testdata", "cold", "TEST-ONLY-identity.txt"))

	if _, code, raw := runCLI(t, "sync"); code != 0 {
		t.Fatalf("sync coldfreezer: %d %s", code, raw)
	}
	doc, code, raw := runCLI(t, "verify")
	if code != 0 || doc["checked"].(float64) != 4 || doc["ok"].(float64) != 4 || doc["failed"].(float64) != 0 {
		t.Fatalf("verify coldfreezer fast: %d %s", code, raw)
	}
	doc, code, raw = runCLI(t, "verify", "--full")
	if code != 0 || doc["checked"].(float64) != 4 || doc["ok"].(float64) != 4 || doc["failed"].(float64) != 0 || doc["full"] != true {
		t.Fatalf("verify coldfreezer full: %d %s", code, raw)
	}
}
