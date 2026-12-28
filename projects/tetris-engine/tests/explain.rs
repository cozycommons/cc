mod corpus;

use corpus::{forced, game, position, with_active, REGIMES, T_DOUBLE};
use tetris_engine::wasm::{analyze_choice_json, explain_move_json, search_json};
use tetris_engine::*;
use ContinuationKind as Kind;
use RankTier::*;

fn quick() -> SearchConfig {
    SearchConfig { depth: 3, width: 20, extension: 1, ..SearchConfig::default() }
}

/// Measures one fact cell by cell, sharing nothing with `explain`.
fn recount(kind: FactKind, start: &GameState, state: &GameState, outcome: &LockOutcome) -> i32 {
    let filled = |x: usize, y: i32| state.board.is_filled(x as i8, y as i8);
    let garbage = i32::from(state.garbage_rows);
    let height: [i32; 10] =
        std::array::from_fn(|x| (0..64).rev().find(|&y| filled(x, y)).map_or(0, |y| y + 1));
    let hole = |x: usize, y| y >= garbage && y < height[x] && !filled(x, y);
    let cells = |state: &GameState| -> i32 {
        state.board.columns().iter().map(|column| column.count_ones() as i32).sum()
    };
    let gap = |x: usize| {
        let left = if x == 0 { i32::MAX } else { height[x - 1] };
        left.min(*height.get(x + 1).unwrap_or(&i32::MAX)) - height[x]
    };
    let well = (0..10).max_by_key(|&x| gap(x)).unwrap();
    let others: Vec<usize> = (0..10).filter(|&x| x != well).collect();
    let queued = (state.garbage.lines() as i32).min(20 - garbage);
    let peak = |columns: std::ops::Range<usize>| height[columns].iter().max().unwrap() + queued;
    let locked = i32::from(start != state);
    let risen = (cells(state) - cells(start) - 4 * locked + 10 * i32::from(outcome.lines)) / 9;
    let sum = |of: &dyn Fn(usize, i32) -> i32| {
        (0..10).map(|x| (0..64).map(|y| of(x, y)).sum::<i32>()).sum::<i32>()
    };
    use FactKind::*;
    match kind {
        CoveredHoles => sum(&|x, y| hole(x, y).into()),
        ClearsToReopen => {
            let covers = |x, y| filled(x, y) && (0..y).any(|below| hole(x, below));
            (0..64).filter(|&y| (0..10).any(|x| covers(x, y))).count() as i32
        }
        BackToBack => (state.b2b > 0).into(),
        LinesCancelled => start.garbage.lines() as i32 - state.garbage.lines() as i32 - risen,
        LinesSent => outcome.sent.into(),
        GarbageRowsRising => risen,
        GarbageRows => garbage,
        GarbageAccess => {
            let open = (0..10).filter(|&x| garbage > 0 && !filled(x, garbage - 1));
            let cover = open.map(|x| (garbage..64).filter(|&y| filled(x, y)).count() as i32);
            cover.min().unwrap_or(0)
        }
        IDependency => others.iter().filter(|&&x| gap(x) >= 3).count() as i32,
        Bumpiness => others.windows(2).map(|x| (height[x[0]] - height[x[1]]).abs()).sum(),
        Parity => {
            let sign = |x: usize, y| if (x as i32 + y) % 2 == 0 { 1 } else { -1 };
            sum(&|x, y| if y >= garbage && filled(x, y) { sign(x, y) } else { 0 }).abs()
        }
        HeightDanger => (peak(0..10) - 12).max(0).pow(2) + 2 * (peak(3..7) - 9).max(0).pow(2),
        PeakHeight => peak(0..10),
        SpawnHeight => peak(3..7),
        TSpinLines => {
            let mut next = GameState::new(state.rules, 0);
            next.board = state.board;
            for piece in [Piece::T, Piece::O] {
                next.apply(Action::Reveal(piece)).unwrap();
            }
            let spins = placements(&next).into_iter().filter(|p| p.choice.piece.spin == Spin::Full);
            spins.map(|p| p.choice.play(&next, 0).unwrap().1.lines.into()).max().unwrap_or(0)
        }
        ToppedOut => state.top_out.is_some().into(),
        SurgeCharge | SurgeSent | OpenerCancelled => unreachable!("{kind:?} is for League"),
    }
}

