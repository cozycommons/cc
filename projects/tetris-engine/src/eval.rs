use std::ops::AddAssign;

use serde::{Deserialize, Serialize};

use crate::board::{Board, VISIBLE_HEIGHT, WIDTH};
use crate::ruleset::Rules;
use crate::state::{GameState, LockOutcome};

macro_rules! features {
    ($($(#[$doc:meta])* $name:ident: $weight:literal,)+) => {
        /// One number for each thing the evaluator looks at.
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(deny_unknown_fields)]
        pub struct Features {
            $($(#[$doc])* pub $name: i32,)+
        }

        /// Points for one unit of each feature. A line of attack is worth 100.
        pub const WEIGHTS: Features = Features { $($name: $weight,)+ };

        impl Features {
            pub const COUNT: usize = [$($weight),+].len();

            pub fn named(&self) -> [(&'static str, i32); Self::COUNT] {
                [$((stringify!($name), self.$name)),+]
            }

            /// The reverse of `named`: the values in the order the fields are declared.
            pub fn from_values(values: [i32; Self::COUNT]) -> Self {
                let [$($name),+] = values;
                Self { $($name),+ }
            }

            /// These counts turned into points.
            pub fn weighted(&self) -> Self {
                self.weighted_by(&WEIGHTS)
            }

            pub fn weighted_by(&self, weights: &Weights) -> Self {
                Self { $($name: self.$name * weights.$name,)+ }
            }

            pub fn total(&self) -> i32 {
                0 $(+ self.$name)+
            }

            pub(crate) fn divided(&self, by: i32) -> Self {
                Self { $($name: self.$name / by,)+ }
            }
        }

        impl AddAssign for Features {
            fn add_assign(&mut self, other: Self) {
                $(self.$name += other.$name;)+
            }
        }
    };
}

features! {
    /// Empty cells under the stack, not counting garbage rows.
    covered_holes: -70,
    /// Rows to clear before the top hole of each column opens, not counting garbage rows.
    hole_cover_depth: -15,
    /// Height steps between neighbouring columns, skipping the main well.
    bumpiness: -9,
    /// Columns at least three deep, besides the main well, that only an I fills cleanly.
    i_dependencies: -45,
    /// Depth of the main well, up to four.
    well_depth: 12,
    /// Rows to clear before the hole of the top garbage row opens.
    garbage_access_depth: -35,
    /// The best open T slot: one, plus each line a T would clear there.
    tspin_slot_potential: 45,
    /// Lines sent to the opponent on the way here.
    attack_sent: 100,
    /// One while a back-to-back chain is alive. Its extra lines are already in the attack.
    b2b_bonus: 120,
    /// Clears in a row that the next clear would build on.
    combo_bonus: 15,
    /// Perfect clears on the way here, on top of the lines they sent.
    pc_bonus: 200,
    /// Incoming garbage lines cancelled on the way here.
    cancelled_lines: 90,
    /// Squared height above safe levels, counting garbage that is about to rise. The columns
    /// where pieces spawn count double and from lower down.
    nonlinear_height_danger: -12,
    /// Zero while alive, and higher the sooner the game was lost.
    top_out: -1_000_000,
}

/// Points for one unit of each feature. As JSON every field must be given.
pub type Weights = Features;

impl Weights {
    pub const LIMIT: i32 = 10_000;

    /// Whether scores cannot overflow. `top_out` may be a hundred times larger than the rest.
    pub fn within_limits(&self) -> bool {
        let rest = Self { top_out: self.top_out / 100, ..*self };
        rest.named().iter().all(|weight| weight.1.unsigned_abs() <= Self::LIMIT as u32)
    }
}

/// What a line of play has gained so far. The rest of the evaluation depends only on the state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Earned {
    pub sent: i32,
    pub cancelled: i32,
    pub perfect_clears: i32,
}

impl Earned {
    #[cfg(test)]
    pub(crate) fn breakdown(self) -> EvalBreakdown {
        EvalBreakdown::new(self.counts())
    }

    pub(crate) fn counts(self) -> Features {
        Features {
            attack_sent: self.sent,
            cancelled_lines: self.cancelled,
            pc_bonus: self.perfect_clears,
            ..Features::default()
        }
    }

    #[must_use]
    pub fn plus(self, outcome: &LockOutcome) -> Self {
        Self {
            sent: self.sent + i32::from(outcome.sent),
            cancelled: self.cancelled + i32::from(outcome.cancelled()),
            perfect_clears: self.perfect_clears + i32::from(outcome.perfect_clear),
        }
    }
}

/// `score` is always exactly `points.total()`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct EvalBreakdown {
    pub counts: Features,
    pub points: Features,
    pub score: i32,
}

impl EvalBreakdown {
    pub fn new(counts: Features) -> Self {
        Self::scored(counts, &WEIGHTS)
    }

    pub fn scored(counts: Features, weights: &Weights) -> Self {
        let points = counts.weighted_by(weights);
        Self { counts, points, score: points.total() }
    }

    #[must_use]
    pub(crate) fn plus(mut self, other: &Self) -> Self {
        self.counts += other.counts;
        self.points += other.points;
        Self { score: self.points.total(), ..self }
    }

    /// What a lost game adds for each placement it came early.
    pub(crate) fn lost_earlier(weights: &Weights) -> Self {
        Self::scored(Features { top_out: 1, ..Features::default() }, weights)
    }

    /// Averages each feature, rounding towards zero.
    pub(crate) fn mean(parts: impl ExactSizeIterator<Item = Self>) -> Self {
        let by = parts.len() as i32;
        let sum = parts.fold(Self::default(), |sum, part| sum.plus(&part));
        let points = sum.points.divided(by);
        Self { counts: sum.counts.divided(by), points, score: points.total() }
    }
}

const WELL_LIMIT: i32 = 4;
const SAFE_HEIGHT: i32 = 12;
const SAFE_SPAWN_HEIGHT: i32 = 9;
/// Where pieces appear: columns 4 to 7 counting from one.
pub(crate) const SPAWN_COLUMNS: std::ops::RangeInclusive<usize> = 3..=6;

pub fn evaluate(state: &GameState, earned: Earned) -> EvalBreakdown {
    evaluate_with(state, earned, &WEIGHTS)
}

pub fn evaluate_with(state: &GameState, earned: Earned, weights: &Weights) -> EvalBreakdown {
    let columns = state.board.columns();
    let heights = columns.map(|column| (u64::BITS - column.leading_zeros()) as i32);
    let garbage = u32::from(state.garbage_rows);
    let mut counts = Features {
        b2b_bonus: i32::from(state.b2b > 0),
        combo_bonus: i32::from(state.combo) + 1,
        tspin_slot_potential: t_slot(&state.board),
        top_out: i32::from(state.top_out.is_some()),
        ..earned.counts()
    };

    for (column, height) in columns.iter().zip(heights).filter(|(column, _)| **column != 0) {
        let holes = (u64::MAX >> column.leading_zeros() & !column) >> garbage;
        if holes != 0 {
            counts.covered_holes += holes.count_ones() as i32;
            counts.hole_cover_depth += height - (holes.ilog2() + garbage) as i32 - 1;
        }
    }
    if garbage > 0 {
        let open = columns.iter().filter(|column| **column >> (garbage - 1) & 1 == 0);
        let cover = open.map(|column| (column >> garbage).count_ones() as i32);
        counts.garbage_access_depth = cover.min().unwrap_or(0);
    }

    let side = |x: usize| heights.get(x).copied().unwrap_or(i32::MAX);
    let depth: [i32; WIDTH] =
        std::array::from_fn(|x| side(x.wrapping_sub(1)).min(side(x + 1)) - heights[x]);
    let well = (0..WIDTH).max_by_key(|&x| depth[x]).unwrap_or(0);
    counts.well_depth = depth[well].clamp(0, WELL_LIMIT);
    counts.i_dependencies = (0..WIDTH).filter(|&x| x != well && depth[x] >= 3).count() as i32;
    let mut previous = None;
    for x in (0..WIDTH).filter(|&x| x != well) {
        counts.bumpiness += previous.map_or(0, |height: i32| height.abs_diff(heights[x]) as i32);
        previous = Some(heights[x]);
    }

    let room = u32::from(Rules::WELL_CAP).saturating_sub(garbage);
    let incoming = state.garbage.lines().min(room) as i32;
    let above = |tallest: Option<&i32>, safe: i32| {
        let over = tallest.map_or(0, |&height| (height + incoming - safe).max(0));
        over * over
    };
    counts.nonlinear_height_danger = above(heights.iter().max(), SAFE_HEIGHT)
        + 2 * above(heights[SPAWN_COLUMNS].iter().max(), SAFE_SPAWN_HEIGHT);
    EvalBreakdown::scored(counts, weights)
}

/// Finds places for a T pointing down that would score a full spin and that it can enter past a
/// single overhang.
fn t_slot(board: &Board) -> i32 {
    let columns = board.columns();
    let mut best = 0;
    for x in 1..WIDTH - 1 {
        let [left, middle, right] = [columns[x - 1], columns[x], columns[x + 1]];
        // Bit `y` is the middle row of the slot, one above its stem.
        let shape = !(left | middle | right) & !(middle << 1) & (left << 1) & (right << 1);
        let overhang = (left >> 1) ^ (right >> 1);
        let mut rows = shape & overhang & ((1 << VISIBLE_HEIGHT) - 1);
        while rows != 0 {
            let y = rows.ilog2();
            rows ^= 1 << y;
            if middle >> y != 0 {
                continue;
            }
            let full = |y: u32, gap: std::ops::RangeInclusive<usize>| {
                (0..WIDTH).all(|x| gap.contains(&x) || columns[x] >> y & 1 == 1)
            };
            let lines = i32::from(full(y, x - 1..=x + 1)) + i32::from(full(y - 1, x..=x));
            best = best.max(1 + lines);
        }
    }
    best
}
