//! Native half of the DealSuphx bridge: the batched environment and the `MDSX1` dataset exporter.
//!
//! # `MDSX1` files
//!
//! Little-endian, no padding between fields. A 32-byte header:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | magic `MDSX1` | `[u8; 5]` |
//! | 5 | version, 1 | `u8` |
//! | 6 | ruleset, 0 Classic, 1 No Mercy | `u8` |
//! | 7 | num_players | `u8` |
//! | 8, 12, 16, 20 | obs_dim, oracle_dim, belief_dim, act_dim | `u32` |
//! | 24 | num_samples, 0 if the export did not finish | `u64` |
//!
//! Then `num_samples` records of `12 + 4 * (OBS_DIM + ORACLE_DIM + 2 * BELIEF_DIM + n * ACT_DIM)`
//! bytes, so every float is 4-byte aligned:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | num_actions `n` | `u16` |
//! | 2 | chosen_idx, the bot's move | `u16` |
//! | 4 | seat | `u8` |
//! | 5 | winner seat, -1 for a draw | `i8` |
//! | 6 | my_sets | `u8` |
//! | 7 | max_opp_sets | `u8` |
//! | 8 | turn | `u16` |
//! | 10 | flags, `EXPLORED` if a random move was played instead of chosen_idx | `u16` |
//! | 12 | obs, oracle, belief, belief_mask, then `n` action rows | `f32` |

use crate::apex::ApexBot;
use crate::apex_tune::{mix_seed, parallel_map};
use crate::cards::Ruleset;
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::features_v2::{encode_action_codes, CODE_DIM};
use crate::features_v3::{encode_obs_v3, OBS_DIM_V3};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, MAX_PLAYERS};
use crate::suphx::{encode_belief_targets, encode_oracle_obs, opponents, BELIEF_DIM, ORACLE_DIM};
use crate::suphx_net::{DealFishBot, SuphxNet};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::mem::discriminant;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Indices of at most `cap` legal actions, in order. When some must go, the most numerous action
/// types are thinned evenly first, so rare moves such as Deal Breaker always stay on offer.
pub(crate) fn capped(legal: &[Action], cap: usize) -> Vec<usize> {
    if legal.len() <= cap {
        return (0..legal.len()).collect();
    }
    let mut kinds: Vec<Vec<usize>> = Vec::new();
    for (i, action) in legal.iter().enumerate() {
        match kinds.iter_mut().find(|group| discriminant(&legal[group[0]]) == discriminant(action)) {
            Some(group) => group.push(i),
            None => kinds.push(vec![i]),
        }
    }
    kinds.sort_by_key(Vec::len);
    let mut room = cap;
    let mut kept = Vec::with_capacity(cap);
    for (at, group) in kinds.iter().enumerate() {
        let take = group.len().min(room / (kinds.len() - at));
        kept.extend((0..take).map(|j| group[j * group.len() / take]));
        room -= take;
    }
    kept.sort_unstable();
    kept
}

/// `capped`, but `pick` always survives by replacing its nearest kept sibling. Also returns the
/// position of `pick`.
pub(crate) fn capped_with(legal: &[Action], cap: usize, pick: usize) -> (Vec<usize>, usize) {
    let kept = capped_keeping(legal, cap, &[pick]);
    let at = kept.iter().position(|&i| i == pick).unwrap();
    (kept, at)
}

/// `capped`, but every one of `picks` survives by replacing its nearest kept sibling.
pub(crate) fn capped_keeping(legal: &[Action], cap: usize, picks: &[usize]) -> Vec<usize> {
    assert!(picks.len() <= cap);
    let mut kept = capped(legal, cap);
    for &pick in picks {
        if !kept.contains(&pick) {
            let free = |&at: &usize| !picks.contains(&kept[at]);
            let swap = (0..kept.len())
                .filter(|&at| discriminant(&legal[kept[at]]) == discriminant(&legal[pick]))
                .filter(free)
                .min_by_key(|&at| kept[at].abs_diff(pick))
                .or_else(|| (0..kept.len()).rev().find(free))
                .unwrap();
            kept[swap] = pick;
            kept.sort_unstable();
        }
    }
    kept
}

/// Complete sets of `seat` and of its strongest opponent.
pub(crate) fn set_counts(state: &GameState, seat: usize) -> (u8, u8) {
    let best = opponents(state, seat).map(|(_, ps)| ps.complete_sets_count(&state.catalog)).max();
    (state.players[seat].complete_sets_count(&state.catalog), best.unwrap_or(0))
}

/// Decision randomness per seat, seeded as in `arena::play_game`.
fn seat_rngs(seed: u64, players: usize) -> Vec<Rng> {
    (1..=players as u64).map(|i| Rng::from_seed(seed ^ i.wrapping_mul(0x9E37_79B9_7F4A_7C15))).collect()
}

pub(crate) struct Env {
    pub(crate) state: GameState,
    /// Legal actions at the pending decision, empty once the game is over.
    pub(crate) legal: Vec<Action>,
    /// The subset last shown by `observe`, when not all of `legal` fit.
    pub(crate) offered: Option<Vec<Action>>,
    /// Who decides now, or who decided last once the game is over.
    pub(crate) seat: usize,
    pub(crate) focal: usize,
    pub(crate) episode: u64,
    /// Whether the final reward was already paid.
    pub(crate) paid: bool,
    pub(crate) rngs: Vec<Rng>,
}

