use tetris_engine::tune::*;
use tetris_engine::{Ruleset, SearchConfig, Weights, WEIGHTS};

fn quick() -> TuneConfig {
    TuneConfig { steps: 3, games: 2, eval_games: 16, pieces: 20, width: 3, ..Default::default() }
}

#[test]
fn both_sides_of_a_pair_play_the_same_game() {
    let config = TuneConfig { eval_games: 32, ..quick() };
    let same = compare(0, [&WEIGHTS, &WEIGHTS], &config).unwrap();
    assert_eq!((same.wins, same.ties, same.losses), (0, 32, 0));
    for paired in [same.score, same.pieces_survived, same.attack_per_piece, same.net_attack] {
        assert_eq!((paired.delta, paired.low, paired.high), (0.0, 0.0, 0.0));
    }

    let other = Weights { attack_sent: 200, well_depth: 0, ..WEIGHTS };
    let pairs = play_pairs(8..16, [&WEIGHTS, &other], &config);
    let threaded = TuneConfig { threads: 3, ..config };
    assert_eq!(pairs, play_pairs(8..16, [&WEIGHTS, &other], &threaded));
    let swapped = play_pairs(8..16, [&other, &WEIGHTS], &config);
    assert!(pairs.iter().zip(&swapped).all(|(a, b)| (a[0], a[1]) == (b[1], b[0])));
    assert!((8..).zip(&pairs).all(|(seed, pair)| pair[1] == play(seed, &other, &config)));
    assert!(pairs.iter().any(|pair| pair[0] != pair[1]), "the weights matter");
}

#[test]
fn incoming_attacks_depend_on_the_seed_alone() {
    let first = |seed| attacks(seed, 25).take(400).collect::<Vec<_>>();
    assert_eq!(first(7), first(7));
    assert_ne!(first(7), first(8));
    let arrived: Vec<_> = first(7).into_iter().flatten().collect();
    assert!((60..140).contains(&arrived.len()) && arrived.iter().all(|a| a.0 <= 4 && a.1 < 10));
}

#[test]
fn win_rates_leave_ties_out_and_carry_a_wilson_interval() {
    assert_eq!(WinRate::of(0, 0), None);
    let close = |found: Option<WinRate>, wanted: [f64; 3]| {
        let found = found.unwrap();
        let pairs = [found.rate, found.low, found.high].into_iter().zip(wanted);
        assert!(pairs.into_iter().all(|(a, b)| (a - b).abs() < 5e-5), "{found:?}");
    };
    // The shares p with (p - rate)^2 = 1.96^2 p (1 - p) / n, solved numerically.
    close(WinRate::of(50, 50), [0.5, 0.40383, 0.59617]);
    close(WinRate::of(8, 2), [0.8, 0.49016, 0.94332]);
    close(WinRate::of(0, 10), [0.0, 0.0, 0.27754]);
    close(WinRate::of(10, 0), [1.0, 0.72246, 1.0]);
}

#[test]
fn a_depth_5_comparison_is_held_out_and_reproducible() {
    let config = TuneConfig { depth: 5, eval_games: 4, pieces: 8, first_game: 40, ..quick() };
    assert_eq!(config.held_out(), 46, "after three steps of two games");
    let summary = spsa(&WEIGHTS, &config).unwrap();
    let compared = |threads| {
        let config = TuneConfig { threads, ..config };
        compare(46, [&WEIGHTS, &summary.candidate], &config).unwrap()
    };
    assert_eq!(summary.comparison, compared(1));
    assert_eq!(summary.comparison, compared(3));
    let Comparison { first_game, games, wins, ties, losses, pieces, .. } = summary.comparison;
    assert_eq!((first_game, games, wins + ties + losses, pieces), (46, 4, 4, 2 * 4 * 8));
    assert!(summary.steps.iter().all(|step| step.pieces == 2 * 2 * 8));
    let shallow = compare(46, [&WEIGHTS; 2], &TuneConfig { depth: 1, ..config }).unwrap();
    let deep = compare(46, [&WEIGHTS; 2], &config).unwrap();
    assert_ne!(shallow.score.baseline, deep.score.baseline, "the depth matters");
    assert_eq!((deep.ties, deep.win_rate), (4, None));
}

