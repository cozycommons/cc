mod oracle;

use std::collections::BTreeMap;

use oracle::Oracle;
use tetris_engine::*;

type Seen = BTreeMap<String, u32>;

const PLACEMENTS_PER_HALF: u32 = 50_000;

fn random(seed: &mut u64, below: u32) -> u32 {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 7;
    *seed ^= *seed << 17;
    (*seed >> 32) as u32 % below
}

/// Starting wells: empty, perfect-clear gap, quad well, T double, T triple, cheese and tower.
fn well(kind: u32, seed: &mut u64) -> [[bool; 10]; 40] {
    let hole: [u32; 40] = std::array::from_fn(|_| random(seed, 10));
    let filled = |x: usize, y: usize| match (kind, y) {
        (1, 0..2) => x > 1,
        (2, 0..12) => x != 9,
        (3, 0) | (4, 0 | 2) => x != 4,
        (3, 1) => !(3..6).contains(&x),
        (3, 2) => x == 3,
        (4, 1) => x != 4 && x != 5,
        (4, 4) => x == 4,
        (5, 0..9) => x as u32 != hole[y],
        (6, 0..36) => x == 0,
        _ => false,
    };
    std::array::from_fn(|y| std::array::from_fn(|x| filled(x, y)))
}

fn assert_same(game: &GameState, oracle: &Oracle) {
    for (y, row) in oracle.grid.iter().enumerate() {
        for (x, &filled) in row.iter().enumerate() {
            assert_eq!(game.board.is_filled(x as i8, y as i8), filled, "cell {x},{y}");
        }
        assert_eq!(oracle.garbage[y], y < game.garbage_rows as usize, "garbage row {y}");
    }
    let sorted = |mut cells: Vec<(i32, i32)>| {
        cells.sort_unstable();
        cells
    };
    let active = game.active.map(|p| {
        let cells = p.cells().iter().map(|&(x, y)| (x.into(), y.into())).collect();
        (p.piece, p.spin, sorted(cells))
    });
    assert_eq!(active, oracle.falling.as_ref().map(|p| (p.piece, p.spin, sorted(p.cells()))));
    assert_eq!((game.hold, game.hold_available), (oracle.hold, !oracle.held));
    assert_eq!(game.queue, oracle.next);
    assert_eq!((game.combo, game.b2b, game.top_out), (oracle.combo, oracle.b2b, oracle.over));
    let mut lines = oracle.pending.iter();
    for batch in game.garbage.batches() {
        assert_eq!(u64::from(batch.grace_ms), oracle.grace_left());
        let first = lines.next().unwrap();
        assert_eq!(first.1, batch.hole_hint);
        assert!(lines.by_ref().take(batch.lines as usize - 1).all(|line| line == first));
    }
    assert!(lines.next().is_none());
}

/// Tries random key paths on copies and usually keeps the one that attacks most and stacks best.
fn choose_path(game: &GameState, seed: &mut u64) -> Vec<Action> {
    let keys = [Action::RotateCw, Action::RotateCcw, Action::Left, Action::Right];
    let mut best = (i32::MIN, Vec::new());
    for _ in 0..if random(seed, 5) == 0 { 1 } else { 24 } {
        let mut path = vec![keys[random(seed, 2) as usize]; random(seed, 3) as usize];
        path.extend(vec![keys[2 + random(seed, 2) as usize]; random(seed, 6) as usize]);
        if random(seed, 2) == 0 {
            path.extend(vec![Action::SoftDrop; 12 + random(seed, 9) as usize]);
            path.extend((0..random(seed, 4)).map(|_| keys[random(seed, 4) as usize]));
        }
        path.push(Action::HardDrop);
        let mut trial = game.clone();
        let last = path.iter().map(|&action| trial.apply(action).unwrap()).last();
        let Some(Transition::Locked(lock)) = last else { unreachable!() };
        let stack = |c: &u64| 4 * c.count_ones() as i32 - 5 * (64 - c.leading_zeros() as i32);
        let score =
            40 * i32::from(lock.attack) + trial.board.columns().iter().map(stack).sum::<i32>();
        if score > best.0 {
            best = (score, path);
        }
    }
    best.1
}