impl Env {
    fn deal(ruleset: Ruleset, players: usize, seed: u64, focal: usize, episode: u64, bot: Option<&ApexBot>) -> Self {
        assert!(focal < players, "focal seat {focal} at a {players}-player table");
        let mut env = Self {
            state: GameState::new(ruleset, players, seed),
            legal: Vec::new(),
            offered: None,
            seat: focal,
            focal,
            episode,
            paid: false,
            rngs: seat_rngs(seed, players),
        };
        env.advance(bot);
        env
    }

    /// Plays forced moves, and every seat but `focal` when there is a bot, up to the next real
    /// decision or the end of the game.
    fn advance(&mut self, bot: Option<&ApexBot>) {
        self.offered = None;
        loop {
            self.legal = self.state.legal_actions();
            let seat = self.state.decision_player();
            let action = match (self.legal.len(), bot) {
                (0, _) => {
                    self.state.is_draw = self.state.winner.is_none();
                    return;
                }
                (1, _) => self.legal[0],
                (_, Some(bot)) if seat != self.focal => {
                    bot.decide(&self.state, &self.legal, &mut self.rngs[seat]).action
                }
                _ => {
                    self.seat = seat;
                    return;
                }
            };
            self.state.step(action);
        }
    }

    fn choices(&self) -> &[Action] {
        self.offered.as_deref().unwrap_or(&self.legal)
    }
}

/// Hands `items` out to `threads` threads, `batch` at a time.
fn for_each_parallel<T: Send>(
    items: impl Iterator<Item = T> + Send,
    threads: usize,
    batch: usize,
    work: impl Fn(T) + Sync,
) {
    let items = Mutex::new(items);
    let worker = || loop {
        let taken: Vec<T> = items.lock().unwrap().by_ref().take(batch).collect();
        if taken.is_empty() {
            break;
        }
        taken.into_iter().for_each(&work);
    };
    std::thread::scope(|scope| {
        for _ in 1..threads {
            scope.spawn(worker);
        }
        worker();
    });
}

/// Where `SuphxVecEnv::observe` writes, one row per environment.
pub struct Observation<'a> {
    pub obs: &'a mut [f32],
    pub oracle: &'a mut [f32],
    pub belief: &'a mut [f32],
    pub belief_mask: &'a mut [f32],
    /// `max_actions` rows of `ACT_DIM` per environment, zero past the action count.
    pub actions: &'a mut [f32],
    pub action_counts: &'a mut [u32],
    pub players: &'a mut [u8],
    /// `[my_sets, max_opp_sets, turn_number, focal_seat]` per environment.
    pub meta: &'a mut [u16],
}

/// Where `SuphxVecEnv::observe_v3` writes, one row per environment.
pub struct ObservationV3<'a> {
    pub obs: &'a mut [f32],
    pub oracle: &'a mut [f32],
    pub belief: &'a mut [f32],
    pub belief_mask: &'a mut [f32],
    /// `max_actions` rows of `ACT_DIM` per environment, zero past the action count.
    pub actions: &'a mut [f32],
    /// `max_actions` rows of `CODE_DIM` per environment, zero past the action count.
    pub codes: &'a mut [u8],
    pub action_counts: &'a mut [u32],
    pub players: &'a mut [u8],
    /// `[my_sets, max_opp_sets, turn_number, focal_seat]` per environment.
    pub meta: &'a mut [u16],
}

#[allow(clippy::too_many_arguments)]
fn observe_common(
    env: &mut Env,
    max_actions: usize,
    oracle: &mut [f32],
    belief: &mut [f32],
    mask: &mut [f32],
    actions: &mut [f32],
    codes: Option<&mut [u8]>,
    count: &mut u32,
    player: &mut u8,
    meta: &mut [u16],
) {
    env.offered = (env.legal.len() > max_actions)
        .then(|| capped(&env.legal, max_actions).into_iter().map(|i| env.legal[i]).collect());
    let (state, seat) = (&env.state, env.seat);
    encode_oracle_obs(state, seat, oracle.try_into().unwrap());
    encode_belief_targets(state, seat, belief.try_into().unwrap(), mask.try_into().unwrap());
    let choices = env.choices();
    let (shown, rest) = actions.split_at_mut(choices.len() * ACT_DIM);
    for (slot, &action) in shown.chunks_exact_mut(ACT_DIM).zip(choices) {
        encode_action(state, seat, action, slot.try_into().unwrap());
    }
    rest.fill(0.0);
    if let Some(codes) = codes {
        let (shown_codes, rest_codes) = codes.split_at_mut(choices.len() * CODE_DIM);
        for (slot, &action) in shown_codes.chunks_exact_mut(CODE_DIM).zip(choices) {
            slot.copy_from_slice(&encode_action_codes(state, seat, action));
        }
        rest_codes.fill(0);
    }
    *count = choices.len().max(1) as u32;
    *player = seat as u8;
    let (mine, rival) = set_counts(state, seat);
    meta.copy_from_slice(&[mine as u16, rival as u16, state.turn_number as u16, env.focal as u16]);
}

/// Where `SuphxVecEnv::step` writes, one entry per environment.
pub struct Outcome<'a> {
    pub rewards: &'a mut [f32],
    pub dones: &'a mut [u8],
    pub winners: &'a mut [i8],
    pub prev_seats: &'a mut [u8],
}