#[test]
fn the_presets_search_as_the_shipped_coach_does() {
    let shipped = include_str!("../../commons/web/src/arcade/coach/wasm-coach.js");
    let ms = SearchConfig::default().ms_per_piece;
    assert!(shipped.contains(&format!("MS_PER_PIECE = {ms};")));
    for (name, theirs) in [("live", "live"), ("review", "deep")] {
        let search = SearchConfig::preset(name).unwrap();
        let SearchConfig { depth, width, extension, .. } = search;
        let line = format!("{theirs}: {{depth: {depth}, width: {width}, extension: {extension}, ");
        assert!(shipped.contains(&(line + "ms_per_piece: MS_PER_PIECE}")), "{name}: {search:?}");
        // The coach leaves these to the engine's defaults.
        let SearchConfig { nodes, hole_samples, .. } = SearchConfig::default();
        assert_eq!((search.nodes, search.hole_samples), (nodes, hole_samples));
    }
    assert_eq!(SearchConfig::preset("deep"), None);

    let live = quick().searching(&SearchConfig::preset("live").unwrap());
    assert_eq!((live.depth, live.width, live.extension), (3, 60, 1));
    assert_eq!((live.hole_samples, live.ms_per_piece), (3, 600));
    assert_eq!((live.pieces, live.eval_games), (quick().pieces, quick().eval_games));
    let flat = TuneConfig { extension: 0, ..live };
    let played = |config| play_pairs(0..4, [&WEIGHTS; 2], config);
    assert_ne!(played(&live), played(&flat), "the extension reaches the search");
}

#[test]
fn a_comparison_recognizes_much_worse_weights() {
    let worse = Weights { covered_holes: 70, bumpiness: 9, ..WEIGHTS };
    let found = compare(100, [&WEIGHTS, &worse], &quick()).unwrap();
    assert!(found.score.high < 0.0 && found.wins < found.losses, "{found:?}");
    let better = compare(100, [&worse, &WEIGHTS], &quick()).unwrap();
    assert!(better.score.low > 0.0);
    assert!(!better.beats_baseline, "sixteen pairs prove nothing");
}

#[test]
fn a_run_is_reproducible_byte_for_byte() {
    for ruleset in [Ruleset::TetrioLeague, Ruleset::TetrisFriends] {
        let config = TuneConfig { ruleset, eval_games: 4, ..quick() };
        let run = |config| serde_json::to_string(&spsa(&WEIGHTS, &config).unwrap()).unwrap();
        let summary = run(config);
        assert_eq!(summary, run(TuneConfig { threads: 4, ..config }));
        assert_ne!(summary, run(TuneConfig { seed: 2, ..config }));
    }
    let summary = spsa(&WEIGHTS, &quick()).unwrap();
    assert_eq!(summary.steps.iter().map(|step| step.first_game).collect::<Vec<_>>(), [0, 2, 4]);
    assert_eq!(summary.candidate, summary.steps[2].weights);
    assert_ne!(summary.candidate, WEIGHTS);
    let pairs = WEIGHTS.named().into_iter().zip(summary.candidate.named());
    for ((name, old), (_, new)) in pairs {
        let fixed = ["top_out", "attack_sent"].contains(&name);
        let most = if fixed { 0.0 } else { 0.3 * f64::from(old.abs()) + 0.5 };
        assert!(f64::from((new - old).abs()) <= most, "{name} moved from {old} to {new}");
    }
    let text = serde_json::to_string(&summary.candidate).unwrap();
    assert_eq!(serde_json::from_str::<Weights>(&text).unwrap(), summary.candidate);
}

#[test]
fn impossible_settings_are_refused() {
    assert!(spsa(&WEIGHTS, &TuneConfig { first_game: 65_530, ..quick() }).is_err());
    assert!(spsa(&WEIGHTS, &TuneConfig { gain: f64::NAN, ..quick() }).is_err());
    for (steps, perturbation) in [(1000, 5e-324), (1, 5e-324), (1000, 1.5e-9)] {
        let config = TuneConfig { steps, perturbation, games: 1, pieces: 1, ..quick() };
        assert!(spsa(&WEIGHTS, &config).is_err(), "{steps} steps of {perturbation}");
    }
    let least = TuneConfig { steps: 1, perturbation: 1.5e-9, ..quick() };
    assert_eq!(spsa(&WEIGHTS, &least).unwrap().candidate, WEIGHTS);
    let refused = |config, why: &str| {
        let compared = compare(0, [&WEIGHTS; 2], &config).unwrap_err();
        let found = [compared, spsa(&WEIGHTS, &config).unwrap_err()];
        assert!(found.iter().all(|error| error.contains(why)), "{why}: {found:?}");
    };
    refused(TuneConfig { width: 0, ..quick() }, "width must be at least 1");
    refused(TuneConfig { depth: 0, ..quick() }, "depth must be 1 to 32");
    refused(TuneConfig { extension: 33, ..quick() }, "extension is above 32");
    refused(TuneConfig { hole_samples: 11, ..quick() }, "hole_samples is above 10");
    assert!(compare(0, [&WEIGHTS; 2], &TuneConfig { width: 1, ..quick() }).is_ok());
    assert!(spsa(&Weights { bumpiness: 10_001, ..WEIGHTS }, &quick()).is_err());
    assert!(compare(65_530, [&WEIGHTS, &WEIGHTS], &quick()).is_err());
    assert!(serde_json::from_str::<TuneConfig>(r#"{"stepz":1}"#).is_err());
}
