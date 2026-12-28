//! Offline weight tuning. Both sides of every comparison play the same seeded games.
//! Nothing here changes `WEIGHTS`: a run only reports what it found.

use std::cmp::Ordering;
use std::ops::Range;

use serde::{Deserialize, Serialize};

use crate::eval::Weights;
use crate::queue::Dealer;
use crate::ruleset::{Rules, Ruleset};
use crate::search::{search_with, SearchConfig};
use crate::state::{Action, GameState};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TuneConfig {
    pub ruleset: Ruleset,
    pub seed: u64,
    /// Every game seed from here on must stay below 65,536, where the piece generator repeats.
    pub first_game: u32,
    pub steps: u32,
    pub games: u32,
    pub eval_games: u32,
    pub pieces: u32,
    /// The chance in percent that an attack of 1 to 4 lines arrives before a placement.
    pub attack_percent: u8,
    pub depth: u8,
    pub width: usize,
    /// The rest of the search, as in `SearchConfig`. `ms_per_piece` also passes in the game.
    pub extension: u8,
    pub hole_samples: u8,
    pub ms_per_piece: u32,
    /// How far a step tries each weight in both directions, as a share of its starting value.
    pub perturbation: f64,
    /// How strongly the weights follow the measured slope, and the most they move in one step.
    pub gain: f64,
    pub max_step: f64,
    /// Never changes the result, so the summary leaves it out.
    #[serde(skip_serializing)]
    pub threads: usize,
}

impl Default for TuneConfig {
    fn default() -> Self {
        Self {
            ruleset: Ruleset::TetrioLeague,
            seed: 1,
            first_game: 0,
            steps: 50,
            games: 16,
            eval_games: 1000,
            pieces: 100,
            attack_percent: 20,
            depth: 2,
            width: 12,
            extension: 0,
            hole_samples: 2,
            ms_per_piece: 300,
            perturbation: 0.2,
            gain: 0.01,
            max_step: 0.1,
            threads: 1,
        }
    }
}

/// Smaller steps than this could round to zero.
const LEAST: f64 = 1e-9;

impl TuneConfig {
    /// Searches exactly as `search` does.
    pub fn searching(self, search: &SearchConfig) -> Self {
        let SearchConfig { depth, width, ms_per_piece, hole_samples, extension, .. } = *search;
        Self { depth, width, ms_per_piece, hole_samples, extension, ..self }
    }

    fn search(&self) -> SearchConfig {
        let Self { depth, width, ms_per_piece, hole_samples, extension, .. } = *self;
        let nodes = SearchConfig::default().nodes;
        SearchConfig { depth, width, nodes, ms_per_piece, hole_samples, extension }
    }

    /// The first game that tuning with these options never plays. Compare weights from here on.
    pub fn held_out(&self) -> u64 {
        u64::from(self.first_game) + u64::from(self.steps) * u64::from(self.games)
    }

    fn reach(&self, k: u32) -> f64 {
        self.perturbation / f64::from(k).powf(0.101)
    }

    /// How far to move for these two scores. An error leaves the weights as they were.
    fn step(&self, [plus, minus]: [f64; 2], reach: f64, gain: f64) -> Result<f64, String> {
        let step = gain * ((plus - minus) / (2.0 * reach));
        let sound = reach >= LEAST && step.is_finite();
        sound
            .then(|| step.clamp(-self.max_step, self.max_step))
            .ok_or("a step is not finite".into())
    }

    /// `last_game` is one past the last game seed that will be used.
    fn check(&self, last_game: u64, weights: &[&Weights]) -> Result<(), String> {
        let shares = [self.perturbation, self.gain, self.max_step, self.reach(self.steps.max(1))];
        let problems = [
            (last_game > 1 << 16, "the game seeds go past 65,535"),
            (self.games == 0 || self.pieces == 0, "games and pieces must be positive"),
            (self.depth == 0 || self.depth > 32, "depth must be 1 to 32"),
            (self.eval_games < 2, "eval_games must be at least 2"),
            (self.attack_percent > 100, "attack_percent is above 100"),
            (!shares.iter().all(|x| (LEAST..=1.0).contains(x)), "a step size is not in 1e-9 to 1"),
            (!weights.iter().all(|weights| weights.within_limits()), "a weight is too large"),
        ];
        problems.iter().find(|problem| problem.0).map_or(Ok(()), |problem| Err(problem.1.into()))
    }
}

