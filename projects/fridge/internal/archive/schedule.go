package archive

import (
	"errors"
	"fmt"
	"path"
	"strings"
)

// Run is {plaintext bytes per block, number of consecutive blocks}.
type Run [2]uint32

type Profile string

const (
	ProfileFixed   Profile = "fixed"
	ProfileAuto    Profile = "auto"
	ProfileVideo   Profile = "video"
	ProfileSmall   Profile = "small"
	ProfileArchive Profile = "archive"

	smallFile    = 2 << 20
	smallFileMax = 64 << 20
	smallBlock   = 512 << 10
	videoBlock   = 4 << 20
	videoTailMin = 8 << 20
)

var ErrProfile = errors.New("chunk profile must be auto, video, archive, small or fixed; a block size only goes with fixed")

var (
	videoHead = []uint32{256 << 10, 256 << 10, 512 << 10, 1 << 20, 2 << 20}
	// The index of an MP4 without fast start sits at the end of the file.
	videoTail = []uint32{1 << 20, 512 << 10, 256 << 10, 256 << 10}
	smallHead = []uint32{256 << 10, 256 << 10}
)

var profileExtensions = func() map[string]Profile {
	out := map[string]Profile{}
	for profile, extensions := range map[Profile]string{
		ProfileVideo:   ".mp4 .m4v .mkv .webm .mov .ts .m2ts .avi .mpg .mpeg .ogv",
		ProfileSmall:   ".mp3 .m4a .flac .ogg .oga .opus .aac .wav .png .jpg .jpeg .webp .avif .gif .svg .pdf .srt .vtt .json",
		ProfileArchive: ".tar .zst .gz .tgz .xz .bz2 .7z .zip .rar .iso .bin .ff .sabs .parquet .cold",
	} {
		for _, ext := range strings.Fields(extensions) {
			out[ext] = profile
		}
	}
	return out
}()

func ParseProfile(name string) (Profile, error) {
	switch p := Profile(name); p {
	case ProfileAuto, ProfileVideo, ProfileArchive, ProfileSmall, ProfileFixed:
		return p, nil
	}
	return "", ErrProfile
}

func (p Profile) resolve(rel string, size uint64) Profile {
	if p != ProfileAuto {
		return p
	}
	known := profileExtensions[strings.ToLower(path.Ext(rel))]
	switch {
	case known == ProfileSmall && size > smallFileMax:
		return ProfileVideo
	case known != "":
		return known
	case size <= smallFile:
		return ProfileSmall
	}
	return ProfileArchive
}

type planner struct {
	runs []Run
	left uint64
}

func (p *planner) take(size uint32, count uint64) {
	for ; count > 0 && p.left > 0; count-- {
		n := uint32(min(uint64(size), p.left))
		p.left -= uint64(n)
		if last := len(p.runs) - 1; last >= 0 && p.runs[last][0] == n {
			p.runs[last][1]++
		} else {
			p.runs = append(p.runs, Run{n, 1})
		}
	}
}

func (p *planner) fill(size uint32, bytes uint64) {
	p.take(size, bytes/uint64(size))
	if rest := uint32(bytes % uint64(size)); rest > 0 {
		p.take(rest, 1)
	}
}

// Plan returns the block sizes for one member, or nil when they match plain fixed blocks of the given size.
func (p Profile) Plan(rel string, size uint64, block int) []Run {
	plan := planner{left: size}
	switch p.resolve(rel, size) {
	case ProfileVideo:
		for _, n := range videoHead {
			plan.take(n, 1)
		}
		var tail uint64
		if size >= videoTailMin {
			for _, n := range videoTail {
				tail += uint64(n)
			}
		}
		plan.fill(videoBlock, plan.left-min(tail, plan.left))
		for _, n := range videoTail {
			plan.take(n, 1)
		}
	case ProfileSmall:
		if size > smallBlock {
			for _, n := range smallHead {
				plan.take(n, 1)
			}
		}
		plan.fill(smallBlock, plan.left)
	case ProfileArchive:
		plan.fill(MaxBlock, plan.left)
	default:
		return nil
	}
	if fixedRuns(plan.runs, size, block) {
		return nil
	}
	return plan.runs
}

func fixedRuns(runs []Run, size uint64, block int) bool {
	fixed := planner{left: size}
	fixed.fill(uint32(block), size)
	if len(runs) != len(fixed.runs) {
		return false
	}
	for i := range runs {
		if runs[i] != fixed.runs[i] {
			return false
		}
	}
	return true
}

// checkRuns returns the block count. Runs come from archives and catalog segments, so nothing is expanded here.
func checkRuns(runs []Run, size uint64) (uint64, error) {
	if len(runs) == 0 {
		return 0, fmt.Errorf("%w: empty list of block sizes", ErrLayout)
	}
	var total, blocks uint64
	for _, r := range runs {
		if r[0] == 0 || r[0] > MaxBlock || r[1] == 0 {
			return 0, fmt.Errorf("%w: run of %d blocks of %d bytes", ErrLayout, r[1], r[0])
		}
		// Dividing keeps total <= size, so a long list cannot wrap it.
		if uint64(r[0]) > (size-total)/uint64(r[1]) {
			return 0, fmt.Errorf("%w: blocks cover more than %d bytes", ErrLayout, size)
		}
		total += uint64(r[0]) * uint64(r[1])
		blocks += uint64(r[1])
	}
	if total != size {
		return 0, fmt.Errorf("%w: blocks cover %d of %d bytes", ErrLayout, total, size)
	}
	return blocks, nil
}
