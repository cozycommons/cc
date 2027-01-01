package node

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/catalog"
)

func TestObjectReportsCarryTheirKeyOnlyWhenSealed(t *testing.T) {
	plain := catalog.Object{Name: "Halo CE (2001)", SHA256: "a", ContentSHA256: "b", Unpacked: 10, Packed: 7, Meta: json.RawMessage(`{}`)}
	r, err := BuildObjectReport(plain, "a")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(r)
	var doc map[string]any
	json.Unmarshal(raw, &doc)
	if _, has := doc["wrapped_key"]; has || r.Class != "cited" || r.SHA256 != "b" || r.Label != "halo-ce-2001" || r.Size != 10 {
		t.Fatalf("plain report %s", raw)
	}
	sealed := plain
	sealed.Meta = json.RawMessage(`{"fridge":{"class":"irreplaceable","wrapped_key":"YWdl"}}`)
	r, err = BuildObjectReport(sealed, "a")
	if err != nil || r.WrappedKey == nil || *r.WrappedKey != "YWdl" || r.Class != "irreplaceable" {
		t.Fatalf("sealed report %+v %v", r, err)
	}
	if _, err := BuildObjectReport(plain, "c"); !errors.Is(err, ErrArchiveMismatch) {
		t.Fatalf("mismatch %v", err)
	}
}