const PREVIEW: usize = 5;

/// SplitMix64.
struct Random(u64);

impl Random {
    fn below(&mut self, limit: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ z >> 30).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ z >> 27).wrapping_mul(0x94d0_49bb_1331_11eb);
        (z ^ z >> 31) % limit
    }
}

/// The attack that arrives before each placement of game `seed`, as lines and hole column.
pub fn attacks(seed: u32, percent: u8) -> impl Iterator<Item = Option<(u16, u8)>> {
    let mut random = Random(u64::from(seed) ^ 0x6761_7262_6167_6500);
    std::iter::repeat_with(move || {
        let [chance, lines, hole] = [100, 4, 10].map(|limit| random.below(limit));
        (chance < percent.into()).then_some((lines as u16 + 1, hole as u8))
    })
}

/// How one game went. It topped out if `pieces` is short of the full length.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Game {
    pub pieces: u32,
    pub attack: u32,
    pub garbage_risen: u32,
    pub garbage_cleared: u32,
}

impl Game {
    /// What tuning maximizes: net attack plus survival, each as a percentage of the full length.
    fn score(&self, length: u32) -> f64 {
        let net = f64::from(self.attack) - f64::from(self.garbage_risen);
        100.0 * (net + f64::from(self.pieces)) / f64::from(length)
    }
}

/// Plays game `seed`. The search never sees unrevealed pieces or the holes of queued garbage.
pub fn play(seed: u32, weights: &Weights, config: &TuneConfig) -> Game {
    watch(seed, weights, config, |_| {})
}

/// `play`, showing `see` every state that a move is chosen in.
fn watch(seed: u32, weights: &Weights, config: &TuneConfig, see: impl Fn(&GameState)) -> Game {
    let search = config.search();
    let mut dealer = Dealer::new(seed);
    let mut state = GameState::new(Rules::of(config.ruleset), seed);
    let mut game = Game::default();
    for attack in attacks(seed, config.attack_percent).take(config.pieces as usize) {
        // A hold into an empty slot uses up a second piece.
        while state.queue.len() < PREVIEW {
            let piece = dealer.next().expect("the dealer never ends");
            state.apply(Action::Reveal(piece)).expect("bags are dealt in order");
        }
        if let Some((lines, hole)) = attack {
            let attack = Action::Receive { lines, hole_hint: Some(hole) };
            state.apply(attack).expect("the hole is inside the well");
        }
        see(&state);
        let mut seen = state.clone();
        seen.garbage.hide_holes();
        let report = search_with(&seen, &search, weights, &mut || false);
        let best = report.expect("a live game has a move").moves.swap_remove(0).placement.choice;
        let (next, outcome) = best.play(&state, search.ms_per_piece).expect("the move is legal");
        let risen = u32::from(outcome.garbage_risen);
        game.pieces += 1;
        game.attack += u32::from(outcome.attack);
        game.garbage_risen += risen;
        game.garbage_cleared += u32::from(state.garbage_rows) + risen;
        game.garbage_cleared -= u32::from(next.garbage_rows);
        state = next;
        if state.top_out.is_some() {
            break;
        }
    }
    game
}

/// Plays every seed once with each side's weights. The order never depends on `threads`.
pub fn play_pairs(seeds: Range<u32>, sides: [&Weights; 2], config: &TuneConfig) -> Vec<[Game; 2]> {
    let seeds: Vec<u32> = seeds.collect();
    let pair = |&seed: &u32| sides.map(|weights| play(seed, weights, config));
    let run = |seeds: &[u32]| seeds.iter().map(pair).collect::<Vec<_>>();
    let threads = config.threads.clamp(1, seeds.len().max(1));
    std::thread::scope(|scope| {
        let share = seeds.len().div_ceil(threads);
        let workers: Vec<_> =
            seeds.chunks(share).map(|seeds| scope.spawn(move || run(seeds))).collect();
        workers.into_iter().flat_map(|worker| worker.join().expect("a game panicked")).collect()
    })
}

