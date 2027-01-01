mod corpus;

use std::collections::HashMap;

use corpus::{forced, game, position, with_active, REGIMES, T_DOUBLE, T_TRIPLE};
use tetris_engine::*;

const WIDE: SearchConfig = SearchConfig {
    depth: 5,
    width: 1 << 30,
    nodes: u64::MAX,
    ms_per_piece: 600,
    hole_samples: 10,
    extension: 0,
};

/// The frozen corpus plus random messy wells, most with pieces already moved or held.
fn positions() -> Vec<GameState> {
    let mut found: Vec<_> =
        REGIMES.iter().flat_map(|regime| (0..8).map(|seed| position(regime, seed))).collect();
    let mut rng = TapRng::new(77);
    for seed in 0..90 {
        let height = rng.draw() % 17;
        let columns = std::array::from_fn(|_| {
            let noise = u64::from(rng.draw() | rng.draw() << 5 | rng.draw());
            noise & ((1 << height) - 1)
        });
        let mut game = game(&[], seed);
        game.board = Board::from_columns(columns);
        game.board.clear_full_rows();
        game.hold = [None, Some(Piece::T), game.active.map(|piece| piece.piece)][seed as usize % 3];
        for _ in 0..rng.draw() % 12 {
            let inputs = [Action::Left, Action::Right, Action::SoftDrop, Action::RotateCw];
            game.apply(inputs[rng.draw() as usize % 4]).unwrap();
        }
        found.push(game);
    }
    found
}

fn play(state: &GameState, path: &[Action]) -> (GameState, LockOutcome) {
    let mut state = state.clone();
    let (last, steering) = path.split_last().unwrap();
    for &input in steering {
        assert_eq!(state.apply(input), Ok(Transition::Done), "wasted input");
    }
    match state.apply(*last) {
        Ok(Transition::Locked(outcome)) => (state, outcome),
        other => panic!("{other:?}"),
    }
}

fn run(state: &GameState, config: &SearchConfig) -> Report {
    search(state, config, &mut || false).unwrap()
}

fn best(state: &GameState, depth: u8) -> (RootMove, GameState, LockOutcome) {
    let best = run(state, &SearchConfig { depth, extension: 0, ..SearchConfig::default() })
        .moves
        .remove(0);
    let (after, outcome) = play(state, &best.placement.path);
    (best, after, outcome)
}

/// Floods the kernel itself one input at a time and locks from every pose it meets, then replays
/// every path and compares.
#[test]
fn placements_are_complete_shortest_and_replay_exactly() {
    use Action::*;
    let mut replayed = 0;
    for state in positions() {
        let mut expected: HashMap<(TranspositionKey, Spin), usize> = HashMap::new();
        for held in [false, true] {
            let mut start = state.clone();
            if held && start.apply(Hold) != Ok(Transition::Done) {
                continue;
            }
            let mut poses = vec![(start.active, 1 + usize::from(held))];
            let mut seen = HashMap::from([(start.active, ())]);
            let mut at = 0;
            while let Some(&(active, inputs)) = poses.get(at) {
                start.active = active;
                for input in [Left, Right, SoftDrop, RotateCw, RotateCcw] {
                    let mut next = start.clone();
                    next.apply(input).unwrap();
                    if seen.insert(next.active, ()).is_none() {
                        poses.push((next.active, inputs + 1));
                    }
                }
                let (after, outcome) = play(&start, &[HardDrop]);
                let shortest = expected.entry((after.key(), outcome.spin)).or_insert(inputs);
                *shortest = inputs.min(*shortest);
                at += 1;
            }
        }
        let mut found = HashMap::new();
        for Placement { choice, path } in placements(&state) {
            let (after, outcome) = play(&state, &path);
            assert_eq!((outcome.spin, path.contains(&Hold)), (choice.piece.spin, choice.hold));
            assert_eq!(choice.play(&state, 0), Some((after.clone(), outcome)));
            let mut landing = state.clone();
            for &input in &path[..path.len() - 1] {
                landing.apply(input).unwrap();
            }
            while landing.apply(SoftDrop) == Ok(Transition::Done) {}
            assert_eq!(landing.active, Some(choice.piece));
            assert_eq!(found.insert((after.key(), outcome.spin), path.len()), None, "twice");
            replayed += 1;
        }
        assert!(found == expected, "{} found, {} expected", found.len(), expected.len());
    }
    assert!(replayed > 4000, "{replayed}");
}

