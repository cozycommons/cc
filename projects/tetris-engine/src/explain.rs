//! Explains one move against the best move the search finds. The search proposes, the kernel
//! replays both moves, and the sentences use only what the replay showed.

use std::cmp::Reverse;

use serde::{Deserialize, Serialize};

use crate::board::{Board, VISIBLE_HEIGHT, WIDTH};
use crate::eval::{evaluate, Earned, Features, SPAWN_COLUMNS};
use crate::piece::{ActivePiece, Piece, Spin};
use crate::reach::{placements, Move, Placement, Reach};
use crate::ruleset::{friends_attack, Rules};
use crate::search::{analyze_choice, concealed, RootMove, SearchConfig, Stop};
use crate::state::{Action, GameState, LockOutcome, Transition};

/// What the player is ready to work on. Each tier also hears about everything below it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum RankTier {
    /// D and C: holes, flat stacking and clean Quads.
    DC,
    /// B and A: digging, basic T-Spin Doubles, using the previews and back-to-back.
    BA,
    /// T slots, clean wells, parity and planning three pieces ahead.
    S,
    /// Cancel timing, defence and attack.
    SSU,
}

/// Smaller score differences are search noise. A line of attack is worth 100.
pub const NOISE: i32 = 50;
/// Outranks every other reason.
const SURVIVAL: i32 = i32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Grade {
    Optimal,
    NearEqual,
    Inaccuracy,
    Mistake,
    Blunder,
}