/// Many games stepped together. Without a bot every seat's decisions are returned to the caller.
/// With one, the caller plays only the focal seat of each game.
pub struct SuphxVecEnv {
    ruleset: Ruleset,
    players: usize,
    threads: usize,
    seed: u64,
    bot: Option<ApexBot>,
    pub(crate) envs: Vec<Env>,
}

fn episode_seed(seed: u64, env: usize, episode: u64) -> u64 {
    mix_seed(mix_seed(seed, 1, env as u64), 2, episode)
}

impl SuphxVecEnv {
    pub fn new(n_envs: usize, ruleset: Ruleset, players: usize, threads: usize, seed: u64, bot: Option<ApexBot>) -> Self {
        let threads = threads.clamp(1, n_envs.max(1));
        let envs = parallel_map(n_envs, threads, |i| {
            Env::deal(ruleset, players, episode_seed(seed, i, 0), i % players, 0, bot.as_ref())
        });
        Self { ruleset, players, threads, seed, bot, envs }
    }

    pub fn len(&self) -> usize {
        self.envs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.envs.is_empty()
    }

    /// Restarts every environment on a given deal and focal seat, for paired evaluations.
    pub fn reset_deals(&mut self, seeds: &[u64], focal_seats: &[u8]) {
        assert!(seeds.len() == self.len() && focal_seats.len() == self.len());
        self.envs = parallel_map(self.len(), self.threads, |i| {
            let (focal, episode) = (focal_seats[i] as usize, self.envs[i].episode);
            Env::deal(self.ruleset, self.players, seeds[i], focal, episode, self.bot.as_ref())
        });
    }

    /// Writes the pending decision of every environment. A finished one shows a single all-zero
    /// action, so that a masked softmax over its row stays finite.
    pub fn observe(&mut self, max_actions: usize, out: Observation) {
        let n = self.len();
        assert!(max_actions > 0 && out.actions.len() == n * max_actions * ACT_DIM);
        assert!(out.obs.len() == n * OBS_DIM && out.oracle.len() == n * ORACLE_DIM);
        assert!(out.belief.len() == n * BELIEF_DIM && out.belief_mask.len() == n * BELIEF_DIM);
        assert!(out.action_counts.len() == n && out.players.len() == n && out.meta.len() == n * 4);
        let rows = self
            .envs
            .iter_mut()
            .zip(out.obs.chunks_exact_mut(OBS_DIM))
            .zip(out.oracle.chunks_exact_mut(ORACLE_DIM))
            .zip(out.belief.chunks_exact_mut(BELIEF_DIM))
            .zip(out.belief_mask.chunks_exact_mut(BELIEF_DIM))
            .zip(out.actions.chunks_exact_mut(max_actions * ACT_DIM))
            .zip(out.action_counts)
            .zip(out.players)
            .zip(out.meta.chunks_exact_mut(4));
        for_each_parallel(rows, self.threads, 32, |row| {
            let ((((((((env, obs), oracle), belief), mask), actions), count), player), meta) = row;
            encode_obs(&env.state, env.seat, obs.try_into().unwrap());
            observe_common(env, max_actions, oracle, belief, mask, actions, None, count, player, meta);
        });
    }

    /// Writes the pending Gen 3 decision of every environment: 304-float public observations,
    /// training-only oracle critic features, belief targets, action features, and 5-byte action codes.
    /// A finished environment shows a single all-zero action and code row.
    pub fn observe_v3(&mut self, max_actions: usize, out: ObservationV3) {
        let n = self.len();
        assert!(max_actions > 0 && out.actions.len() == n * max_actions * ACT_DIM);
        assert!(out.codes.len() == n * max_actions * CODE_DIM);
        assert!(out.obs.len() == n * OBS_DIM_V3 && out.oracle.len() == n * ORACLE_DIM);
        assert!(out.belief.len() == n * BELIEF_DIM && out.belief_mask.len() == n * BELIEF_DIM);
        assert!(out.action_counts.len() == n && out.players.len() == n && out.meta.len() == n * 4);
        let rows = self
            .envs
            .iter_mut()
            .zip(out.obs.chunks_exact_mut(OBS_DIM_V3))
            .zip(out.oracle.chunks_exact_mut(ORACLE_DIM))
            .zip(out.belief.chunks_exact_mut(BELIEF_DIM))
            .zip(out.belief_mask.chunks_exact_mut(BELIEF_DIM))
            .zip(out.actions.chunks_exact_mut(max_actions * ACT_DIM))
            .zip(out.codes.chunks_exact_mut(max_actions * CODE_DIM))
            .zip(out.action_counts)
            .zip(out.players)
            .zip(out.meta.chunks_exact_mut(4));
        for_each_parallel(rows, self.threads, 32, |row| {
            let (((((((((env, obs), oracle), belief), mask), actions), codes), count), player), meta) = row;
            encode_obs_v3(&env.state, env.seat, obs.try_into().unwrap());
            observe_common(env, max_actions, oracle, belief, mask, actions, Some(codes), count, player, meta);
        });
    }