/// Replays a line input by input on the real state, whose hidden holes `explain` never saw.
fn follow(state: &GameState, side: Side, line: &[Step]) -> (Vec<Continuation>, GameState) {
    let (mut now, mut first, mut found, mut dug) = (state.clone(), None, Vec::new(), None);
    for (index, Step { placement, outcome }) in line.iter().enumerate() {
        let before = now.clone();
        now.apply(Action::Elapse { ms: 600 }).unwrap();
        let locked = placement.path.iter().map(|&input| now.apply(input).unwrap()).last();
        assert_eq!(locked, Some(Transition::Locked(*outcome)));
        let (placement, lines, attack) = (index as u8 + 1, outcome.lines, outcome.attack);
        let mut add = |kind, lines, attack| {
            found.push(Continuation { side, kind, placement, lines, attack });
        };
        match (now.board.is_empty(), outcome.spin, lines) {
            (true, ..) => add(Kind::PerfectClear, lines, attack),
            (_, Spin::None, 4) => add(Kind::Quad, 4, attack),
            (_, Spin::Full, 1) => add(Kind::TSpinSingle, 1, attack),
            (_, Spin::Full, 2) => add(Kind::TSpinDouble, 2, attack),
            (_, Spin::Full, 3) => add(Kind::TSpinTriple, 3, attack),
            _ => {}
        }
        if now.top_out.is_some() {
            add(Kind::TopsOut, 0, 0);
        } else if placement as usize == line.len() {
            add(Kind::Survives, 0, 0);
        }
        let rows = before.garbage_rows + outcome.garbage_risen - now.garbage_rows;
        if rows > 0 {
            let lines = rows + dug.map_or(0, |dug: Continuation| dug.lines);
            dug = Some(Continuation { side, kind: Kind::GarbageDug, placement, lines, attack: 0 });
        }
        first.get_or_insert_with(|| now.clone());
    }
    found.extend(dug);
    (found, first.unwrap())
}

/// Explains the move and checks every claim in the report.
fn explain(state: &GameState, played: &Move, rank: RankTier) -> CoachingReport {
    let report = explain_move(state, played, &quick(), rank, &mut || false).unwrap();
    let (mut events, best) = follow(state, Side::Best, &report.best_line);
    let (more, after) = follow(state, Side::Played, &report.played_line);
    events.extend(more);
    assert_eq!(report.verified_continuations, events);
    assert_eq!(after, played.play(state, 600).unwrap().0);

    let [yours, theirs] = [&report.played_line, &report.best_line].map(|line| line[0].outcome);
    let delta = |kind| report.proven_facts.iter().find(|f| f.kind == kind).map_or(0, |f| f.delta);
    for kind in FactKind::ALL {
        match report.proven_facts.iter().find(|fact| fact.kind == kind) {
            Some(fact) => {
                let none = LockOutcome::default();
                let boards = [(state, &none), (&after, &yours), (&best, &theirs)];
                let [before, yours, best] =
                    boards.map(|(board, outcome)| recount(kind, state, board, outcome));
                let claimed = [fact.before, fact.played, fact.best, fact.delta];
                assert_eq!(claimed, [before, yours, best, yours - best], "{kind:?}");
            }
            None if matches!(
                kind,
                FactKind::SurgeCharge | FactKind::SurgeSent | FactKind::OpenerCancelled
            ) => {}
            None => assert!(
                yours.garbage_risen + theirs.garbage_risen > 0
                    && state.garbage.batches().any(|batch| batch.hole_hint.is_none()),
                "{kind:?} is missing"
            ),
        }
    }

    let estimate = &report.estimated_advantage;
    assert_eq!(estimate.terms.iter().map(|term| term.1).sum::<i32>(), estimate.score_delta);
    assert_eq!(estimate.explained + estimate.unexplained, estimate.score_delta);
    assert_eq!(estimate.about_equal, estimate.grade <= Grade::NearEqual);
    if estimate.about_equal {
        assert_eq!((report.headline.topic, report.live_hint), (Topic::Verdict, None));
        assert!(report.bullets.is_empty() && estimate.score_delta < 50);
    }
    for reason in report.bullets.iter().chain([&report.headline]) {
        assert!(reason.topic.tier() <= rank, "{reason:?} at {rank:?}");
        for (words, backed) in [
            ("T-Spin", rank > DC),
            ("bur", delta(FactKind::CoveredHoles) > 0),
            ("I-piece", delta(FactKind::IDependency) > 0),
            ("garbage hole", delta(FactKind::GarbageAccess) > 0),
            ("breaks", state.b2b > 0 && after.b2b == 0 && best.b2b > 0),
            ("cancels", delta(FactKind::LinesCancelled) < 0),
            ("sends", delta(FactKind::LinesSent) < 0),
            ("Surge", false),
            ("All-Mini", false),
            ("180", false),
        ] {
            assert!(backed || !reason.text.contains(words), "{reason:?}");
        }
    }
    report
}

