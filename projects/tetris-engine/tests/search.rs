mod corpus;

use std::collections::HashMap;

use corpus::{forced, game, position, with_active, REGIMES, T_DOUBLE, T_TRIPLE};
use tetris_engine::*;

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
    let best = run(state, &SearchConfig { depth, ..SearchConfig::default() }).moves.remove(0);
    let (after, outcome) = play(state, &best.placement.path);
    (best, after, outcome)
}

#[test]
fn every_path_replays_to_its_placement() {
    let mut replayed = 0;
    for state in positions() {
        for Placement { choice, path } in placements(&state) {
            let (after, outcome) = play(&state, &path);
            assert_eq!(Some((after, outcome)), choice.play(&state, 0));
            assert_eq!(outcome.spin, choice.piece.spin);
            assert_eq!(path.contains(&Action::Hold), choice.hold);

            let mut landing = state.clone();
            for &input in &path[..path.len() - 1] {
                landing.apply(input).unwrap();
            }
            while landing.apply(Action::SoftDrop) == Ok(Transition::Done) {}
            assert_eq!(landing.active, Some(choice.piece));
            replayed += 1;
        }
    }
    assert!(replayed > 4000, "{replayed}");
}

/// Floods the kernel itself one input at a time, and locks from every pose it meets.
#[test]
fn placements_are_complete_and_as_short_as_possible() {
    use Action::*;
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
        for placement in placements(&state) {
            let (after, outcome) = play(&state, &placement.path);
            let old = found.insert((after.key(), outcome.spin), placement.path.len());
            assert_eq!(old, None, "listed twice");
        }
        assert!(found == expected, "{} found, {} expected", found.len(), expected.len());
    }
}

#[test]
fn starting_just_above_the_stack_misses_nothing() {
    let sorted = |landings: Vec<ActivePiece>| {
        let mut keys: Vec<_> = landings
            .iter()
            .map(|piece| {
                let mut cells = piece.cells();
                cells.sort_unstable();
                (cells, piece.spin as u8)
            })
            .collect();
        keys.sort_unstable();
        keys
    };
    for state in positions() {
        for piece in Piece::ALL {
            let start = ActivePiece::new(piece, 4, 19);
            if state.board.fits(&start.cells()) {
                let slow = Reach::explore(&state.board, start).landings().collect();
                assert_eq!(sorted(Reach::landings_from(&state.board, start)), sorted(slow));
            }
        }
    }
}

#[test]
fn equal_cells_with_different_spins_stay_apart() {
    let rows = ["....#.....", "..........", "...#.#....", "..........", "...#......"];
    let found = placements(&with_active(game(&rows, 1), Piece::T));
    let mut spins: HashMap<_, Vec<Spin>> = HashMap::new();
    for Placement { choice, .. } in found.iter().filter(|found| !found.choice.hold) {
        let mut cells = choice.piece.cells();
        cells.sort_unstable();
        spins.entry(cells).or_default().push(choice.piece.spin);
    }
    let both = |spins: &Vec<Spin>| spins.contains(&Spin::Mini) && spins.contains(&Spin::Full);
    assert!(spins.values().any(both), "{spins:?}");
}

#[test]
fn holding_uses_a_preview_only_when_the_slot_is_empty() {
    let mut state = game(&[], 1);
    let next = |state: &GameState| {
        let held = placements(state).into_iter().find(|found| found.choice.hold);
        held.map(|held| (held.choice.piece.piece, play(state, &held.path).0.queue.len()))
    };
    assert_eq!(next(&state), Some((state.queue[0], 3)));
    state.hold = Some(Piece::S);
    assert_eq!(next(&state), Some((Piece::S, 4)));
    state.hold = state.active.map(|active| active.piece);
    assert_eq!(next(&state), None, "a twin in the same place adds nothing");
    state.hold_available = false;
    state.hold = Some(Piece::S);
    assert_eq!(next(&state), None);
}

/// The value of every first move by trying everything, or the final evaluation at depth zero.
fn exhaust(state: &GameState, earned: Earned, depth: u8, ms: u32) -> i32 {
    if state.top_out.is_some() || depth == 0 {
        return evaluate(state, earned).score + WEIGHTS.top_out * i32::from(depth);
    }
    let values = placements(state).into_iter().map(|found| {
        let (next, outcome) = found.choice.play(state, ms).unwrap();
        exhaust(&next, earned.plus(&outcome), depth - 1, ms)
    });
    values.max().unwrap()
}