#[test]
fn starting_just_above_the_stack_misses_nothing() {
    let same = |board: &Board, start| {
        let key = |piece: &ActivePiece| (piece.shape(), piece.spin as u8);
        let mut slow: Vec<_> = Reach::explore(board, start).landings().collect();
        let mut fast = Reach::landings_from(board, start);
        slow.sort_by_key(key);
        fast.sort_by_key(key);
        assert!(slow.iter().map(key).eq(fast.iter().map(key)), "{start:?}");
        slow.len()
    };
    for state in positions().iter().step_by(4) {
        for (piece, turns, x) in Piece::ALL.iter().flat_map(|&piece| {
            (0..4).flat_map(move |turns| [-1, 0, 1, 4, 8, 9].map(|x| (piece, turns, x)))
        }) {
            let mut start = ActivePiece::new(piece, x, 19);
            start.rotation = (0..turns).fold(start.rotation, |rotation, _| rotation.turned(true));
            if state.board.fits(&start.cells()) {
                same(&state.board, start);
            }
        }
    }
    let mut wall = with_active(game(&[], 1), Piece::T);
    for input in [Action::RotateCw, Action::Left, Action::Left, Action::Left, Action::Left] {
        assert_eq!(wall.apply(input), Ok(Transition::Done));
    }
    assert_eq!(same(&wall.board, wall.active.unwrap()), 34);
}

/// The value of a move by trying everything after it. An unknown attack is tried with every hole,
/// but only once it rises. `depth` counts this move.
fn exact(state: &GameState, choice: &Move, earned: Earned, depth: u8, ms: u32) -> f64 {
    let after = |(next, outcome): (GameState, LockOutcome)| {
        let (earned, left) = (earned.plus(&outcome), depth - 1);
        if next.top_out.is_some() || left == 0 {
            return f64::from(evaluate(&next, earned).score + WEIGHTS.top_out * i32::from(left));
        }
        let moves = placements(&next);
        moves.iter().map(|m| exact(&next, &m.choice, earned, left, ms)).fold(f64::MIN, f64::max)
    };
    let result = choice.play(state, ms).unwrap();
    let batch = state.garbage.batches().next().filter(|_| result.1.garbage_risen > 0);
    let Some(batch) = batch.filter(|batch| batch.hole_hint.is_none()) else {
        return after(result);
    };
    let known = |hole| {
        let mut state = state.clone();
        state.garbage = GarbageQueue::new(0);
        state.apply(Action::Receive { lines: batch.lines, hole_hint: Some(hole) }).unwrap();
        state.apply(Action::Elapse { ms: 500 }).unwrap();
        after(choice.play(&state, ms).unwrap())
    };
    (0..10).map(known).sum::<f64>() / 10.0
}

/// Averages are rounded, so they may be a few points off.
fn assert_exact(state: &GameState, report: &Report, ms: u32) {
    assert_eq!(report.moves.len(), placements(state).len());
    assert!(report.moves.is_sorted_by_key(|found| -found.eval.score));
    for RootMove { placement, eval, .. } in &report.moves {
        let exact = exact(state, &placement.choice, Earned::default(), report.depth, ms);
        let slack = if state.garbage.lines() > 0 { 8.0 } else { 0.0 };
        assert!((exact - f64::from(eval.score)).abs() <= slack, "{exact} {eval:?}");
        assert_eq!(eval.score, eval.points.total());
    }
}

