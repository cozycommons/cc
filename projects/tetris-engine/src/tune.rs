//! Offline weight tuning. Both sides of every comparison play the same seeded games: the same
//! pieces, the same incoming attacks and the same holes. Nothing here changes `WEIGHTS`: a run only
//! reports what it found.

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
    /// Draws the directions that SPSA tries.
    pub seed: u64,
    /// The first game seed. Tuning uses the seeds from here on, and the final comparison the
    /// seeds after those. They must stay below 65,536, where the piece generator repeats.
    pub first_game: u32,
    pub steps: u32,
    /// Games each side plays in one step, and in the final comparison.
    pub games: u32,
    pub eval_games: u32,
    /// A game ends after this many placements if nobody topped out.
    pub pieces: u32,
    /// The chance in percent that an attack of 1 to 4 lines arrives before a placement.
    pub attack_percent: u8,
    pub depth: u8,
    pub width: usize,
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
            perturbation: 0.2,
            gain: 0.01,
            max_step: 0.1,
            threads: 1,
        }
    }
}

impl TuneConfig {
    /// `last_game` is one past the last game seed that will be used.
    fn check(&self, last_game: u64, weights: &[&Weights]) -> Result<(), String> {
        let shares = [self.perturbation, self.gain, self.max_step];
        let problems = [
            (last_game > 1 << 16, "the game seeds go past 65,535"),
            (self.games == 0 || self.pieces == 0, "games and pieces must be positive"),
            (self.depth == 0 || self.depth > 32, "depth must be 1 to 32"),
            (self.eval_games < 2, "eval_games must be at least 2"),
            (self.attack_percent > 100, "attack_percent is above 100"),
            (!shares.iter().all(|x| *x > 0.0 && *x <= 1.0), "a step size is not in 0 to 1"),
            (!weights.iter().all(|weights| weights.within_limits()), "a weight is too large"),
        ];
        problems.iter().find(|problem| problem.0).map_or(Ok(()), |problem| Err(problem.1.into()))
    }
}

/// The pieces shown ahead and the pace of every game.
const PREVIEW: u32 = 5;
const MS_PER_PIECE: u32 = 300;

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

/// The attack that arrives before each placement of game `seed`, as lines and hole column. It
/// depends on nothing else, so it cannot react to how the game is played.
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
    /// Lines of attack before cancelling.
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
    let search = SearchConfig {
        depth: config.depth,
        width: config.width,
        ms_per_piece: MS_PER_PIECE,
        hole_samples: 2,
        extension: 0,
        nodes: u64::MAX,
    };
    let mut dealer = Dealer::new(seed);
    let mut state = GameState::new(Rules::of(config.ruleset), seed);
    let mut reveal = |state: &mut GameState| {
        let piece = dealer.next().expect("the dealer never ends");
        state.apply(Action::Reveal(piece)).expect("bags are dealt in order");
    };
    (0..=PREVIEW).for_each(|_| reveal(&mut state));
    let mut game = Game::default();
    for attack in attacks(seed, config.attack_percent).take(config.pieces as usize) {
        if let Some((lines, hole)) = attack {
            let attack = Action::Receive { lines, hole_hint: Some(hole) };
            state.apply(attack).expect("the hole is inside the well");
        }
        let mut seen = state.clone();
        seen.garbage.hide_holes();
        let report = search_with(&seen, &search, weights, &mut || false);
        let best = report.expect("a live game has a move").moves.swap_remove(0).placement.choice;
        let (next, outcome) = best.play(&state, MS_PER_PIECE).expect("the move is legal");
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
        reveal(&mut state);
    }
    game
}

