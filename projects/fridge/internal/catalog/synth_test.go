package catalog

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"path/filepath"
	"strings"
)

type synthSpec struct {
	Objects     int
	Members     int
	HeroMembers int
	Items       int
}

type synthFixture struct {
	HeroObjectID   string
	ObjectIDs      []string
	ObjectSHAs     []string
	RemotePaths    []string
	NamespaceNames []string
	ByContentKeys  [][2]string
	Namespaces     []string
	ExactPaths     []string
	Substrings     []string
	FindQueries    []string
	SegmentCount   int
}

var (
	courseNamespaces = []string{
		"courses/cs101", "courses/cs229", "courses/systems", "courses/graphics",
		"courses/compilers", "courses/math/linear-algebra", "courses/math/probability",
		"courses/networks", "courses/databases", "courses/security",
	}
	gameNamespaces = []string{
		"games/rpg/eldoria", "games/fps/strike", "games/indie/hollow", "games/strategy/civ",
		"games/retro/snes", "games/sim/factoria", "games/racing/apex", "games/puzzle/portal",
	}
	datasetNamespaces = []string{
		"datasets/vision/coco", "datasets/nlp/corpus", "datasets/rl/replays",
		"datasets/audio/speech", "datasets/robotics/trajectories",
		"datasets/science/genomics", "datasets/finance/ticks",
	}
	mediaNamespaces = []string{
		"media/photos/2025", "media/photos/2026", "media/music/flac",
		"backups/desktop", "backups/laptop", "papers/arxiv",
	}
	tableNamespaces = []string{"rl/steps", "rl/scores", "telemetry/runs"}
	dictNamespaces  = []string{"dicts/json", "dicts/logs"}

	courseTopics = []string{
		"intro", "recursion", "graphs", "dynamic-programming", "concurrency",
		"virtual-memory", "raytracing", "parsing", "optimization", "cryptography",
		"consensus", "indexing", "transformers", "reinforcement", "pipelines",
	}
	gameAreas = []string{
		"characters", "environments", "weapons", "props", "vehicles",
		"ui", "effects", "skyboxes", "terrain", "cinematics",
	}
	gameAudio = []string{
		"music", "ambient", "dialogue", "foley", "combat", "ui",
	}
	gameLocs = []string{"en_US", "ja_JP", "de_DE", "fr_FR", "es_ES", "ko_KR"}
	mapsList = []string{"inferno", "mirage", "nuke", "ancient", "overpass", "vertigo", "dust2", "anubis"}
	cities   = []string{"tokyo", "kyoto", "seattle", "zurich", "lisbon", "montreal", "osaka", "iceland"}
	modules  = []string{"storage", "network", "planner", "catalog", "archive", "crypto", "codec", "scheduler"}
	classes  = []string{"regenerable", "cited", "irreplaceable"}
	hosts    = []string{"workstation", "laptop", "nas-box", "gpu-rig"}
	owners   = []string{"fridge@workstation", "fridge@laptop", "fridge@gpu-rig"}
)

func synthHex(rng *rand.Rand) string {
	var b [32]byte
	for i := 0; i < 32; i += 8 {
		binary.LittleEndian.PutUint64(b[i:], rng.Uint64())
	}
	sum := sha256.Sum256(b[:])
	return hex.EncodeToString(sum[:])
}