#[test]
fn a_wide_beam_agrees_with_exhaustive_search() {
    for (regime, seed) in REGIMES.iter().flat_map(|regime| (0..4).map(move |seed| (regime, seed))) {
        for depth in [1, 2] {
            let state = position(regime, seed);
            assert_exact(&state, &run(&state, &SearchConfig { depth, ..WIDE }), 600);
        }
    }
    let state = position("T-spin tuck", 0);
    assert_exact(&state, &run(&state, &SearchConfig { depth: 3, ..WIDE }), 600);
}

#[test]
fn finds_t_spins_that_need_a_tuck_or_the_fifth_kick() {
    for (rows, lines, attack) in [(&T_DOUBLE[..], 2, 4), (&T_TRIPLE, 3, 6)] {
        for depth in [1, 4] {
            let (_, _, outcome) = best(&forced(rows, Piece::T), depth);
            assert_eq!((outcome.spin, outcome.lines), (Spin::Full, lines), "depth {depth}");
            assert_eq!(outcome.attack, attack);
        }
    }
}

#[test]
fn digs_down_to_covered_garbage_when_high() {
    let mut rows = vec!["#######..."];
    rows.extend(["#.########"; 13]);
    let mut state = forced(&rows, Piece::J);
    state.garbage_rows = 13;
    assert_eq!(evaluate(&state, Earned::default()).counts.garbage_access_depth, 1);
    for depth in [1, 2] {
        let (_, after, outcome) = best(&state, depth);
        assert_eq!(outcome.lines, 1, "depth {depth}");
        assert_eq!(evaluate(&after, Earned::default()).counts.garbage_access_depth, 0);
    }
}

#[test]
fn cancels_a_lethal_attack_instead_of_stacking() {
    let mut state = with_active(game(&["#########."; 14], 1), Piece::I);
    state.apply(Action::Receive { lines: 8, hole_hint: Some(0) }).unwrap();
    state.apply(Action::Elapse { ms: 500 }).unwrap();
    let fatal = placements(&state).into_iter().filter(|found| {
        let (after, outcome) = play(&state, &found.path);
        outcome.lines == 0 && after.top_out.is_some()
    });
    assert!(fatal.count() > 10, "stacking on loses");
    for depth in [1, 4] {
        let (found, after, outcome) = best(&state, depth);
        assert_eq!((outcome.lines, outcome.attack, outcome.sent), (4, 4, 0), "depth {depth}");
        assert_eq!((after.garbage.lines(), after.top_out), (4, None));
        assert!(found.eval.counts.cancelled_lines >= 4);
    }
}

#[test]
fn keeps_a_back_to_back_chain_alive() {
    let mut rows = vec!["#######..."];
    rows.extend(["#########."; 4]);
    let mut state = with_active(game(&rows, 1), Piece::J);
    state.b2b = 1;
    state.queue[0] = Piece::I;
    for depth in [2, 4] {
        let (found, ..) = best(&state, depth);
        let mut now = state.clone();
        let quad = found.line.iter().any(|choice| {
            let (next, outcome) = choice.play(&now, 600).unwrap();
            now = next;
            assert!(now.b2b > 0, "depth {depth} dropped the chain");
            outcome.lines == 4 && outcome.back_to_back
        });
        assert!(quad, "depth {depth}");
    }
}

/// An empty well with only these pieces visible and an attack that rises after 500 ms.
fn few_pieces(pieces: &[Piece], lines: u16, hole_hint: Option<u8>) -> GameState {
    let mut state = with_active(game(&[], 1), pieces[0]);
    state.queue = pieces[1..].iter().copied().collect();
    state.apply(Action::Receive { lines, hole_hint }).unwrap();
    state
}