#[test]
fn a_wide_beam_agrees_with_exhaustive_search() {
    let wide = SearchConfig { width: 1 << 30, extension: 0, ..SearchConfig::default() };
    let known_holes = |mut state: GameState| {
        if state.garbage.lines() > 0 {
            state.garbage = GarbageQueue::new(0);
            state.apply(Action::Receive { lines: 4, hole_hint: Some(6) }).unwrap();
        }
        state
    };
    for regime in REGIMES {
        for seed in 0..4 {
            let state = known_holes(position(regime, seed));
            for depth in [1, 2] {
                let report = run(&state, &SearchConfig { depth, ..wide });
                assert_eq!(report.moves.len(), placements(&state).len());
                for found in &report.moves {
                    let (next, outcome) = found.placement.choice.play(&state, 600).unwrap();
                    let earned = Earned::default().plus(&outcome);
                    assert_eq!(found.eval.score, exhaust(&next, earned, depth - 1, 600));
                    assert_eq!(found.eval.score, found.eval.points.total());
                }
                assert!(report.moves.is_sorted_by_key(|found| -found.eval.score));
            }
        }
    }
    let state = position("T-spin tuck", 0);
    let report = run(&state, &SearchConfig { depth: 3, ..wide });
    assert_eq!(report.moves[0].eval.score, exhaust(&state, Earned::default(), 3, 600));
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
    let mut now = state.clone();
    for choice in best(&state, 4).0.line {
        now = choice.play(&now, 600).unwrap().0;
    }
    assert!(now.garbage_rows < 13, "the opened hole gets used");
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
    let cheap = |found: &Placement| play(&state, &found.path).1.lines == 1;
    assert!(placements(&state).iter().any(cheap), "a single is on offer");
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

#[test]
fn unstable_leaves_are_played_on() {
    let config = SearchConfig { depth: 1, ..SearchConfig::default() };
    let length = |state: &GameState| run(state, &config).moves[0].line.len();
    let calm = with_active(game(&[], 1), Piece::O);
    assert_eq!(length(&calm), 1);
    let mut rising = calm.clone();
    rising.apply(Action::Receive { lines: 20, hole_hint: Some(0) }).unwrap();
    assert_eq!(length(&rising), 3);
    let mut ready = forced(&T_DOUBLE, Piece::O);
    ready.queue[0] = Piece::T;
    assert!(length(&ready) > 1);
}

#[test]
fn hidden_garbage_holes_cannot_change_the_answer() {
    let config = SearchConfig { depth: 3, width: 40, ..SearchConfig::default() };
    let attacked = |seed| {
        let mut state = with_active(game(&["##......##", "####..####"], 1), Piece::T);
        state.garbage = GarbageQueue::new(seed);
        state.apply(Action::Receive { lines: 4, hole_hint: None }).unwrap();
        state.apply(Action::Elapse { ms: 500 }).unwrap();
        state
    };
    let boards = [2, 4321].map(|seed| play(&attacked(seed), &[Action::HardDrop]).0.board);
    assert_ne!(boards[0], boards[1], "the seeds deal different holes");
    assert_eq!(run(&attacked(2), &config), run(&attacked(4321), &config));
}

#[test]
fn every_line_ends_with_the_visible_pieces() {
    let config = SearchConfig { depth: 9, width: 10, extension: 0, ..SearchConfig::default() };
    for (hold, depth) in [(None, 5), (Some(Piece::O), 6)] {
        let state = GameState { hold, ..game(&[], 1) };
        let report = run(&state, &config);
        assert_eq!(report.depth, depth);
        assert!(report.moves.iter().all(|found| found.line.len() == depth as usize));
    }
}

#[test]
fn a_cut_off_search_reports_its_last_whole_depth() {
    let state = position("high stack", 1);
    let config = SearchConfig { width: 40, ..SearchConfig::default() };
    let whole: Vec<_> =
        (1..=5).map(|depth| run(&state, &SearchConfig { depth, ..config })).collect();
    assert_eq!(whole.iter().map(|report| report.depth).collect::<Vec<_>>(), [1, 2, 3, 4, 5]);
    let mut depths = Vec::new();
    for limit in [0, 1, 30, 80, 150, 300, 10_000] {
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

    let nodes = whole[2].nodes + 1;
    assert_eq!(run(&state, &SearchConfig { nodes, ..config }), whole[2]);
    assert_eq!(search(&state, &SearchConfig { nodes: 0, ..config }, &mut || false), None);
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

    let wide = SearchConfig { depth: 2, width: 1 << 30, ..config };
    for found in run(&state, &wide).moves {
        assert_eq!(ask(&found.placement.choice, &wide).unwrap().played, found);
    }

    let mut same_result = top.choice;
    same_result.piece.fifth_kick ^= true;
    assert_eq!(&ask(&same_result, &config).unwrap().played.placement, top);
    let buried = Move { hold: false, piece: ActivePiece::new(Piece::T, 1, 0) };
    let stranger = Move { hold: false, piece: ActivePiece::new(Piece::O, 6, 5) };
    assert_eq!((ask(&buried, &config), ask(&stranger, &config)), (None, None));
}