    /// Plays `actions[i]`, an index into the actions last observed, in every environment, then
    /// runs each to its next decision.
    ///
    /// `prev_seats` is the seat that acted and `rewards` its result: 1 or -1 on the step that
    /// reports the end of the game, otherwise 0. `winners` is -1 for a draw and while a game is
    /// still running. With `auto_reset` a finished environment is redealt with the next focal
    /// seat. Without it, it ignores further actions and keeps its `dones` and `winners`.
    ///
    /// Panics if an index is out of range.
    pub fn step(&mut self, actions: &[u32], auto_reset: bool, out: Outcome) {
        let n = self.len();
        assert!(actions.len() == n && out.rewards.len() == n && out.dones.len() == n);
        assert!(out.winners.len() == n && out.prev_seats.len() == n);
        let Self { ruleset, players, threads, seed, bot, envs } = self;
        let (ruleset, players, seed, bot) = (*ruleset, *players, *seed, bot.as_ref());
        let rows = envs
            .iter_mut()
            .enumerate()
            .zip(actions)
            .zip(out.rewards)
            .zip(out.dones)
            .zip(out.winners)
            .zip(out.prev_seats);
        let batch = if bot.is_some() { 1 } else { 32 };
        for_each_parallel(rows, *threads, batch, |row| {
            let ((((((i, env), &index), reward), done), winner), prev_seat) = row;
            let seat = env.seat;
            if !env.state.is_terminal() {
                let choices = env.choices();
                let Some(&action) = choices.get(index as usize) else {
                    panic!("environment {i}: action {index} of {}", choices.len());
                };
                env.state.step(action);
                env.advance(bot);
            }
            let over = env.state.is_terminal();
            *prev_seat = seat as u8;
            *done = over as u8;
            *winner = env.state.winner.map_or(-1, |w| w as i8);
            *reward = match env.state.winner {
                Some(w) if !env.paid => if w == seat { 1.0 } else { -1.0 },
                _ => 0.0,
            };
            env.paid = over;
            if over && auto_reset {
                let episode = env.episode + 1;
                let focal = (env.focal + 1) % players;
                *env = Env::deal(ruleset, players, episode_seed(seed, i, episode), focal, episode, bot);
            }
        });
    }
}

const MAGIC: &[u8; 5] = b"MDSX1";
const VERSION: u8 = 1;
const NUM_SAMPLES_AT: u64 = 24;
const WINNER_AT: usize = 5;
/// Record flag: the game went on with a random move, so its outcome says less about chosen_idx.
pub const EXPLORED: u16 = 1;

pub struct ExportConfig {
    pub ruleset: Ruleset,
    pub players: usize,
    pub games: usize,
    pub threads: usize,
    pub seed: u64,
    /// Chance of a random move on a main-turn decision where the bot sees no winning line.
    pub eps: f64,
    pub max_actions: usize,
}

fn put(bytes: &mut Vec<u8>, floats: &[f32]) {
    bytes.extend(floats.iter().flat_map(|x| x.to_le_bytes()));
}

/// Plays game number `game` and returns its records with their count.
fn record_game(cfg: &ExportConfig, bot: &ApexBot, teacher: Option<&DealFishBot>, game: usize) -> (u64, Vec<u8>) {
    let seed = mix_seed(cfg.seed, 1, game as u64);
    let mut explorer = Rng::from_seed(mix_seed(cfg.seed, 2, game as u64));
    let mut state = GameState::new(cfg.ruleset, cfg.players, seed);
    let mut rngs = seat_rngs(seed, cfg.players);
    let mut bytes = Vec::new();
    let mut starts = Vec::new();
    let (mut obs, mut oracle) = ([0.0; OBS_DIM], [0.0; ORACLE_DIM]);
    let (mut belief, mut mask) = ([0.0; BELIEF_DIM], [0.0; BELIEF_DIM]);
    let mut row = [0.0; ACT_DIM];
    loop {
        let legal = state.legal_actions();
        if legal.len() < 2 {
            let Some(&forced) = legal.first() else { break };
            state.step(forced);
            continue;
        }
        let seat = state.decision_player();
        let (pick, has_lethal) = if let Some(df) = teacher {
            let rated = df.rate(&state, &legal, &[]);
            (rated.best, rated.lethal.is_some())
        } else {
            let decision = bot.decide(&state, &legal, &mut rngs[seat]);
            let idx = legal.iter().position(|&a| a == decision.action).expect("the bot plays a legal action");
            (idx, decision.lethal.is_some())
        };
        let explore = matches!(state.decision, PendingDecision::MainTurn)
            && explorer.next_f64() < cfg.eps
            && !has_lethal
            && state.winning_flip().is_none();
        let played = if explore { explorer.gen_range(legal.len()) } else { pick };
        let flags = if played == pick { 0 } else { EXPLORED };

        let (kept, chosen) = capped_with(&legal, cfg.max_actions, pick);
        let (mine, rival) = set_counts(&state, seat);
        encode_obs(&state, seat, &mut obs);
        encode_oracle_obs(&state, seat, &mut oracle);
        encode_belief_targets(&state, seat, &mut belief, &mut mask);
        starts.push(bytes.len());
        bytes.extend((kept.len() as u16).to_le_bytes());
        bytes.extend((chosen as u16).to_le_bytes());
        bytes.extend([seat as u8, 0, mine, rival]);
        bytes.extend((state.turn_number as u16).to_le_bytes());
        bytes.extend(flags.to_le_bytes());
        put(&mut bytes, &obs);
        put(&mut bytes, &oracle);
        put(&mut bytes, &belief);
        put(&mut bytes, &mask);
        for i in kept {
            encode_action(&state, seat, legal[i], &mut row);
            put(&mut bytes, &row);
        }
        state.step(legal[played]);
    }
    let winner = state.winner.map_or(-1, |w| w as i8);
    for &start in &starts {
        bytes[start + WINNER_AT] = winner as u8;
    }
    (starts.len() as u64, bytes)
}