/// The first placement whose result passes.
fn find(state: &GameState, wanted: impl Fn(&GameState) -> bool) -> Move {
    let mut moves = placements(state).into_iter().map(|placement| placement.choice);
    moves.find(|choice| wanted(&choice.play(state, 600).unwrap().0)).unwrap()
}

#[test]
fn every_claim_survives_an_independent_replay() {
    let mut topics = Vec::new();
    let mut states: Vec<_> =
        REGIMES.iter().flat_map(|regime| (0..8).map(|seed| position(regime, seed))).collect();
    for seed in 1..9 {
        states.push(game(&["#########."; 4], seed));
        states.last_mut().unwrap().garbage_rows = [0, 4][seed as usize % 2];
    }
    states.push(forced(&T_DOUBLE[1..], Piece::I));
    states.last_mut().unwrap().queue[0] = Piece::T;
    for (seed, mut state) in states.into_iter().enumerate() {
        state.b2b = u16::from(seed % 3 == 0);
        let moves = placements(&state);
        for (index, rank) in [DC, BA, S, SSU, SSU, SSU].into_iter().enumerate() {
            let played = &moves[(index * 7919 + seed * 31) % moves.len()].choice;
            let report = explain(&state, played, rank);
            topics.extend(report.bullets.iter().chain([&report.headline]).map(|r| r.topic));
        }
    }
    use Topic::*;
    let stack = [Holes, Stacking, GarbageAccess, TSlot, Well, Parity, Height];
    let play = [Verdict, Quad, TSpin, BackToBack, Planning, Attack];
    let silent: Vec<_> = stack.iter().chain(&play).filter(|t| !topics.contains(t)).collect();
    assert!(silent.is_empty(), "nothing said about {silent:?}");
}

#[test]
fn a_hidden_hole_never_changes_or_enters_the_report() {
    let attacked = |seed| {
        let mut state = game(&["####...###", "#########."], 3);
        state.garbage = GarbageQueue::new(seed);
        for lines in [2, 3] {
            state.apply(Action::Receive { lines, hole_hint: None }).unwrap();
        }
        state
    };
    for played in placements(&attacked(0)).iter().step_by(5) {
        let reports = [1, 2, 77, 4321].map(|s| explain(&attacked(s), &played.choice, SSU));
        assert!(reports.iter().all(|report| *report == reports[0]));
    }
}

#[test]
fn the_same_mistake_is_explained_for_the_rank() {
    let mut state = forced(&T_DOUBLE, Piece::T);
    state.apply(Action::Receive { lines: 4, hole_hint: Some(0) }).unwrap();
    let played = find(&state, |after| evaluate(after, Earned::default()).counts.covered_holes > 3);
    let [low, middle, high] = [DC, BA, SSU].map(|rank| explain(&state, &played, rank));
    assert_eq!(low.proven_facts, high.proven_facts);
    assert!(low.headline.text.contains("after playing the T in columns 4-6"), "{low:?}");
    let topics = [&low, &middle, &high].map(|report| report.headline.topic);
    assert_eq!(topics, [Topic::Holes, Topic::TSpin, Topic::Cancel]);
    assert_eq!(high.live_hint, Some("Cancel the garbage now."));
}

#[test]
fn equal_moves_are_left_alone() {
    let state = forced(&[], Piece::O);
    let grade = |m: &Placement| explain(&state, &m.choice, SSU).estimated_advantage.grade;
    let grades: Vec<_> = placements(&state).iter().map(grade).collect();
    assert!(grades.contains(&Grade::Optimal) && grades.contains(&Grade::NearEqual), "{grades:?}");
}