/// Plays every seed once with each side's weights. The order never depends on `threads`.
pub fn play_pairs(seeds: Range<u32>, sides: [&Weights; 2], config: &TuneConfig) -> Vec<[Game; 2]> {
    let seeds: Vec<u32> = seeds.collect();
    let run = |seeds: &[u32]| -> Vec<[Game; 2]> {
        seeds.iter().map(|&seed| sides.map(|weights| play(seed, weights, config))).collect()
    };
    let threads = config.threads.clamp(1, seeds.len().max(1));
    std::thread::scope(|scope| {
        let share = seeds.len().div_ceil(threads);
        let workers: Vec<_> =
            seeds.chunks(share).map(|seeds| scope.spawn(move || run(seeds))).collect();
        workers.into_iter().flat_map(|worker| worker.join().expect("a game panicked")).collect()
    })
}

/// One measure on both sides, and the mean of candidate minus baseline over the pairs.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Paired {
    pub baseline: f64,
    pub candidate: f64,
    pub delta: f64,
    /// The normal 95% confidence interval of `delta`.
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

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Comparison {
    pub games: u32,
    /// Pairs that the candidate scored higher, equal and lower in.
    pub wins: u32,
    pub ties: u32,
    pub losses: u32,
    pub score: Paired,
    pub pieces_survived: Paired,
    pub attack_per_piece: Paired,
    /// Garbage rows cleared for each piece placed.
    pub downstack_per_piece: Paired,
    /// Attack minus the garbage that rose.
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
    let score = Paired::of(&pairs, score_of);
    let pieces_survived = of(|game| game.pieces.into());
    Ok(Comparison {
        games,
        wins: count(Ordering::Greater),
        ties: count(Ordering::Equal),
        losses: count(Ordering::Less),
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
    /// The mean score with every weight moved one way, and with every weight moved the other way.
    pub plus: f64,
    pub minus: f64,
    /// The weights after the step.
    pub weights: Weights,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Summary {
    pub config: TuneConfig,
    pub baseline: Weights,
    pub candidate: Weights,
    pub steps: Vec<Step>,
    /// On games that no step has used.
    pub comparison: Comparison,
}

/// Simultaneous perturbation stochastic approximation. Each step moves all weights at once in a
/// random direction and back, plays the same games both ways and follows the slope between them.
/// `top_out` is fixed, and every other weight stays between zero and twice its starting value.
pub fn spsa(baseline: &Weights, config: &TuneConfig) -> Result<Summary, String> {
    let games = u64::from(config.steps) * u64::from(config.games) + u64::from(config.eval_games);
    config.check(u64::from(config.first_game) + games, &[baseline])?;
    let named = baseline.named();
    let limit = f64::from(Weights::LIMIT);
    let weights_at = |shares: [f64; Weights::COUNT]| {
        Weights::from_values(std::array::from_fn(|i| match named[i] {
            ("top_out", weight) => weight,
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
        let k = f64::from(k + 1);
        let gain = config.gain / (k + f64::from(config.steps) / 10.0).powf(0.602);
        let reach = config.perturbation / k.powf(0.101);
        let signs: [f64; Weights::COUNT] =
            std::array::from_fn(|_| [-1.0, 1.0][random.below(2) as usize]);
        let moved = |by: f64| weights_at(std::array::from_fn(|i| shares[i] + by * signs[i]));
        let (plus, minus) = (moved(reach), moved(-reach));
        let pairs = play_pairs(first_game..first_game + config.games, [&plus, &minus], config);
        let scores = Paired::of(&pairs, |game| game.score(config.pieces));
        let (plus, minus) = (scores.baseline, scores.candidate);
        let slope = (plus - minus) / (2.0 * reach);
        let step = (gain * slope).clamp(-config.max_step, config.max_step);
        for (share, sign) in shares.iter_mut().zip(signs) {
            *share = (*share + step * sign).clamp(-1.0, 1.0);
        }
        steps.push(Step { first_game, plus, minus, weights: weights_at(shares) });
        first_game += config.games;
    }
    let candidate = weights_at(shares);
    let comparison = compare(first_game, [baseline, &candidate], config)?;
    Ok(Summary { config: *config, baseline: *baseline, candidate, steps, comparison })
}