fn pieces(pairs: &[[Game; 2]]) -> u64 {
    pairs.iter().flatten().map(|game| u64::from(game.pieces)).sum()
}

/// One measure on both sides, and the mean of candidate minus baseline over the pairs.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Paired {
    pub baseline: f64,
    pub candidate: f64,
    pub delta: f64,
    pub low: f64,
    pub high: f64,
}

impl Paired {
    fn of(pairs: &[[Game; 2]], measure: impl Fn(&Game) -> f64) -> Self {
        let n = pairs.len() as f64;
        let mean = |side: usize| pairs.iter().map(|pair| measure(&pair[side])).sum::<f64>() / n;
        let deltas = || pairs.iter().map(|[base, new]| measure(new) - measure(base));
        let delta = deltas().sum::<f64>() / n;
        let variance = deltas().map(|d| (d - delta) * (d - delta)).sum::<f64>() / (n - 1.0);
        let margin = 1.96 * (variance / n).sqrt();
        let (low, high) = (delta - margin, delta + margin);
        Self { baseline: mean(0), candidate: mean(1), delta, low, high }
    }
}

/// The share of decided pairs that the candidate won, with its 95% Wilson interval.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct WinRate {
    pub rate: f64,
    pub low: f64,
    pub high: f64,
}

impl WinRate {
    /// `None` if every pair was a tie.
    pub fn of(wins: u32, losses: u32) -> Option<Self> {
        let n = f64::from(wins) + f64::from(losses);
        let (rate, z2) = (f64::from(wins) / n, 1.96 * 1.96);
        let middle = (rate + z2 / (2.0 * n)) / (1.0 + z2 / n);
        let margin = (z2 * (rate * (1.0 - rate) + z2 / (4.0 * n)) / n).sqrt() / (1.0 + z2 / n);
        let (low, high) = ((middle - margin).max(0.0), (middle + margin).min(1.0));
        (n > 0.0).then_some(Self { rate, low, high })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Comparison {
    pub first_game: u32,
    pub games: u32,
    pub wins: u32,
    pub ties: u32,
    pub losses: u32,
    pub win_rate: Option<WinRate>,
    /// Placements that both sides made in all games.
    pub pieces: u64,
    pub score: Paired,
    pub pieces_survived: Paired,
    pub attack_per_piece: Paired,
    pub downstack_per_piece: Paired,
    pub net_attack: Paired,
    /// At least `SOLID` pairs, a score interval above zero, and survival not clearly worse.
    pub beats_baseline: bool,
}

/// Fewer pairs than this never count as proof.
pub const SOLID: u32 = 1000;

/// Compares `candidate` with `baseline` over `eval_games` games from `first_game` on.
pub fn compare(
    first_game: u32,
    [baseline, candidate]: [&Weights; 2],
    config: &TuneConfig,
) -> Result<Comparison, String> {
    let games = config.eval_games;
    config.check(u64::from(first_game) + u64::from(games), &[baseline, candidate])?;
    let pairs = play_pairs(first_game..first_game + games, [baseline, candidate], config);
    let of = |measure: fn(&Game) -> f64| Paired::of(&pairs, measure);
    let score_of = |game: &Game| game.score(config.pieces);
    let orders = pairs.iter().map(|[base, new]| score_of(new).total_cmp(&score_of(base)));
    let count = |order| orders.clone().filter(|found| *found == order).count() as u32;
    let [wins, ties, losses] = [Ordering::Greater, Ordering::Equal, Ordering::Less].map(count);
    let score = Paired::of(&pairs, score_of);
    let pieces_survived = of(|game| game.pieces.into());
    Ok(Comparison {
        first_game,
        games,
        wins,
        ties,
        losses,
        win_rate: WinRate::of(wins, losses),
        pieces: pieces(&pairs),
        score,
        pieces_survived,
        attack_per_piece: of(|game| f64::from(game.attack) / f64::from(game.pieces)),
        downstack_per_piece: of(|game| f64::from(game.garbage_cleared) / f64::from(game.pieces)),
        net_attack: of(|game| f64::from(game.attack) - f64::from(game.garbage_risen)),
        beats_baseline: games >= SOLID && score.low > 0.0 && pieces_survived.high >= 0.0,
    })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Step {
    pub first_game: u32,
    pub plus: f64,
    pub minus: f64,
    /// Placements that both sides made in this step's games.
    pub pieces: u64,
    pub weights: Weights,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Summary {
    pub config: TuneConfig,
    pub baseline: Weights,
    pub candidate: Weights,
    pub steps: Vec<Step>,
    pub comparison: Comparison,
}

/// Each step moves all weights at once in a random direction and back, and follows the slope between.
/// `top_out` is fixed, and so is `attack_sent`, because the coach grades moves in lines of attack.
/// Every other weight stays between zero and twice its starting value.
pub fn spsa(baseline: &Weights, config: &TuneConfig) -> Result<Summary, String> {
    config.check(config.held_out() + u64::from(config.eval_games), &[baseline])?;
    let named = baseline.named();
    let limit = f64::from(Weights::LIMIT);
    let weights_at = |shares: [f64; Weights::COUNT]| {
        Weights::from_values(std::array::from_fn(|i| match named[i] {
            ("top_out" | "attack_sent", weight) => weight,
            (_, weight) => {
                let moved = f64::from(weight) * (1.0 + shares[i].clamp(-1.0, 1.0));
                moved.round().clamp(-limit, limit) as i32
            }
        }))
    };
    let mut random = Random(config.seed);
    let mut shares = [0.0; Weights::COUNT];
    let mut steps = Vec::with_capacity(config.steps as usize);
    let mut first_game = config.first_game;
    for k in 0..config.steps {
        let reach = config.reach(k + 1);
        let gain = config.gain / (f64::from(k + 1) + f64::from(config.steps) / 10.0).powf(0.602);
        let signs: [f64; Weights::COUNT] =
            std::array::from_fn(|_| [-1.0, 1.0][random.below(2) as usize]);
        let moved = |by: f64| weights_at(std::array::from_fn(|i| shares[i] + by * signs[i]));
        let (plus, minus) = (moved(reach), moved(-reach));
        let pairs = play_pairs(first_game..first_game + config.games, [&plus, &minus], config);
        let scores = Paired::of(&pairs, |game| game.score(config.pieces));
        let (plus, minus) = (scores.baseline, scores.candidate);
        let step = config.step([plus, minus], reach, gain)?;
        for (share, sign) in shares.iter_mut().zip(signs) {
            *share = (*share + step * sign).clamp(-1.0, 1.0);
        }
        steps.push(Step {
            first_game,
            plus,
            minus,
            pieces: pieces(&pairs),
            weights: weights_at(shares),
        });
        first_game += config.games;
    }
    let candidate = weights_at(shares);
    let comparison = compare(first_game, [baseline, &candidate], config)?;
    Ok(Summary { config: *config, baseline: *baseline, candidate, steps, comparison })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WEIGHTS;

    #[test]
    fn every_move_sees_a_full_preview() {
        let config = TuneConfig { pieces: 20, width: 3, ..TuneConfig::default() };
        let held = std::cell::Cell::new(0);
        for seed in 0..8 {
            watch(seed, &WEIGHTS, &config, |state| {
                assert_eq!((state.queue.len(), state.active.is_some()), (PREVIEW, true));
                held.set(held.get() + u32::from(state.hold.is_some()));
            });
        }
        assert!(held.get() > 0, "an empty hold was used");
    }

    #[test]
    fn a_step_is_finite_or_refused() {
        let config = TuneConfig::default();
        assert_eq!(config.step([1.0, 0.0], 0.5, 0.05), Ok(0.05));
        assert_eq!(config.step([0.0, 1e9], LEAST, 1.0), Ok(-config.max_step));
        for (plus, reach) in [(1.0, 0.0), (0.0, 0.0), (1.0, -0.1), (f64::NAN, 0.1), (1.0, f64::NAN)]
        {
            assert!(config.step([plus, 0.0], reach, 0.05).is_err());
        }
    }
}