func synthMemberPath(rng *rand.Rand, domain, objIdx, idx int) string {
	cohort := objIdx / 3
	if idx%5 == 0 {
		cohort = objIdx % 25
	}
	switch domain {
	case 0:
		week := (idx % 16) + 1
		lec := (idx % 24) + 1
		topic := courseTopics[rng.IntN(len(courseTopics))]
		switch idx % 6 {
		case 0:
			return fmt.Sprintf("week%02d/lecture-%02d-%s/term-%04d/video-1080p-%04d.mp4", week, lec, topic, cohort, idx)
		case 1:
			return fmt.Sprintf("week%02d/lecture-%02d-%s/term-%04d/slides-%04d.pdf", week, lec, topic, cohort, idx)
		case 2:
			return fmt.Sprintf("week%02d/lecture-%02d-%s/term-%04d/captions-%04d.en.vtt", week, lec, topic, cohort, idx)
		case 3:
			return fmt.Sprintf("assignments/hw%02d/starter-%04d/src/%s_solver_%04d.py", (idx%10)+1, cohort, topic, idx)
		case 4:
			return fmt.Sprintf("labs/lab%02d/datasets-%04d/%s_sample_%04d.csv", (idx%12)+1, cohort, topic, idx)
		default:
			return fmt.Sprintf("readings/chapter-%02d-%s-c%04d-notes-%04d.md", (idx%20)+1, topic, cohort, idx)
		}
	case 1:
		area := gameAreas[rng.IntN(len(gameAreas))]
		switch idx % 6 {
		case 0:
			return fmt.Sprintf("Engine/Content/Shaders/b%04d/GlobalShaderCache_%s_SM5_%05d.bin", cohort, area, idx)
		case 1:
			return fmt.Sprintf("Game/Assets/Textures/%s/p%04d/tex_%s_4k_%05d.dds", area, cohort, area, idx)
		case 2:
			aud := gameAudio[rng.IntN(len(gameAudio))]
			return fmt.Sprintf("Game/Assets/Audio/%s/p%04d/sfx_%s_%05d.ogg", aud, cohort, area, idx)
		case 3:
			loc := gameLocs[rng.IntN(len(gameLocs))]
			return fmt.Sprintf("Game/Data/Localization/%s/p%04d/dialogue_%s_%05d.json", loc, cohort, area, idx)
		case 4:
			return fmt.Sprintf("saves/slot%02d/run-%04d/autosave_%s_%05d.sav", (idx%20)+1, cohort, area, idx)
		default:
			return fmt.Sprintf("bin/win64/v%04d/lib_%s_plugin_%05d.dll", cohort, area, idx)
		}
	case 2:
		switch idx % 5 {
		case 0:
			return fmt.Sprintf("train/shard-%05d/d%04d_sample_%06d.tar.gz", (objIdx+idx)/64, cohort, idx)
		case 1:
			return fmt.Sprintf("eval/metrics/run-%04d/confusion_matrix_epoch%03d_%05d.json", cohort, (idx%200)+1, idx)
		case 2:
			return fmt.Sprintf("checkpoints/run-%04d/step_%07d/model_%05d.safetensors", cohort, (idx%500)*1000, idx)
		case 3:
			mp := mapsList[rng.IntN(len(mapsList))]
			return fmt.Sprintf("replays/2026-%02d/s%04d/match_%06d_%s.dem", (idx%12)+1, cohort, idx, mp)
		default:
			return fmt.Sprintf("manifests/ds-%04d/dataset_card_%06d.yaml", cohort, idx)
		}
	default:
		switch idx % 4 {
		case 0:
			city := cities[rng.IntN(len(cities))]
			return fmt.Sprintf("2025/%02d/%s/roll-%04d/IMG_%06d.CR3", (idx%12)+1, city, cohort, idx)
		case 1:
			city := cities[rng.IntN(len(cities))]
			return fmt.Sprintf("albums/2024/%02d-%s-s%04d-session-%05d.flac", (idx%14)+1, city, cohort, idx)
		case 2:
			mod := modules[rng.IntN(len(modules))]
			return fmt.Sprintf("src/internal/%s/pkg-%04d/engine_%s_%05d.go", mod, cohort, mod, idx)
		default:
			mod := modules[rng.IntN(len(modules))]
			return fmt.Sprintf("docs/architecture/v%04d/rfc-%04d-%s-%05d.md", cohort, (idx%500)+1, mod, idx)
		}
	}
}