/// Writes an `MDSX1` file of self-play decisions by `bot` and returns the number of samples. The
/// file depends only on the bot and `cfg`, not on the number of threads.
pub fn export_suphx(cfg: &ExportConfig, bot: &ApexBot, out: &Path) -> io::Result<u64> {
    export_suphx_with_teacher(cfg, bot, None, out)
}

pub fn export_suphx_with_teacher(
    cfg: &ExportConfig,
    bot: &ApexBot,
    teacher: Option<&DealFishBot>,
    out: &Path,
) -> io::Result<u64> {
    let mut file = File::create(out)?;
    let mut header = Vec::with_capacity(32);
    header.extend(MAGIC);
    header.extend([VERSION, cfg.ruleset as u8, cfg.players as u8]);
    for dim in [OBS_DIM, ORACLE_DIM, BELIEF_DIM, ACT_DIM] {
        header.extend((dim as u32).to_le_bytes());
    }
    header.extend(0u64.to_le_bytes());
    file.write_all(&header)?;

    write_games(&mut file, cfg.games, cfg.threads, |game| record_game(cfg, bot, teacher, game))
}

/// Appends the records of every game in order, then fills in their count.
pub(crate) fn write_games(
    file: &mut File,
    games: usize,
    threads: usize,
    record: impl Fn(usize) -> (u64, Vec<u8>) + Sync,
) -> io::Result<u64> {
    let next = AtomicUsize::new(0);
    let threads = threads.max(1);
    let (sender, receiver) = sync_channel(threads);
    let mut samples = 0;
    std::thread::scope(|scope| -> io::Result<()> {
        for _ in 0..threads {
            let (sender, next, record) = (sender.clone(), &next, &record);
            scope.spawn(move || loop {
                let game = next.fetch_add(1, Ordering::Relaxed);
                if game >= games || sender.send((game, record(game))).is_err() {
                    break;
                }
            });
        }
        drop(sender);
        let mut waiting = BTreeMap::new();
        let mut due = 0;
        for (game, records) in receiver {
            waiting.insert(game, records);
            while let Some((count, bytes)) = waiting.remove(&due) {
                file.write_all(&bytes)?;
                samples += count;
                due += 1;
            }
        }
        Ok(())
    })?;
    file.seek(SeekFrom::Start(NUM_SAMPLES_AT))?;
    file.write_all(&samples.to_le_bytes())?;
    Ok(samples)
}