/// Lethal garbage that rises at the second lock, and a move that does not prepare for it.
fn siege() -> (GameState, Move) {
    let mut state = with_active(game(&["#########."; 14], 1), Piece::I);
    state.rules.speed_milli = 500.try_into().unwrap();
    state.apply(Action::Receive { lines: 8, hole_hint: Some(0) }).unwrap();
    let doomed = find(&state, |after| after.board.columns()[9] == 1 << 14);
    (state, doomed)
}

#[test]
fn a_lost_game_outranks_everything() {
    let mut state = with_active(game(&["#########."; 14], 1), Piece::I);
    state.apply(Action::Receive { lines: 8, hole_hint: None }).unwrap();
    let fatal = find(&state, |after| after.top_out.is_some());
    let (siege, doomed) = siege();
    let cases = [(&state, fatal, "tops out at once"), (&siege, doomed, "tops out on placement 2")];
    for (rank, (state, played, says)) in [DC, SSU].into_iter().flat_map(|r| cases.map(|c| (r, c))) {
        let CoachingReport { headline, live_hint, .. } = explain(state, &played, rank);
        assert_eq!((headline.topic, live_hint), (Topic::Survival, Some("Survive first.")));
        assert!(headline.text.contains(says), "{headline:?}");
        assert!(headline.text.contains("letting 8 garbage rows rise"), "{headline:?}");
    }
}

#[test]
fn a_t_slot_counts_only_if_a_t_can_get_there_from_its_spawn() {
    // A T could spin in from the row above, but it spawns one lower, between the walls.
    let mut rows = vec!["......#..#", "......#...", "##.#..#.#.", "#.##..#..."];
    rows.extend(["#########."; 16]);
    let state = game(&rows, 1);
    let facts = explain(&state, &placements(&state)[0].choice, SSU).proven_facts;
    assert!(facts.iter().any(|fact| fact.kind == FactKind::TSpinLines && fact.before == 0));
}

#[test]
fn placements_played_on_for_count_in_the_horizon() {
    let (state, doomed) = siege();
    let config = SearchConfig { depth: 1, ..quick() };
    let report = explain_move(&state, &doomed, &config, DC, &mut || false).unwrap();
    assert_eq!((report.played_line.len(), report.estimated_advantage.horizon), (1, 2));
    assert!(report.headline.text.starts_with("Within 2 placements"), "{:?}", report.headline);
}

#[test]
fn bad_requests_are_refused() {
    let state = forced(&T_DOUBLE, Piece::T);
    let top = ActivePiece::new(Piece::T, 7, 2);
    let ask = |state: &GameState, piece, nodes| {
        let config = SearchConfig { nodes, ..quick() };
        explain_move(state, &Move { hold: false, piece }, &config, DC, &mut || false).unwrap_err()
    };
    let league = GameState { rules: Rules::tetrio_league(1), ..state.clone() };
    assert_eq!(ask(&league, top, 9999), ExplainError::UnsupportedRuleset);
    assert_eq!(ask(&state, top, 1), ExplainError::SearchTooShort);
    assert_eq!(ask(&state, ActivePiece::new(Piece::T, 1, 0), 9999), ExplainError::IllegalMove);

    let base = r#"{"state":{"ruleset":"tetris_friends","board":[".##......."],"active":"T","queue":["I"]},"config":{"depth":1}}"#;
    assert!(search_json(base).starts_with(r#"{"ok":"#), "{}", search_json(base));
    for (from, to) in [
        ("tetris_friends", "tetrio_league"),
        (".##.......", "##########"),
        (".##.......", "###"),
        (r#""active":"T""#, r#""active":"Q""#),
        (r#""depth":1"#, r#""depth":200"#),
        (r#""depth":1"#, r#""depth":0"#),
        (r#""depth":1"#, r#""width":0"#),
        (r#""depth":1"#, r#""dept":1"#),
        (r#""queue""#, r#""garbage_rows":2,"queue""#),
        (r#""queue""#, r#""last_hole":10,"queue""#),
        (r#""queue""#, r#""garbage":[{"lines":4,"grace_ms":0,"hole_hint":99}],"queue""#),
        ("}}", ""),
    ] {
        let reply = search_json(&base.replacen(from, to, 1));
        assert!(reply.starts_with(r#"{"error":"#), "{from} -> {to}: {reply}");
    }
    let missing = [analyze_choice_json, explain_move_json].map(|call| call(base));
    assert!(missing.iter().all(|reply| reply.contains("is missing")), "{missing:?}");
}