func makeMemberCounts(spec synthSpec) []int {
	counts := make([]int, spec.Objects)
	if spec.Objects == 0 || spec.Members == 0 {
		return counts
	}
	tableCount := spec.Objects * 3 / 100
	dictCount := spec.Objects / 100
	payloadCount := spec.Objects - tableCount - dictCount
	if payloadCount <= 0 {
		payloadCount = spec.Objects
	}
	remaining := spec.Members
	hero := spec.HeroMembers
	if hero > remaining {
		hero = remaining
	}
	counts[0] = hero
	remaining -= hero

	largeCount := 10
	if payloadCount-1 < largeCount {
		largeCount = payloadCount - 1
	}
	if largeCount > 0 && remaining > largeCount*2000 {
		perLarge := remaining / 50 / largeCount
		if perLarge > 4000 {
			perLarge = 4000
		}
		for i := 1; i <= largeCount; i++ {
			counts[i] = perLarge
			remaining -= perLarge
		}
	}

	restStart := 1 + largeCount
	restCount := payloadCount - restStart
	if restCount > 0 && remaining > 0 {
		base := remaining / restCount
		extra := remaining % restCount
		for i := 0; i < restCount; i++ {
			c := base
			if i < extra {
				c++
			}
			counts[restStart+i] = c
		}
	} else if remaining > 0 {
		counts[0] += remaining
	}
	return counts
}

func buildSynthCatalog(dbPath string, spec synthSpec, segSize int) (*synthFixture, error) {
	c, err := Open(dbPath)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return populateSynthCatalog(c, spec, segSize)
}