pub fn run_export_cli(args: &[String]) -> Result<(), String> {
    let usage = "export-suphx <classic|no_mercy> <2..5> <games> <threads> <out.suphx> [--profile p.json] [--model m.mdsw] [--budget 40] [--rollouts 0] [--seed 20261226] [--eps 0.05] [--max-actions 64]";
    let [ruleset, players, games, threads, out, flags @ ..] = args else {
        return Err(usage.into());
    };
    fn number<T: std::str::FromStr>(text: &str) -> Result<T, String> {
        text.parse().map_err(|_| format!("not a valid number: {text}"))
    }
    let mut cfg = ExportConfig {
        ruleset: Ruleset::from_str(ruleset).ok_or(usage)?,
        players: number(players)?,
        games: number(games)?,
        threads: number(threads)?,
        seed: 20_261_226,
        eps: 0.05,
        max_actions: 64,
    };
    let (mut budget, mut rollouts, mut profile, mut model_path) = (40, 0, None, None);
    for pair in flags.chunks(2) {
        let [flag, value] = pair else {
            return Err(usage.into());
        };
        match flag.as_str() {
            "--profile" => profile = Some(value),
            "--model" => model_path = Some(value),
            "--budget" => budget = number(value)?,
            "--rollouts" => rollouts = number(value)?,
            "--seed" => cfg.seed = number(value)?,
            "--eps" => cfg.eps = number(value)?,
            "--max-actions" => cfg.max_actions = number(value)?,
            _ => return Err(usage.into()),
        }
    }
    if !(2..=MAX_PLAYERS).contains(&cfg.players)
        || cfg.games == 0
        || !(0.0..=1.0).contains(&cfg.eps)
        || !(2..=u16::MAX as usize).contains(&cfg.max_actions)
    {
        return Err(usage.into());
    }
    let make_bot = || -> Result<ApexBot, String> {
        let mut b = ApexBot::new("apex", rollouts).with_plan_budget(budget);
        if let Some(path) = profile {
            b = b.with_profile_file(Path::new(path)).map_err(|e| format!("{path}: {e}"))?;
        }
        Ok(b)
    };
    let bot = make_bot()?;
    let teacher = if let Some(path) = model_path {
        let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
        let net = SuphxNet::from_bytes(&bytes).map_err(|e| format!("{path}: {e}"))?;
        if net.ruleset != cfg.ruleset || net.num_players != cfg.players {
            return Err(format!("{path}: model does not match {:?} {}p", cfg.ruleset, cfg.players));
        }
        Some(DealFishBot::new("teacher", Some(Arc::new(net)), make_bot()?))
    } else {
        None
    };
    let start = Instant::now();
    let samples = export_suphx_with_teacher(&cfg, &bot, teacher.as_ref(), Path::new(out))
        .map_err(|e| format!("{out}: {e}"))?;
    let elapsed = start.elapsed().as_secs_f64();
    println!(
        "{{\"games\":{},\"samples\":{samples},\"elapsed_s\":{elapsed:.3},\"samples_per_s\":{:.1}}}",
        cfg.games,
        samples as f64 / elapsed.max(1e-9)
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features_v2::{CARD_BUCKETS, COLOR_CODES, FLAG_BITS};
    use crate::ffi::{md_code_dim, md_obs_v3_dim, md_vec_free, md_vec_new, md_vec_observe_v3};
    use crate::suphx::BELIEF_PER_OPP;

    /// Builds valid in-memory F32 `MDSW3` weights for `SuphxNet::from_bytes`.
    fn synthetic_mdsw3(ruleset: Ruleset, players: usize, seed: u64) -> Vec<u8> {
        struct Writer {
            out: Vec<u8>,
            rng: Rng,
        }
        impl Writer {
            fn random(&mut self, n: usize, center: f32, spread: f32) {
                for _ in 0..n {
                    let v = center + spread * self.rng.next_normal() as f32;
                    self.out.extend_from_slice(&v.to_le_bytes());
                }
            }
            fn linear(&mut self, input: usize, output: usize) {
                self.random(input * output, 0.0, 1.0 / (input as f32).sqrt());
                self.random(output, 0.0, 0.1);
            }
            fn norm(&mut self, width: usize) {
                self.random(width, 1.0, 0.1);
                self.random(width, 0.0, 0.1);
            }
        }
        let (h, blocks, d) = (24usize, 2usize, 16usize);
        let mut w = Writer { out: Vec::new(), rng: Rng::from_seed(seed) };
        w.out.extend_from_slice(b"MDSW3");
        w.out.extend_from_slice(&[3u8, ruleset as u8, players as u8, 0u8, 0, 0, 0]);
        for size in [OBS_DIM_V3, ACT_DIM, BELIEF_DIM, h, blocks, d] {
            w.out.extend_from_slice(&(size as u32).to_le_bytes());
        }
        w.linear(OBS_DIM_V3, h);
        w.norm(h);
        for _ in 0..blocks {
            w.norm(h);
            w.linear(h, h);
            w.linear(h, h);
        }
        w.norm(h);
        w.linear(h, h / 2);
        w.linear(h / 2, BELIEF_DIM);
        w.linear(h + BELIEF_DIM, d);
        w.linear(d, d);
        w.linear(ACT_DIM, d);
        w.linear(d, d);
        w.norm(3 * d);
        w.linear(3 * d, d / 2);
        w.linear(d / 2, 1);
        w.linear(h, h / 2);
        w.linear(h / 2, players);
        const OPPONENT_WIDTH: usize = 28;
        w.linear(BELIEF_PER_OPP + OPPONENT_WIDTH, d);
        w.random(COLOR_CODES * d, 0.0, 0.3);
        w.random(COLOR_CODES * d, 0.0, 0.3);
        w.random(CARD_BUCKETS * d, 0.0, 0.3);
        w.linear(FLAG_BITS, d);
        w.out
    }

    #[test]
    fn observe_v3_matches_v3_encoders_and_zero_pads() {
        assert_eq!(md_obs_v3_dim(), OBS_DIM_V3);
        assert_eq!(md_code_dim(), CODE_DIM);

        let mut saw_padded = false;
        let mut saw_capped = false;
        for (ruleset, players) in [(Ruleset::Classic, 2), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 4)] {
            for max_actions in [32usize, 6usize] {
                let n = 4;
                let mut vec_env = SuphxVecEnv::new(n, ruleset, players, 2, 101, None);
                let mut rng = Rng::from_seed(202);
                for _ in 0..6 {
                    let mut obs = vec![f32::NAN; n * OBS_DIM_V3];
                    let mut oracle = vec![f32::NAN; n * ORACLE_DIM];
                    let mut belief = vec![f32::NAN; n * BELIEF_DIM];
                    let mut mask = vec![f32::NAN; n * BELIEF_DIM];
                    let mut actions = vec![f32::NAN; n * max_actions * ACT_DIM];
                    let mut codes = vec![0xFFu8; n * max_actions * CODE_DIM];
                    let mut act_counts = vec![0u32; n];
                    let mut out_players = vec![99u8; n];
                    let mut meta = vec![999u16; n * 4];
                    vec_env.observe_v3(
                        max_actions,
                        ObservationV3 {
                            obs: &mut obs,
                            oracle: &mut oracle,
                            belief: &mut belief,
                            belief_mask: &mut mask,
                            actions: &mut actions,
                            codes: &mut codes,
                            action_counts: &mut act_counts,
                            players: &mut out_players,
                            meta: &mut meta,
                        },
                    );
                    for i in 0..n {
                        let env = &vec_env.envs[i];
                        let (state, seat) = (&env.state, env.seat);
                        let mut exp_obs = [0.0f32; OBS_DIM_V3];
                        let mut exp_oracle = [0.0f32; ORACLE_DIM];
                        let mut exp_belief = [0.0f32; BELIEF_DIM];
                        let mut exp_mask = [0.0f32; BELIEF_DIM];
                        encode_obs_v3(state, seat, &mut exp_obs);
                        encode_oracle_obs(state, seat, &mut exp_oracle);
                        encode_belief_targets(state, seat, &mut exp_belief, &mut exp_mask);

                        assert_eq!(&obs[i * OBS_DIM_V3..(i + 1) * OBS_DIM_V3], &exp_obs);
                        assert_eq!(&oracle[i * ORACLE_DIM..(i + 1) * ORACLE_DIM], &exp_oracle);
                        assert_eq!(&belief[i * BELIEF_DIM..(i + 1) * BELIEF_DIM], &exp_belief);
                        assert_eq!(&mask[i * BELIEF_DIM..(i + 1) * BELIEF_DIM], &exp_mask);
                        assert_eq!(out_players[i] as usize, seat);
                        let (mine, rival) = set_counts(state, seat);
                        assert_eq!(
                            &meta[i * 4..(i + 1) * 4],
                            &[mine as u16, rival as u16, state.turn_number as u16, env.focal as u16]
                        );

                        let choices = env.choices();
                        assert_eq!(act_counts[i] as usize, choices.len().max(1));
                        saw_padded |= choices.len() < max_actions;
                        saw_capped |= env.legal.len() > max_actions;

                        let act_row = &actions[i * max_actions * ACT_DIM..(i + 1) * max_actions * ACT_DIM];
                        let code_row = &codes[i * max_actions * CODE_DIM..(i + 1) * max_actions * CODE_DIM];
                        for (k, &action) in choices.iter().enumerate() {
                            let mut exp_act = [0.0f32; ACT_DIM];
                            encode_action(state, seat, action, &mut exp_act);
                            assert_eq!(&act_row[k * ACT_DIM..(k + 1) * ACT_DIM], &exp_act);
                            let exp_code = encode_action_codes(state, seat, action);
                            assert_eq!(&code_row[k * CODE_DIM..(k + 1) * CODE_DIM], &exp_code);
                        }
                        assert!(act_row[choices.len() * ACT_DIM..].iter().all(|&x| x == 0.0));
                        assert!(code_row[choices.len() * CODE_DIM..].iter().all(|&x| x == 0));
                    }
                    let picked: Vec<u32> = act_counts.iter().map(|&c| rng.gen_range(c as usize) as u32).collect();
                    let (mut rewards, mut dones, mut winners, mut prev_seats) =
                        (vec![0.0f32; n], vec![0u8; n], vec![0i8; n], vec![0u8; n]);
                    vec_env.step(
                        &picked,
                        true,
                        Outcome {
                            rewards: &mut rewards,
                            dones: &mut dones,
                            winners: &mut winners,
                            prev_seats: &mut prev_seats,
                        },
                    );
                }
            }
        }
        assert!(saw_padded && saw_capped);

        // Verify FFI md_vec_observe_v3 writes exact encoded buffers and zero-pads trailing slots.
        let (n, max_actions) = (2usize, 32usize);
        let ptr = unsafe { md_vec_new(n, Ruleset::NoMercy as u8, 2, 1, 55, 0, 12, std::ptr::null()) };
        assert!(!ptr.is_null());
        let mut obs = vec![f32::NAN; n * OBS_DIM_V3];
        let mut oracle = vec![f32::NAN; n * ORACLE_DIM];
        let mut belief = vec![f32::NAN; n * BELIEF_DIM];
        let mut mask = vec![f32::NAN; n * BELIEF_DIM];
        let mut actions = vec![f32::NAN; n * max_actions * ACT_DIM];
        let mut codes = vec![0xFFu8; n * max_actions * CODE_DIM];
        let mut counts = vec![0u32; n];
        let mut players = vec![99u8; n];
        let mut meta = vec![999u16; n * 4];
        unsafe {
            md_vec_observe_v3(
                ptr,
                max_actions,
                obs.as_mut_ptr(),
                oracle.as_mut_ptr(),
                belief.as_mut_ptr(),
                mask.as_mut_ptr(),
                actions.as_mut_ptr(),
                codes.as_mut_ptr(),
                counts.as_mut_ptr(),
                players.as_mut_ptr(),
                meta.as_mut_ptr(),
            );
        }
        let env_ref = unsafe { &*ptr };
        for i in 0..n {
            let env = &env_ref.envs[i];
            let mut exp_obs = [0.0f32; OBS_DIM_V3];
            encode_obs_v3(&env.state, env.seat, &mut exp_obs);
            assert_eq!(&obs[i * OBS_DIM_V3..(i + 1) * OBS_DIM_V3], &exp_obs);
            let choices = env.choices();
            let code_row = &codes[i * max_actions * CODE_DIM..(i + 1) * max_actions * CODE_DIM];
            for (k, &action) in choices.iter().enumerate() {
                assert_eq!(
                    &code_row[k * CODE_DIM..(k + 1) * CODE_DIM],
                    &encode_action_codes(&env.state, env.seat, action)
                );
            }
            assert!(code_row[choices.len() * CODE_DIM..].iter().all(|&x| x == 0));
        }
        unsafe { md_vec_free(ptr) };
    }

    #[test]
    fn observe_v3_isolates_hidden_information_to_oracle_only() {
        for (ruleset, players) in [(Ruleset::NoMercy, 2), (Ruleset::NoMercy, 4), (Ruleset::Classic, 2)] {
            let net = SuphxNet::from_bytes(&synthetic_mdsw3(ruleset, players, 7)).unwrap();
            let mut checked = 0usize;
            for seed in 1u64..=20 {
                if checked >= 5 {
                    break;
                }
                let mut state = GameState::new(ruleset, players, seed);
                let mut rng = Rng::from_seed(seed.wrapping_mul(31) + 9);
                for step in 0usize..80 {
                    let legal = state.legal_actions();
                    if legal.is_empty() {
                        break;
                    }
                    if step >= 8 && legal.len() >= 2 && !state.draw_pile.is_empty() {
                        let seat = state.decision_player();
                        let swap = (0..players)
                            .filter(|&opp| opp != seat)
                            .find_map(|opp| {
                                let known = &state.public_memory.known_hand[opp];
                                state.players[opp].hand.iter().enumerate().find_map(|(h_idx, &h_id)| {
                                    if known.contains(&h_id) {
                                        return None;
                                    }
                                    let h_bucket = state.catalog[h_id as usize].canonical_bucket;
                                    state.draw_pile.iter().enumerate().find_map(|(d_idx, &d_id)| {
                                        (state.catalog[d_id as usize].canonical_bucket != h_bucket)
                                            .then_some((opp, h_idx, d_idx))
                                    })
                                })
                            });
                        if let Some((opp, h_idx, d_idx)) = swap {
                            let mut swapped = state.clone();
                            std::mem::swap(&mut swapped.players[opp].hand[h_idx], &mut swapped.draw_pile[d_idx]);
                            swapped.verify_invariants().unwrap();
                            assert_eq!(state.players[opp].hand.len(), swapped.players[opp].hand.len());
                            assert_eq!(state.draw_pile.len(), swapped.draw_pile.len());
                            assert_eq!(state.public_memory, swapped.public_memory);
                            assert_eq!(state.players[seat].hand, swapped.players[seat].hand);
                            for p in 0..players {
                                assert_eq!(state.players[p].bank, swapped.players[p].bank);
                                assert_eq!(state.players[p].sets, swapped.players[p].sets);
                            }
                            let swapped_legal = swapped.legal_actions();
                            assert_eq!(swapped_legal, legal);

                            let max_actions = 64usize;
                            let mut vec_env = SuphxVecEnv::new(2, ruleset, players, 1, 1, None);
                            vec_env.envs[0].state = state.clone();
                            vec_env.envs[0].legal = legal.clone();
                            vec_env.envs[0].offered = None;
                            vec_env.envs[0].seat = seat;
                            vec_env.envs[0].focal = 0;
                            vec_env.envs[1].state = swapped.clone();
                            vec_env.envs[1].legal = swapped_legal;
                            vec_env.envs[1].offered = None;
                            vec_env.envs[1].seat = seat;
                            vec_env.envs[1].focal = 0;

                            let mut obs = vec![f32::NAN; 2 * OBS_DIM_V3];
                            let mut oracle = vec![f32::NAN; 2 * ORACLE_DIM];
                            let mut belief = vec![f32::NAN; 2 * BELIEF_DIM];
                            let mut mask = vec![f32::NAN; 2 * BELIEF_DIM];
                            let mut actions = vec![f32::NAN; 2 * max_actions * ACT_DIM];
                            let mut codes = vec![0xFFu8; 2 * max_actions * CODE_DIM];
                            let mut act_counts = vec![0u32; 2];
                            let mut out_players = vec![99u8; 2];
                            let mut meta = vec![999u16; 8];
                            vec_env.observe_v3(
                                max_actions,
                                ObservationV3 {
                                    obs: &mut obs,
                                    oracle: &mut oracle,
                                    belief: &mut belief,
                                    belief_mask: &mut mask,
                                    actions: &mut actions,
                                    codes: &mut codes,
                                    action_counts: &mut act_counts,
                                    players: &mut out_players,
                                    meta: &mut meta,
                                },
                            );

                            let (obs_a, obs_b) = obs.split_at(OBS_DIM_V3);
                            let (oracle_a, oracle_b) = oracle.split_at(ORACLE_DIM);
                            let (act_a, act_b) = actions.split_at(max_actions * ACT_DIM);
                            let (code_a, code_b) = codes.split_at(max_actions * CODE_DIM);

                            assert!(obs_a.iter().zip(obs_b).all(|(x, y)| x.to_bits() == y.to_bits()));
                            assert!(act_a.iter().zip(act_b).all(|(x, y)| x.to_bits() == y.to_bits()));
                            assert_eq!(code_a, code_b);
                            assert_eq!(act_counts[0], act_counts[1]);
                            assert_eq!(out_players[0], out_players[1]);
                            assert_ne!(oracle_a, oracle_b);

                            let eval_a = net.evaluate(&state, seat, &legal);
                            let eval_b = net.evaluate(&swapped, seat, &legal);
                            assert_eq!(eval_a.win_prob.to_bits(), eval_b.win_prob.to_bits());
                            assert!(eval_a
                                .seat_win_probs
                                .iter()
                                .zip(&eval_b.seat_win_probs)
                                .all(|(x, y)| x.to_bits() == y.to_bits()));
                            assert!(eval_a
                                .belief_probs
                                .iter()
                                .zip(&eval_b.belief_probs)
                                .all(|(x, y)| x.to_bits() == y.to_bits()));
                            assert!(eval_a
                                .action_logits
                                .iter()
                                .zip(&eval_b.action_logits)
                                .all(|(x, y)| x.to_bits() == y.to_bits()));
                            assert!(eval_a
                                .action_probs
                                .iter()
                                .zip(&eval_b.action_probs)
                                .all(|(x, y)| x.to_bits() == y.to_bits()));

                            checked += 1;
                            if checked >= 5 {
                                break;
                            }
                        }
                    }
                    let action = legal[rng.gen_range(legal.len())];
                    state.step(action);
                }
            }
            assert!(checked >= 5, "{ruleset:?} {players}p only checked {checked} swaps");
        }
    }
}