macro_rules! facts {
    ($($(#[$doc:meta])* $name:ident $(: $($feature:ident)+)?,)+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
        #[serde(rename_all = "snake_case")]
        pub enum FactKind { $($(#[$doc])* $name,)+ }

        impl FactKind {
            pub const ALL: [Self; [$(stringify!($name)),+].len()] = [$(Self::$name),+];

            fn points(self, points: &Features) -> i32 {
                match self { $(Self::$name => 0 $($(+ points.$feature)+)?,)+ }
            }
        }
    };
}

// Each fact, with the evaluator's features that it accounts for.
facts! {
    /// Empty cells under the stack, not counting garbage rows.
    CoveredHoles: covered_holes hole_cover_depth,
    /// Rows that must clear before every covered hole is open.
    ClearsToReopen,
    /// One while a back-to-back chain is alive.
    BackToBack: b2b_bonus,
    LinesCancelled: cancelled_lines,
    LinesSent: attack_sent,
    /// Garbage rows that rose at this lock.
    GarbageRowsRising,
    /// Garbage rows in the well.
    GarbageRows,
    /// Rows that must clear before the hole of the top garbage row is open.
    GarbageAccess: garbage_access_depth,
    /// Columns three deep or more besides the main well.
    IDependency: i_dependencies,
    Bumpiness: bumpiness,
    /// Difference between dark and light cells of a checkerboard, not counting garbage rows.
    Parity,
    /// The evaluator's squared height above the safe levels.
    HeightDanger: nonlinear_height_danger,
    /// Tallest column plus the garbage still queued.
    PeakHeight,
    /// The same for the columns where pieces spawn.
    SpawnHeight,
    /// Lines that a T could clear next with a full spin, found by moving one there.
    TSpinLines: tspin_slot_potential,
    /// One once the game is lost.
    ToppedOut: top_out,
}

/// Something measured on the boards right after each move locks.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ProvenFact {
    pub kind: FactKind,
    /// Before either move.
    pub before: i32,
    pub played: i32,
    pub best: i32,
    /// `played - best`.
    pub delta: i32,
    /// What the difference is worth to the evaluator. Positive favours the best move.
    pub points: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Played,
    Best,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContinuationKind {
    Quad,
    TSpinSingle,
    TSpinDouble,
    TSpinTriple,
    PerfectClear,
    /// All the garbage rows cleared along the line, given at the last one.
    GarbageDug,
    /// Still alive after this placement, the last one that could be replayed.
    Survives,
    TopsOut,
}

/// Something that happens when the line the search found is replayed with the visible pieces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Continuation {
    pub side: Side,
    pub kind: ContinuationKind,
    /// The placement that does it. The move itself is 1.
    pub placement: u8,
    /// Lines cleared, or garbage rows for `GarbageDug`.
    pub lines: u8,
    /// Attack before cancelling.
    pub attack: u16,
}

/// A replayed placement. Its path works from the state the previous step leaves behind.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Step {
    #[serde(flatten)]
    pub placement: Placement,
    pub outcome: LockOutcome,
}

/// The search's opinion. Unlike the facts it can be wrong.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct EstimatedAdvantage {
    pub grade: Grade,
    /// How far the best move is ahead, never negative.
    pub score_delta: i32,
    /// The moves are equal as far as the search can tell.
    pub about_equal: bool,
    /// Where the difference is at the end of the search. These add up to `score_delta`.
    pub terms: Vec<(&'static str, i32)>,
    /// The points of the proven facts.
    pub explained: i32,
    /// What is left of `score_delta`: later placements and anything that is not a fact here.
    pub unexplained: i32,
    pub depth: u8,
    pub nodes: [u64; 2],
}

macro_rules! topics {
    ($($name:ident $tier:ident $hint:expr,)+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
        #[serde(rename_all = "snake_case")]
        pub enum Topic { $($name,)+ }

        impl Topic {
            /// The lowest rank that hears about it.
            pub fn tier(self) -> RankTier {
                match self { $(Self::$name => RankTier::$tier,)+ }
            }

            fn hint(self) -> Option<&'static str> {
                match self { $(Self::$name => $hint,)+ }
            }
        }
    };
}

// Each topic, the lowest rank that hears about it, and what to show during play. `Verdict` is the
// grade itself, when there is no single cause.
topics! {
    Verdict DC None,
    Survival DC Some("Survive first."),
    Holes DC Some("Don't cover holes."),
    Stacking DC Some("Keep the stack flat."),
    Quad DC Some("Go for the Quad."),
    GarbageAccess BA Some("Dig to the garbage hole."),
    TSpin BA Some("Look for the T-Spin."),
    BackToBack BA Some("Keep back-to-back alive."),
    Planning S Some("Plan with the previews."),
    TSlot S Some("Leave a slot for the T."),
    Well S Some("Keep to one deep well."),
    Parity S None,
    Cancel SSU Some("Cancel the garbage now."),
    Height SSU Some("Bring the stack down."),
    Attack SSU Some("Take the attack now."),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Reason {
    pub topic: Topic,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CoachingReport {
    pub rank: RankTier,
    /// One sentence saying why the best move is better.
    pub headline: Reason,
    /// Everything else this rank should hear, most important first. Empty for equal moves.
    pub bullets: Vec<Reason>,
    /// A few words to show during play. Only for a mistake or worse with a verified reason.
    pub live_hint: Option<&'static str>,
    pub proven_facts: Vec<ProvenFact>,
    pub verified_continuations: Vec<Continuation>,
    pub estimated_advantage: EstimatedAdvantage,
    /// Each line stops where a garbage hole that nobody knows yet rises.
    pub best_line: Vec<Step>,
    pub played_line: Vec<Step>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExplainError {
    UnsupportedRuleset,
    IllegalMove,
    /// The limits in the config, or `stop`, ended the search before one whole depth.
    SearchTooShort,
    /// The kernel disagreed with the search, so there is nothing safe to say.
    ReplayMismatch,
}

/// Compares `played` with the best move. Hidden garbage holes are never used: whatever depends on
/// one is left out of the facts.
pub fn explain_move(
    state: &GameState,
    played: &Move,
    config: &SearchConfig,
    rank: RankTier,
    stop: Stop,
) -> Result<CoachingReport, ExplainError> {
    state.rules.check_supported().map_err(|_| ExplainError::UnsupportedRuleset)?;
    let state = &concealed(state);
    let result = played.play(state, 0).ok_or(ExplainError::IllegalMove)?;
    if !placements(state).iter().any(|p| p.choice.play(state, 0).as_ref() == Some(&result)) {
        return Err(ExplainError::IllegalMove);
    }
    let choice = analyze_choice(state, played, config, stop).ok_or(ExplainError::SearchTooShort)?;
    let follow = |root, side| Replay::follow(state, root, side, config.ms_per_piece);
    let best = follow(&choice.best, Side::Best).ok_or(ExplainError::ReplayMismatch)?;
    let played = follow(&choice.played, Side::Played).ok_or(ExplainError::ReplayMismatch)?;

    let points = [&played, &best].map(|replay| {
        let earned = Earned::default().plus(&replay.steps[0].outcome);
        evaluate(&replay.first, earned).points
    });
    let before = measure(state, &LockOutcome::default(), false);
    let measured = FactKind::ALL.iter().zip(before).zip(played.values.iter().zip(best.values));
    let proven_facts: Vec<_> = measured
        .filter_map(|((&kind, before), (&played, best))| {
            let (before, played, best) = (before?, played?, best?);
            let points = kind.points(&points[1]) - kind.points(&points[0]);
            Some(ProvenFact { kind, before, played, best, delta: played - best, points })
        })
        .collect();

    let score_delta = choice.best.eval.score - choice.played.eval.score;
    let grade = match score_delta {
        _ if choice.best.placement == choice.played.placement => Grade::Optimal,
        ..NOISE => Grade::NearEqual,
        NOISE..150 => Grade::Inaccuracy,
        150..400 => Grade::Mistake,
        _ => Grade::Blunder,
    };
    let explained = proven_facts.iter().map(|fact| fact.points).sum();
    let terms = choice.best.eval.points.named().into_iter().zip(choice.played.eval.points.named());
    let terms = terms.map(|((name, best), (_, played))| (name, best - played));
    let estimated_advantage = EstimatedAdvantage {
        grade,
        score_delta,
        about_equal: grade <= Grade::NearEqual,
        terms: terms.filter(|term| term.1 != 0).collect(),
        explained,
        unexplained: score_delta - explained,
        depth: choice.depth,
        nodes: choice.nodes,
    };
    let [first, second] = [&choice.best, &choice.played].map(|root| &root.placement.choice);
    let name = name(first, name(first, false) == name(second, false));
    let compared = Compared { facts: &proven_facts, best: &best, played: &played, name };
    let (headline, bullets) = compared.speak(rank, &estimated_advantage);
    let live_hint = headline.topic.hint().filter(|_| grade >= Grade::Mistake);
    Ok(CoachingReport {
        rank,
        headline,
        bullets,
        live_hint,
        verified_continuations: [&*best.events, &played.events].concat(),
        proven_facts,
        estimated_advantage,
        best_line: best.steps,
        played_line: played.steps,
    })
}

/// Measures a state right after `outcome`. If garbage rose with a hole nobody knows, whatever
/// depends on where that hole is stays `None`.
fn measure(
    state: &GameState,
    outcome: &LockOutcome,
    hidden: bool,
) -> [Option<i32>; FactKind::ALL.len()] {
    let counts = evaluate(state, Earned::default()).counts;
    let columns = state.board.columns();
    let garbage = u32::from(state.garbage_rows);
    let heights = columns.map(|column| (u64::BITS - column.leading_zeros()) as i32);
    let room = u32::from(Rules::WELL_CAP).saturating_sub(garbage);
    let queued = state.garbage.lines().min(room) as i32;
    let tallest = |heights: &[i32]| heights.iter().max().map_or(0, |height| height + queued);
    let (mut cover, mut imbalance) = (0u64, 0);
    for (x, (column, height)) in columns.iter().zip(heights).enumerate() {
        let holes = !column & !(u64::MAX << height.min(63)) & u64::MAX << garbage;
        if holes != 0 {
            cover |= column & u64::MAX << holes.trailing_zeros();
        }
        let dark = 0x5555_5555_5555_5555 << (x % 2);
        let stack = column >> garbage << garbage;
        imbalance += (stack & dark).count_ones() as i32 - (stack & !dark).count_ones() as i32;
    }
    // Rows that were garbage before keep the top garbage row, whose hole was known.
    let new_garbage = hidden && state.garbage_rows == outcome.garbage_risen;
    let known = |kind| match kind {
        FactKind::GarbageAccess => !new_garbage,
        FactKind::IDependency | FactKind::Bumpiness | FactKind::TSpinLines => !hidden,
        _ => true,
    };
    FactKind::ALL.map(|kind| {
        known(kind).then(|| match kind {
            FactKind::CoveredHoles => counts.covered_holes,
            FactKind::ClearsToReopen => cover.count_ones() as i32,
            FactKind::BackToBack => counts.b2b_bonus,
            FactKind::LinesCancelled => i32::from(outcome.attack - outcome.sent),
            FactKind::LinesSent => outcome.sent.into(),
            FactKind::GarbageRowsRising => outcome.garbage_risen.into(),
            FactKind::GarbageRows => garbage as i32,
            FactKind::GarbageAccess => counts.garbage_access_depth,
            FactKind::IDependency => counts.i_dependencies,
            FactKind::Bumpiness => counts.bumpiness,
            FactKind::Parity => imbalance.abs(),
            FactKind::HeightDanger => counts.nonlinear_height_danger,
            FactKind::PeakHeight => tallest(&heights),
            FactKind::SpawnHeight => tallest(&heights[SPAWN_COLUMNS]),
            FactKind::TSpinLines => t_spin_lines(&state.board),
            FactKind::ToppedOut => state.top_out.is_some().into(),
        })
    })
}

/// The most lines a T could clear right now with a full spin.
fn t_spin_lines(board: &Board) -> i32 {
    let start = ActivePiece::new(Piece::T, WIDTH as i8 / 2 - 1, VISIBLE_HEIGHT as i8);
    if !board.fits(&start.cells()) {
        return 0;
    }
    let spins = Reach::landings_from(board, start).into_iter().filter(|t| t.spin == Spin::Full);
    let clear = |t: ActivePiece| {
        let mut board = *board;
        board.place(&t.cells());
        board.clear_full_rows().count_ones() as i32
    };
    spins.map(clear).max().unwrap_or(0)
}

/// Plays the inputs one at a time. `None` unless each of them does something and the last locks.
fn replay(state: &GameState, path: &[Action], ms: u32) -> Option<(GameState, LockOutcome)> {
    let mut state = state.clone();
    state.apply(Action::Elapse { ms }).ok()?;
    let (last, steering) = path.split_last()?;
    if !steering.iter().all(|&input| state.apply(input) == Ok(Transition::Done)) {
        return None;
    }
    match state.apply(*last) {
        Ok(Transition::Locked(outcome)) => Some((state, outcome)),
        _ => None,
    }
}

/// A line of the search, played again through the kernel.
struct Replay {
    /// The state right after the move itself.
    first: GameState,
    values: [Option<i32>; FactKind::ALL.len()],
    steps: Vec<Step>,
    events: Vec<Continuation>,
    /// False if a hidden hole cut the line short.
    whole: bool,
}

impl Replay {
    /// `None` if the kernel does not confirm the line.
    fn follow(start: &GameState, root: &RootMove, side: Side, ms: u32) -> Option<Self> {
        let mut now = start.clone();
        let mut first = None;
        let (mut steps, mut events) = (Vec::new(), Vec::new());
        let (mut dug, mut last_dig) = (0, None);
        for choice in &root.line {
            let expected = choice.play(&now, ms)?;
            let placement = if steps.is_empty() {
                root.placement.clone()
            } else {
                let mut options = placements(&now).into_iter();
                options.find(|option| option.choice.play(&now, ms).as_ref() == Some(&expected))?
            };
            let (next, outcome) = replay(&now, &placement.path, ms).filter(|r| *r == expected)?;
            steps.push(Step { placement, outcome });

            let placement = steps.len() as u8;
            let at = |kind, lines, attack| Continuation { side, kind, placement, lines, attack };
            events.extend(clear_kind(&outcome).map(|k| at(k, outcome.lines, outcome.attack)));
            let cleared = now.garbage_rows + outcome.garbage_risen - next.garbage_rows;
            if cleared > 0 {
                dug += cleared;
                last_dig = Some(at(ContinuationKind::GarbageDug, dug, 0));
            }
            let hidden = now.garbage.is_unknown(outcome.garbage_risen);
            if next.top_out.is_some() {
                events.push(at(ContinuationKind::TopsOut, 0, 0));
            } else if hidden || steps.len() == root.line.len() {
                events.push(at(ContinuationKind::Survives, 0, 0));
            }
            first.get_or_insert_with(|| (next.clone(), measure(&next, &outcome, hidden)));
            now = next;
            if hidden {
                break;
            }
        }
        events.extend(last_dig);
        let (first, values) = first?;
        Some(Self { first, values, whole: steps.len() == root.line.len(), steps, events })
    }

    fn event(&self, kind: ContinuationKind) -> Option<&Continuation> {
        self.events.iter().find(|event| event.kind == kind)
    }
}

fn clear_kind(outcome: &LockOutcome) -> Option<ContinuationKind> {
    Some(match (outcome.spin, outcome.lines) {
        _ if outcome.perfect_clear => ContinuationKind::PerfectClear,
        (Spin::None, 4) => ContinuationKind::Quad,
        (Spin::Full, 1) => ContinuationKind::TSpinSingle,
        (Spin::Full, 2) => ContinuationKind::TSpinDouble,
        (Spin::Full, 3) => ContinuationKind::TSpinTriple,
        _ => return None,
    })
}

/// Names a move by its columns, or by its exact pose.
fn name(choice: &Move, exact: bool) -> String {
    let cells = choice.piece.shape();
    let play = if choice.hold { "holding, then playing" } else { "playing" };
    let piece = match choice.piece.spin {
        Spin::None => format!("{:?}", choice.piece.piece),
        Spin::Mini => "T-Spin Mini".into(),
        Spin::Full => "T-Spin".into(),
    };
    let columns = match (cells[0].0 + 1, cells[3].0 + 1) {
        (left, right) if left == right => format!("column {left}"),
        (left, right) => format!("columns {left}-{right}"),
    };
    let turned = ["unturned", "turned right", "upside down", "turned left"];
    let turned = turned[choice.piece.rotation as usize];
    let row = cells.iter().map(|cell| cell.1 + 1).min().unwrap_or(0);
    let pose = if exact { format!(" {turned} down in row {row}") } else { String::new() };
    format!("{play} the {piece} in {columns}{pose}")
}

fn count(n: impl Into<i32>, noun: &str) -> String {
    let n = n.into();
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}

/// Both replays and what they proved. Every sentence is written from these alone.
struct Compared<'a> {
    facts: &'a [ProvenFact],
    best: &'a Replay,
    played: &'a Replay,
    name: String,
}

impl Compared<'_> {
    fn fact(&self, kind: FactKind) -> Option<&ProvenFact> {
        self.facts.iter().find(|fact| fact.kind == kind)
    }

    fn speak(&self, rank: RankTier, estimate: &EstimatedAdvantage) -> (Reason, Vec<Reason>) {
        let (name, delta) = (&self.name, estimate.score_delta);
        let verdict = |text| Reason { topic: Topic::Verdict, text };
        if estimate.about_equal {
            let text = match estimate.grade {
                Grade::Optimal => "This is the best move the search found.".into(),
                _ => format!("About equal: the search sees no real difference from {name}."),
            };
            return (verdict(text), Vec::new());
        }
        let mut reasons = self.reasons();
        reasons.retain(|(_, reason)| reason.topic.tier() <= rank);
        for (points, reason) in &mut reasons {
            // What this rank should work on counts double.
            *points = points.saturating_mul(1 + i32::from(reason.topic.tier() == rank));
        }
        reasons.sort_by_key(|(points, _)| Reverse(*points));
        let placements = count(estimate.depth, "placement");
        let lost = estimate.terms.iter().any(|&(name, points)| name == "top_out" && points > 0);
        let cost = verdict(if lost {
            format!("Within {placements} the search expects your move to lose sooner than {name}.")
        } else {
            let ahead = f64::from(delta) / 100.0;
            let less = " The boards right after the moves explain less than half of that.";
            let part = if estimate.explained < delta / 2 { less } else { "" };
            format!(
                "Over {placements} the search puts {name} {ahead:.1} lines of attack ahead.{part}"
            )
        });
        // Nothing smaller than the noise is a reason, and only survival explains a lost game.
        let enough = if lost { SURVIVAL } else { NOISE };
        let clear = reasons.first().is_some_and(|(points, _)| *points >= enough);
        let mut said: Vec<_> = reasons.into_iter().map(|(_, reason)| reason).collect();
        said.insert(if clear { said.len() } else { 0 }, cost);
        (said.remove(0), said)
    }

    /// Everything the best move does better, with its worth in points.
    fn reasons(&self) -> Vec<(i32, Reason)> {
        use FactKind as Fact;
        let name = &self.name;
        let start = name[..1].to_uppercase() + &name[1..];
        let mut found = Vec::new();
        let mut add = |points, topic, text| found.push((points, Reason { topic, text }));
        if let Some(text) = self.outlives(name, &start) {
            add(SURVIVAL, Topic::Survival, text);
        }

        // Only facts where the played move is worse. `sign` is 1 if more is worse, -1 if less is.
        let mut worse = |kind, sign: i32, topic, say: &dyn Fn(i32, i32, i32) -> String| {
            let fact = self.fact(kind).filter(|fact| fact.delta * sign > 0 && fact.points > 0);
            if let Some(&ProvenFact { before, played, best, points, .. }) = fact {
                add(points, topic, say(before, played, best));
            }
        };
        worse(Fact::CoveredHoles, 1, Topic::Holes, &|before, played, best| {
            let clears = self.fact(Fact::ClearsToReopen).map_or(0, |fact| fact.played);
            let (holes, clears) = (count(played, "hole"), count(clears, "line clear"));
            match before + best {
                0 => format!("Your move buries {holes}, {clears} from open; {name} buries none."),
                _ => format!(
                    "Your move leaves {holes} buried in your stack against {best} after {name}; \
                     reopening them all takes {clears}."
                ),
            }
        });
        worse(Fact::Bumpiness, 1, Topic::Stacking, &|_, played, best| {
            let steps = count(played, "step");
            format!("Your surface is rougher: {steps} between columns against {best} after {name}.")
        });
        worse(Fact::GarbageAccess, 1, Topic::GarbageAccess, &|_, played, best| {
            let there = match (self.best.first.garbage_rows, best) {
                (0, _) => "there is no garbage".into(),
                (_, 0) => "it is open".into(),
                _ => format!("it is {best} away"),
            };
            let clears = count(played, "line clear");
            format!("The garbage hole is {clears} away after your move; after {name} {there}.")
        });
        worse(Fact::BackToBack, -1, Topic::BackToBack, &|before, _, _| {
            let [quad, plain] =
                [true, false].map(|b2b| friends_attack(4, Spin::None, b2b, 0, false));
            let kept = match before {
                0 => format!("{start} starts a back-to-back chain"),
                _ => format!("Your move breaks your back-to-back chain; {name} keeps it"),
            };
            format!("{kept}, which makes a Quad worth {quad} lines, not {plain}.")
        });
        worse(Fact::TSpinLines, -1, Topic::TSlot, &|_, played, best| {
            let slot = count(best, "line");
            format!(
                "{start} leaves a slot where a T can spin for {slot}, against {played} after \
                 your move."
            )
        });
        worse(Fact::IDependency, 1, Topic::Well, &|_, played, best| {
            let wells = count(played, "deep column");
            format!(
                "Your move leaves {wells} besides the main well that only an I-piece fills \
                 cleanly, against {best} after {name}."
            )
        });
        worse(Fact::LinesCancelled, -1, Topic::Cancel, &|_, played, best| {
            let [rise, risen] =
                [self.best, self.played].map(|replay| replay.steps[0].outcome.garbage_risen);
            let lines = count(best, "garbage line");
            format!(
                "{start} cancels {lines} and lets {rise} rise; your move cancels {played} and \
                 lets {risen} rise."
            )
        });
        worse(Fact::LinesSent, -1, Topic::Attack, &|_, played, best| {
            format!("{start} sends {} now; your move sends {played}.", count(best, "line"))
        });
        worse(Fact::HeightDanger, 1, Topic::Height, &|_, _, _| {
            let [stack, spawn] = [Fact::PeakHeight, Fact::SpawnHeight]
                .map(|kind| self.fact(kind).map_or([0; 2], |fact| [fact.played, fact.best]));
            format!(
                "With queued garbage your stack would reach row {} and row {} where pieces spawn, \
                 against {} and {} after {name}.",
                stack[0], spawn[0], stack[1], spawn[1]
            )
        });
        if let Some(parity) = self.fact(Fact::Parity).filter(|fact| fact.delta >= 2) {
            let (yours, best) = (parity.played, parity.best);
            let text = format!("Your parity is {yours} cells off, against {best} after {name}.");
            add(0, Topic::Parity, text);
        }

        let most = self.played.steps.iter().map(|step| step.outcome.attack).max().unwrap_or(0);
        for event in &self.best.events {
            use ContinuationKind::*;
            // The further away, the more can go wrong and the less it says about this move.
            let worth = |points: i32| points / i32::from(event.placement);
            let theirs = self.played.event(event.kind);
            let spin = if event.placement > 2 { Topic::Planning } else { Topic::TSpin };
            let (topic, what) = match event.kind {
                Quad => (Topic::Quad, "Quad"),
                PerfectClear => (Topic::Planning, "Perfect Clear"),
                TSpinSingle => (spin, "T-Spin Single"),
                TSpinDouble => (spin, "T-Spin Double"),
                TSpinTriple => (spin, "T-Spin Triple"),
                GarbageDug => {
                    let yours = theirs.map_or(0, |dig| dig.lines);
                    if self.played.whole && event.lines > yours {
                        let rows = count(event.lines, "garbage row");
                        let within = count(event.placement, "placement");
                        let text = format!(
                            "The line after {name} clears {rows} within {within}; the best line \
                             found after your move clears {yours}."
                        );
                        add(worth(35 * i32::from(event.lines - yours)), Topic::GarbageAccess, text);
                    }
                    continue;
                }
                Survives | TopsOut => continue,
            };
            let first = self.best.event(event.kind) == Some(event);
            if !first || theirs.is_some() || event.attack <= most {
                continue;
            }
            let when = match event.placement - 1 {
                0 => format!("is a {what} right now"),
                after => {
                    let pieces = count(after, "piece");
                    format!("leads to a {what} {pieces} later, using pieces you can see")
                }
            };
            let whole = self.played.whole;
            let yours = if whole { "; the best line found after your move has none" } else { "" };
            let points = worth(100 * i32::from(event.attack - most));
            add(points, topic, format!("{start} {when}{yours}."));
        }
        found
    }

    /// When the played line tops out and what the best move does instead, if that is any better.
    fn outlives(&self, name: &str, start: &str) -> Option<String> {
        let lost = self.played.event(ContinuationKind::TopsOut)?.placement;
        let end = |kind| self.best.event(kind).map(|event| event.placement);
        let best = match (end(ContinuationKind::Survives), end(ContinuationKind::TopsOut)) {
            (Some(last), _) if last >= lost => {
                format!("is still alive after {}", count(last, "placement"))
            }
            (_, Some(last)) if last > lost => format!("lasts until placement {last}"),
            _ => return None,
        };
        let rising = match self.played.steps[lost as usize - 1].outcome.garbage_risen {
            0 => String::new(),
            rows => format!(", letting {} rise", count(rows, "garbage row")),
        };
        Some(match lost {
            1 => format!("Your move tops out at once{rising}; {name} {best}."),
            _ => format!(
                "{start} {best}; the best line found after your move tops out on placement \
                 {lost}{rising}."
            ),
        })
    }
}