func populateSynthCatalog(c *Catalog, spec synthSpec, segSize int) (*synthFixture, error) {
	rng := rand.New(rand.NewPCG(0x6672696467653031, 0x636174616c6f6731))
	counts := makeMemberCounts(spec)
	tableCount := spec.Objects * 3 / 100
	dictCount := spec.Objects / 100
	payloadCount := spec.Objects - tableCount - dictCount

	fix := &synthFixture{
		Namespaces: []string{
			"courses/cs101/term-01", "courses/cs101", "courses/math/linear-algebra/term-02", "courses/math",
			"games/rpg/eldoria/build-01", "games/rpg/eldoria", "games/fps/strike/build-03",
			"datasets/rl/replays/split-01", "datasets/vision/coco/split-02", "datasets/nlp/corpus",
			"media/photos/2025/set-01", "backups/desktop/set-04",
		},
		FindQueries: []string{
			"inferno", "dynamic-programming", "eldoria", "raytracing",
			"irreplaceable", "telemetry", "shader", "genomics",
			"workstation", "cryptography", "consensus", "safetensors",
			"needle-quantum-991", "courses", "cited",
		},
		Substrings: []string{
			"GlobalShaderCache", "lecture-07", "safetensors", "confusion_matrix",
			"dialogue_characters", "autosave_weapons", "video-1080p",
			"captions", "match_000042", "boss_theme_needle_7731.ogg",
			"week04/lecture", "Game/Assets/Audio", "nonexistent_needle_xyz999",
		},
	}

	if segSize <= 0 {
		segSize = 1000
	}
	batch := make([]Record, 0, segSize)
	segIdx := 0

	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		segName := fmt.Sprintf("20261216T000000%06dZ-synth-%08x.jsonl", segIdx, segIdx)
		if err := c.ApplySegment(segName, batch); err != nil {
			return err
		}
		segIdx++
		batch = batch[:0]
		return nil
	}

	for i := 0; i < spec.Objects; i++ {
		sha := synthHex(rng)
		contentSHA := synthHex(rng)
		id := sha[:16]
		kind := "payload"
		var ns, name, remotePath, purpose, contentType string
		domain := i % 4
		switch {
		case i >= payloadCount+tableCount:
			kind = "dict"
			ns = dictNamespaces[i%len(dictNamespaces)]
			name = fmt.Sprintf("dict-%05d", i)
			remotePath = fmt.Sprintf("_sealed/dicts/%s.zdict", sha)
			purpose = fmt.Sprintf("compression dictionary %d for %s", i, ns)
			contentType = "application/octet-stream"
		case i >= payloadCount:
			kind = "table_part"
			ns = tableNamespaces[i%len(tableNamespaces)]
			name = fmt.Sprintf("2026-%02d__part-%05d", (i%12)+1, i)
			remotePath = fmt.Sprintf("_sealed/tables/%s/%s.parquet", sha[:2], sha)
			purpose = fmt.Sprintf("telemetry parquet partition %d %s", i, mapsList[i%len(mapsList)])
			contentType = "application/vnd.apache.parquet"
		default:
			slot := i / 4
			switch domain {
			case 0:
				ns = fmt.Sprintf("%s/term-%02d", courseNamespaces[slot%len(courseNamespaces)], (slot/len(courseNamespaces))%4+1)
				topic := courseTopics[slot%len(courseTopics)]
				name = fmt.Sprintf("course-%s-%05d", topic, i)
				purpose = fmt.Sprintf("recorded lecture tree for %s %s term", ns, topic)
			case 1:
				ns = fmt.Sprintf("%s/build-%02d", gameNamespaces[slot%len(gameNamespaces)], (slot/len(gameNamespaces))%4+1)
				area := gameAreas[slot%len(gameAreas)]
				name = fmt.Sprintf("build-%s-%05d", area, i)
				purpose = fmt.Sprintf("game install and shader pack for %s %s", ns, area)
			case 2:
				ns = fmt.Sprintf("%s/split-%02d", datasetNamespaces[slot%len(datasetNamespaces)], (slot/len(datasetNamespaces))%4+1)
				mp := mapsList[slot%len(mapsList)]
				name = fmt.Sprintf("dataset-%s-%05d", mp, i)
				purpose = fmt.Sprintf("training dataset shard with safetensors and %s replays", mp)
			default:
				ns = fmt.Sprintf("%s/set-%02d", mediaNamespaces[slot%len(mediaNamespaces)], (slot/len(mediaNamespaces))%4+1)
				city := cities[slot%len(cities)]
				name = fmt.Sprintf("archive-%s-%05d", city, i)
				purpose = fmt.Sprintf("backup archive from %s %s", city, modules[slot%len(modules)])
			}
			remotePath = fmt.Sprintf("_sealed/%s/%s.cold", sha[:2], sha)
			contentType = "directory"
		}
		if i == 0 {
			ns = "games/rpg/eldoria/build-01"
			name = "eldoria-complete"
			purpose = "complete eldoria game install needle-quantum-991"
			fix.HeroObjectID = id
		}

		cls := classes[i%len(classes)]
		host := hosts[i%len(hosts)]
		owner := owners[i%len(owners)]
		createdAt := fmt.Sprintf("2026-%02d-%02dT%02d:%02d:%02d.000000+00:00",
			(i%12)+1, (i%28)+1, (i/3600)%24, (i/60)%60, i%60)

		mCount := counts[i]
		members := make([]Member, mCount)
		var offset uint64 = 128
		var totalUnpacked, totalPacked uint64
		for j := 0; j < mCount; j++ {
			p := synthMemberPath(rng, domain, i, j)
			if i == 0 && j == 12345 {
				p = "Game/Assets/Audio/Music/boss_theme_needle_7731.ogg"
			}
			if i == 1 && j == 0 {
				p = "week04/lecture-07-dynamic-programming/slides-special-exact.pdf"
			}
			sz := uint64(1024 + (j*997)%65536)
			pk := sz/2 + 64
			msha := fmt.Sprintf("%016x%016x%016x%016x", uint64(i), uint64(j), rng.Uint64(), rng.Uint64())
			members[j] = Member{
				Path:   p,
				Offset: offset,
				Packed: pk,
				Size:   sz,
				SHA256: msha,
				Mode:   "sealed",
			}
			offset += pk
			totalUnpacked += sz
			totalPacked += pk
			if len(fix.ExactPaths) < 60 && ((i == 0 && j == 12345) || (i == 1 && j == 0) || (j == mCount/2 && i%max(1, payloadCount/50) == 0)) {
				fix.ExactPaths = append(fix.ExactPaths, p)
			}
		}

		metaObj := map[string]any{
			"fridge": map[string]any{
				"class":       cls,
				"wrapped_key": "YWdlLWVuY3J5cHRpb24ub3JnL3YxCg==",
			},
			"source_host": host,
			"notes":       fmt.Sprintf("cohort-%d %s", i%100, modules[i%len(modules)]),
		}
		metaBytes, _ := json.Marshal(metaObj)
		rec := Record{
			Op:            "object",
			ID:            id,
			Kind:          kind,
			Namespace:     ns,
			Name:          name,
			RemotePath:    remotePath,
			SHA256:        sha,
			ContentSHA256: contentSHA,
			Packed:        int64(totalPacked + 256),
			Unpacked:      int64(totalUnpacked),
			FileCount:     int64(mCount),
			CreatedAt:     createdAt,
			Host:          host,
			Owner:         owner,
			Purpose:       purpose,
			ContentType:   contentType,
			Tags:          []string{cls, strings.Split(ns, "/")[0]},
			Meta:          metaBytes,
			Members:       members,
		}
		batch = append(batch, rec)

		if len(fix.ObjectIDs) < 100 && i%max(1, spec.Objects/100) == 0 {
			fix.ObjectIDs = append(fix.ObjectIDs, id)
			fix.ObjectSHAs = append(fix.ObjectSHAs, sha)
			fix.RemotePaths = append(fix.RemotePaths, remotePath)
			fix.NamespaceNames = append(fix.NamespaceNames, ns+"/"+name)
			fix.ByContentKeys = append(fix.ByContentKeys, [2]string{kind, contentSHA})
		}

		if len(batch) >= segSize {
			if err := flush(); err != nil {
				return nil, err
			}
		}
	}

	itemKinds := []string{"match", "lecture", "checkpoint"}
	for i := 0; i < spec.Items; i++ {
		objID := fix.HeroObjectID
		if len(fix.ObjectIDs) > 0 {
			objID = fix.ObjectIDs[i%len(fix.ObjectIDs)]
		}
		txt := fmt.Sprintf("item detail %d %s", i, mapsList[i%len(mapsList)])
		batch = append(batch, Record{
			Op:       "item",
			ObjectID: objID,
			Kind:     itemKinds[i%len(itemKinds)],
			Key:      fmt.Sprintf("k-%06d", i),
			Attrs:    json.RawMessage(`{"rank":1}`),
			Text:     &txt,
		})
		if len(batch) >= segSize {
			if err := flush(); err != nil {
				return nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return nil, err
	}
	fix.SegmentCount = segIdx
	return fix, nil
}

func makeBatchSegmentRecords(seed uint64, count, membersPerObject int) []Record {
	rng := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	out := make([]Record, count)
	for i := 0; i < count; i++ {
		sha := synthHex(rng)
		contentSHA := synthHex(rng)
		ns := datasetNamespaces[i%len(datasetNamespaces)]
		name := fmt.Sprintf("batch-%06d", i)
		members := make([]Member, membersPerObject)
		var off uint64 = 128
		for j := 0; j < membersPerObject; j++ {
			p := synthMemberPath(rng, i%4, i+100000, j)
			members[j] = Member{
				Path:   p,
				Offset: off,
				Packed: 512,
				Size:   1024,
				SHA256: fmt.Sprintf("%016x%016x%016x%016x", uint64(i), uint64(j), rng.Uint64(), rng.Uint64()),
				Mode:   "sealed",
			}
			off += 512
		}
		out[i] = Record{
			Op:            "object",
			ID:            sha[:16],
			Kind:          "payload",
			Namespace:     ns,
			Name:          name,
			RemotePath:    fmt.Sprintf("_sealed/%s/%s.cold", sha[:2], sha),
			SHA256:        sha,
			ContentSHA256: contentSHA,
			Packed:        int64(off),
			Unpacked:      int64(membersPerObject * 1024),
			FileCount:     int64(membersPerObject),
			CreatedAt:     fmt.Sprintf("2026-12-16T12:%02d:%02d.000000+00:00", (i/60)%60, i%60),
			Host:          "workstation",
			Owner:         "fridge@workstation",
			Purpose:       fmt.Sprintf("batch import %d", i),
			ContentType:   "directory",
			Tags:          []string{"cited"},
			Meta:          json.RawMessage(`{"fridge":{"class":"cited"}}`),
			Members:       members,
		}
	}
	return out
}

func synthFixtureFromDB(dbPath string) (*synthFixture, error) {
	c, err := Open(dbPath)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	fix := &synthFixture{
		Namespaces: []string{
			"courses/cs101/term-01", "courses/cs101", "courses/math/linear-algebra/term-02", "courses/math",
			"games/rpg/eldoria/build-01", "games/rpg/eldoria", "games/fps/strike/build-03",
			"datasets/rl/replays/split-01", "datasets/vision/coco/split-02", "datasets/nlp/corpus",
			"media/photos/2025/set-01", "backups/desktop/set-04",
		},
		FindQueries: []string{
			"inferno", "dynamic-programming", "eldoria", "raytracing",
			"irreplaceable", "telemetry", "shader", "genomics",
			"workstation", "cryptography", "consensus", "safetensors",
			"needle-quantum-991", "courses", "cited",
		},
		Substrings: []string{
			"GlobalShaderCache", "lecture-07", "safetensors", "confusion_matrix",
			"dialogue_characters", "autosave_weapons", "video-1080p",
			"captions", "match_000042", "boss_theme_needle_7731.ogg",
			"week04/lecture", "Game/Assets/Audio", "nonexistent_needle_xyz999",
		},
	}
	if err := c.db.QueryRow("SELECT id FROM objects WHERE name='eldoria-complete'").Scan(&fix.HeroObjectID); err != nil {
		return nil, err
	}
	rows, err := c.db.Query("SELECT id, sha256, remote_path, namespace, name, kind, content_sha256 FROM objects WHERE rowid % 500 = 1 LIMIT 100")
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id, sha, rp, ns, name, kind, csha string
		if err := rows.Scan(&id, &sha, &rp, &ns, &name, &kind, &csha); err != nil {
			rows.Close()
			return nil, err
		}
		fix.ObjectIDs = append(fix.ObjectIDs, id)
		fix.ObjectSHAs = append(fix.ObjectSHAs, sha)
		fix.RemotePaths = append(fix.RemotePaths, rp)
		fix.NamespaceNames = append(fix.NamespaceNames, ns+"/"+name)
		fix.ByContentKeys = append(fix.ByContentKeys, [2]string{kind, csha})
	}
	rows.Close()
	mrows, err := c.db.Query("SELECT path FROM members WHERE rowid % 35000 = 1 LIMIT 50")
	if err != nil {
		return nil, err
	}
	fix.ExactPaths = append(fix.ExactPaths, "Game/Assets/Audio/Music/boss_theme_needle_7731.ogg", "week04/lecture-07-dynamic-programming/slides-special-exact.pdf")
	for mrows.Next() {
		var p string
		if err := mrows.Scan(&p); err != nil {
			mrows.Close()
			return nil, err
		}
		fix.ExactPaths = append(fix.ExactPaths, p)
	}
	mrows.Close()
	return fix, nil
}

func synthDBPath(dir string) string {
	return filepath.Join(dir, "catalog.sqlite")
}