#[test]
fn unstable_positions_are_played_on_but_never_past_the_previews() {
    let with = |extension| SearchConfig { depth: 1, ms_per_piece: 300, extension, ..WIDE };
    let calm = forced(&[], Piece::O);
    assert_eq!(run(&calm, &with(2)).moves, run(&calm, &with(0)).moves);
    let mut ready = forced(&T_DOUBLE, Piece::O);
    ready.queue[0] = Piece::T;
    assert_eq!(run(&ready, &with(0)).moves[0].eval.counts.attack_sent, 0);
    assert_eq!(run(&ready, &with(2)).moves[0].eval.counts.attack_sent, 4);

    // Holding here uses the last preview, so no line may be played on.
    let state = few_pieces(&[Piece::L, Piece::O], 4, Some(2));
    let report = run(&state, &with(2));
    assert_eq!(report.moves, run(&state, &with(0)).moves);
    for found in &report.moves {
        let (next, outcome) = found.placement.choice.play(&state, 300).unwrap();
        assert_eq!(found.eval, evaluate(&next, Earned::default().plus(&outcome)));
    }
}

#[test]
fn moves_before_a_rise_do_not_know_the_hole() {
    use Rotation::*;
    let state = few_pieces(&[Piece::Z, Piece::I, Piece::L, Piece::O], 4, None);
    for hole_samples in [3, 10] {
        let config = SearchConfig { depth: 2, ms_per_piece: 300, hole_samples, ..WIDE };
        let report = run(&state, &config);
        let best_i = |facings: [Rotation; 2]| {
            let i =
                |piece: ActivePiece| piece.piece == Piece::I && facings.contains(&piece.rotation);
            report.moves.iter().find(|found| i(found.placement.choice.piece)).unwrap()
        };
        let (flat, upright) = (best_i([North, South]), best_i([East, West]));
        assert_eq!(report.moves[0], *flat);
        assert!(flat.eval.score > upright.eval.score);
        let played = &upright.placement.choice;
        let choice = analyze_choice(&state, played, &config, &mut || false).unwrap();
        assert_eq!((&choice.best, &choice.played), (flat, upright));
        if hole_samples == 10 {
            assert_exact(&state, &report, 300);
        }
    }
}

#[test]
fn settings_without_a_sensible_search_are_refused() {
    let fine = SearchConfig::default();
    let largest = SearchConfig { depth: 32, extension: 32, hole_samples: 10, ..fine };
    let least = SearchConfig { depth: 1, width: 1, extension: 0, hole_samples: 0, ..fine };
    let presets = ["live", "review"].map(|name| SearchConfig::preset(name).unwrap());
    for config in [fine, largest, least, presets[0], presets[1]] {
        assert_eq!(config.check(), Ok(()), "{config:?}");
    }
    for (config, why) in [
        (SearchConfig { width: 0, ..fine }, "width must be at least 1"),
        (SearchConfig { depth: 0, ..fine }, "depth must be 1 to 32"),
        (SearchConfig { depth: 33, ..fine }, "depth must be 1 to 32"),
        (SearchConfig { extension: 33, ..fine }, "extension is above 32"),
        (SearchConfig { hole_samples: 11, ..fine }, "hole_samples is above 10"),
    ] {
        assert_eq!(config.check(), Err(why));
    }
}

#[test]
fn a_node_is_one_evaluated_placement() {
    let state = position("garbage defence", 2);
    let asked = |nodes, analyze: Option<&Move>| {
        let config = SearchConfig { nodes, ..SearchConfig::default() };
        let mut count = 0;
        let mut stop = || {
            count += 1;
            false
        };
        let choice = analyze.and_then(|played| analyze_choice(&state, played, &config, &mut stop));
        if analyze.is_none() {
            search(&state, &config, &mut stop);
        }
        (count, choice)
    };
    for nodes in [0, 1, 50, 333, 5000] {
        assert_eq!(asked(nodes, None).0, nodes, "the whole budget and no more");
    }
    let played = placements(&state)[3].choice;
    let nodes = 40_000;
    let (count, choice) = asked(nodes, Some(&played));
    let spent = choice.unwrap().nodes;
    assert!(spent.iter().all(|&spent| spent <= nodes) && count <= 3 * nodes, "{spent:?} {count}");
}