#[test]
fn bitboards_match_the_row_grid_for_100_000_placements() {
    let halves = [0, 1 << 20].map(|start| std::thread::spawn(move || compare(start)));
    let seen = halves.map(|half| half.join().unwrap());
    println!("{seen:#?}");
    let expected = "None 1|None 2|None 3|None 4|Mini 1|Full 1|Full 2|Full 3|hold into empty\
        |hold into occupied|back-to-back|perfect clear|partial cancel|full cancel|whole rise\
        |split rise|BlockOut|LockOut|PushedOut";
    for event in expected.split('|') {
        assert!(seen.iter().any(|half| half.contains_key(event)), "never produced {event:?}");
    }
}

/// Applies one action to both engines, compares them, and counts what happened.
fn step(game: &mut GameState, oracle: &mut Oracle, action: Action, seen: &mut Seen) {
    if game.top_out.is_some() {
        return;
    }
    let held = game.hold.map_or("empty", |_| "occupied");
    let result = game.apply(action).unwrap();
    assert_eq!(result, oracle.step(action), "{action:?}");
    assert_same(game, oracle);
    let mut events = vec!["transitions".to_string()];
    events.extend(game.top_out.map(|top_out| format!("{top_out:?}")));
    if (action, result) == (Action::Hold, Transition::Done) {
        events.push(format!("hold into {held}"));
    }
    if let Transition::Locked(lock) = result {
        events.extend(["placements".into(), format!("{:?} {}", lock.spin, lock.lines)]);
        let (cut, left) = (lock.attack > lock.sent, game.garbage.lines() > 0);
        let happened = [
            (lock.back_to_back, "back-to-back"),
            (lock.perfect_clear, "perfect clear"),
            (cut, if left { "partial cancel" } else { "full cancel" }),
            (lock.garbage_risen > 0, if left { "split rise" } else { "whole rise" }),
        ];
        events.extend(happened.iter().filter(|event| event.0).map(|event| event.1.into()));
    }
    for event in events {
        *seen.entry(event).or_default() += 1;
    }
}

/// Plays games of up to 80 pieces, numbered from `first_game`, through both engines.
fn compare(first_game: u32) -> Seen {
    let mut seed = 0x5eed + u64::from(first_game);
    let mut seen = Seen::new();
    for number in first_game.. {
        let grid = well(number % 7, &mut seed);
        let speed = [1000, 1500, 700][random(&mut seed, 3) as usize];
        let rules = Rules { speed_milli: speed.try_into().unwrap(), ..Rules::tetris_friends() };
        let mut game = GameState::new(rules, number);
        let columns = std::array::from_fn(|x| (0..40).map(|y| u64::from(grid[y][x]) << y).sum());
        game.board = Board::from_columns(columns).unwrap();
        let mut oracle = Oracle::new(grid, speed, number);
        let mut dealer = Dealer::new(number);
        for _ in 0..80 {
            while game.queue.len() < 5 && game.top_out.is_none() {
                let piece = dealer.next().unwrap();
                step(&mut game, &mut oracle, Action::Reveal(piece), &mut seen);
            }
            if random(&mut seed, 3) == 0 {
                let hole_hint = (random(&mut seed, 8) == 0).then(|| random(&mut seed, 10) as u8);
                let lines = random(&mut seed, 13) as u16;
                step(&mut game, &mut oracle, Action::Receive { lines, hole_hint }, &mut seen);
            }
            let ms = [0, 333, 334, 499, 500, 501, 714, 715][random(&mut seed, 8) as usize];
            step(&mut game, &mut oracle, Action::Elapse { ms }, &mut seen);
            for _ in 0..if random(&mut seed, 6) == 0 { 2 } else { 0 } {
                step(&mut game, &mut oracle, Action::Hold, &mut seen);
            }
            if game.top_out.is_some() {
                break;
            }
            for action in choose_path(&game, &mut seed) {
                step(&mut game, &mut oracle, action, &mut seen);
            }
        }
        if seen["placements"] >= PLACEMENTS_PER_HALF {
            break;
        }
    }
    seen
}
