package integration

import (
	"bytes"
	"os"
	"testing"

	"github.com/cozycommons/cc/projects/fridge/internal/freezer"
)

func TestVerifyEndToEndCorruptionAndTruncation(t *testing.T) {
	fx := newFixture(t)

	// Healthy fast and full verify from second machine beta.
	fast, err := fx.beta.Verify(ctx, freezer.VerifyOptions{})
	if err != nil || fast.Checked != 1 || fast.OK != 1 || fast.Failed != 0 {
		t.Fatalf("healthy fast = %+v, %v", fast, err)
	}
	full, err := fx.beta.Verify(ctx, freezer.VerifyOptions{Full: true})
	if err != nil || full.Checked != 1 || full.OK != 1 || full.Failed != 0 || full.Results[0].MembersVerified != len(fx.files) {
		t.Fatalf("healthy full = %+v, %v", full, err)
	}

	// Tampering in every region (key header, block prefix/tag, index, footer) fails full verify with integrity.
	for _, r := range fx.regions() {
		pos := (r.start + r.end) / 2
		bad := bytes.Clone(fx.good)
		bad[pos] ^= 0x01
		fx.put(t, bad)
		rep, err := fx.beta.Verify(ctx, freezer.VerifyOptions{Ref: fx.id, Full: true})
		fx.put(t, fx.good)
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", r.name, err)
		}
		if rep.Failed != 1 || rep.Results[0].OK || (rep.Results[0].ErrorCode != "integrity" && rep.Results[0].ErrorCode != "not_archive") {
			t.Fatalf("%s: got %+v", r.name, rep)
		}
	}

	// Swapped blocks fail full verify.
	l := fx.fr.layouts["big.bin"]
	offs := l.Offsets()
	swapped := bytes.Clone(fx.good)
	b1 := bytes.Clone(fx.good[offs[1]:offs[2]])
	copy(swapped[offs[1]:offs[2]], fx.good[offs[2]:offs[3]])
	copy(swapped[offs[2]:offs[3]], b1)
	fx.put(t, swapped)
	rep, err := fx.beta.Verify(ctx, freezer.VerifyOptions{Ref: fx.id, Full: true})
	fx.put(t, fx.good)
	if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "integrity" {
		t.Fatalf("swapped blocks = %+v, %v", rep, err)
	}

	// Truncated remote fails both fast and full verify.
	fx.put(t, fx.good[:len(fx.good)/2])
	for _, isFull := range []bool{false, true} {
		rep, err := fx.beta.Verify(ctx, freezer.VerifyOptions{Ref: fx.id, Full: isFull})
		if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "integrity" {
			t.Fatalf("truncated full=%v = %+v, %v", isFull, rep, err)
		}
	}
	fx.put(t, fx.good)

	// Missing remote fails both fast and full verify with not_found.
	if err := os.Remove(fx.remote); err != nil {
		t.Fatal(err)
	}
	for _, isFull := range []bool{false, true} {
		rep, err := fx.beta.Verify(ctx, freezer.VerifyOptions{Ref: fx.id, Full: isFull})
		if err != nil || rep.Failed != 1 || rep.Results[0].ErrorCode != "not_found" {
			t.Fatalf("missing full=%v = %+v, %v", isFull, rep, err)
		}
	}
}