#[test]
fn hidden_garbage_holes_cannot_change_the_answer() {
    let config = SearchConfig { depth: 3, width: 40, ..SearchConfig::default() };
    let attacked = |seed| {
        let mut state = few_pieces(&[Piece::T, Piece::I, Piece::O, Piece::L], 4, None);
        state.garbage = GarbageQueue::new(seed);
        state.apply(Action::Receive { lines: 4, hole_hint: None }).unwrap();
        state.apply(Action::Elapse { ms: 500 }).unwrap();
        state
    };
    let boards = [2, 4321].map(|seed| play(&attacked(seed), &[Action::HardDrop]).0.board);
    assert_ne!(boards[0], boards[1], "the seeds deal different holes");
    let answers = [2, 4321].map(|seed| {
        let (state, report) = (attacked(seed), run(&attacked(seed), &config));
        let played = &report.moves[1].placement.choice;
        (analyze_choice(&state, played, &config, &mut || false).unwrap(), report)
    });
    assert_eq!(answers[0], answers[1]);
}

#[test]
fn a_cut_off_search_reports_its_last_whole_depth() {
    let state = position("high stack", 1);
    let config = SearchConfig { width: 40, ..SearchConfig::default() };
    let whole: Vec<_> =
        (1..=5).map(|depth| run(&state, &SearchConfig { depth, ..config })).collect();
    assert_eq!(whole.iter().map(|report| report.depth).collect::<Vec<_>>(), [1, 2, 3, 4, 5]);
    let mut depths = Vec::new();
    for limit in [0, 30, 100, 1000, 3000, 6000, 1_000_000] {
        let mut asked = 0;
        let stopped = search(&state, &config, &mut || {
            asked += 1;
            asked > limit
        });
        if let Some(report) = &stopped {
            assert_eq!(report, &whole[report.depth as usize - 1]);
        }
        depths.push(stopped.map_or(0, |report| report.depth));
    }
    assert!(depths.is_sorted() && depths[0] == 0 && depths[6] == 5, "{depths:?}");
    assert!(depths.iter().any(|depth| (1..5).contains(depth)), "{depths:?}");

    let nodes = whole[2].nodes;
    assert_eq!(run(&state, &SearchConfig { nodes, ..config }), whole[2]);
}

#[test]
fn a_choice_compares_both_moves_at_the_same_depth() {
    let state = forced(&T_DOUBLE, Piece::T);
    let config = SearchConfig { depth: 3, width: 80, ..SearchConfig::default() };
    let ask = |played: &Move, config| analyze_choice(&state, played, config, &mut || false);
    let report = run(&state, &config);
    let top = &report.moves[0].placement;
    let flat = |found: &&RootMove| found.placement.choice.piece == ActivePiece::new(Piece::T, 7, 2);
    let wasted = &report.moves.iter().find(flat).unwrap().placement;

    let blunder = ask(&wasted.choice, &config).unwrap();
    assert_eq!((blunder.depth, &blunder.played.placement), (3, wasted));
    assert_eq!(&blunder.best.placement, top);
    assert!(blunder.best.eval.score > blunder.played.eval.score + 300);
    let good = ask(&top.choice, &config).unwrap();
    assert_eq!(good.best, good.played);

    let wide = SearchConfig { depth: 2, ..WIDE };
    for found in run(&state, &wide).moves {
        assert_eq!(ask(&found.placement.choice, &wide).unwrap().played, found);
    }

    let buried = Move { hold: false, piece: ActivePiece::new(Piece::T, 1, 0) };
    let stranger = Move { hold: false, piece: ActivePiece::new(Piece::O, 6, 5) };
    assert_eq!((ask(&buried, &config), ask(&stranger, &config)), (None, None));
}
