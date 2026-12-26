//! Training bridge for asymmetric actor-critic learners ("DealSuphx"): perfect-information critic
//! features, hidden-hand belief targets, a batched environment and a dataset exporter.
//!
//! `encode_oracle_obs` and `encode_belief_targets` read hidden cards. They may feed a critic, a
//! teacher or a loss, never the policy that plays. `encode_obs` and `encode_action` stay the only
//! inputs of the policy.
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
use crate::cards::{CardDef, CardKind, Color, Ruleset, NUM_BUCKETS, NUM_COLORS};
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PlayerState, MAX_PLAYERS};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::mem::discriminant;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::Mutex;
use std::time::Instant;

const MAX_OPPONENTS: usize = MAX_PLAYERS - 1;
const ORACLE_PER_OPP: usize = NUM_BUCKETS + 8;
const ORACLE_DRAW: usize = MAX_OPPONENTS * ORACLE_PER_OPP;

/// Privileged critic input.
pub const ORACLE_DIM: usize = 224;
pub const BELIEF_PER_OPP: usize = 16;
pub const BELIEF_DIM: usize = MAX_OPPONENTS * BELIEF_PER_OPP;

/// Divisors for the draw-pile counts that `draw_slot` maps to slots 0..12.
const DRAW_SCALE: [f32; 12] = [5.0, 3.0, 3.0, 3.0, 2.0, 3.0, 10.0, 3.0, 2.0, 9.0, 8.0, 6.0];

const _: () = assert!(ORACLE_DRAW + DRAW_SCALE.len() + NUM_COLORS + 2 == ORACLE_DIM);

/// Seats after `player` in turn order, paired with their slot.
fn opponents(state: &GameState, player: usize) -> impl Iterator<Item = (usize, &PlayerState)> {
    (0..state.num_players - 1).map(move |slot| (slot, &state.players[(player + 1 + slot) % state.num_players]))
}

fn is_steal(kind: CardKind) -> bool {
    matches!(
        kind,
        CardKind::SlyDeal
            | CardKind::ForcedDeal
            | CardKind::SuperSlyDeal
            | CardKind::MarketCrash
            | CardKind::Repossession
    )
}

fn is_wild(kind: CardKind) -> bool {
    matches!(kind, CardKind::DualWild(_, _) | CardKind::RainbowWild)
}

/// Whether laying at most `plays` properties from hand finishes a new set. Ignores steals, wild
/// moves on the table and debts.
fn can_complete_set(ps: &PlayerState, plays: usize, catalog: &[CardDef]) -> bool {
    let in_hand = |keep: &dyn Fn(CardKind) -> bool| {
        ps.hand.iter().filter(|&&id| keep(catalog[id as usize].kind)).count()
    };
    let rainbows = in_hand(&|kind| kind.is_rainbow_wild());
    Color::ALL.into_iter().any(|c| {
        let solid = in_hand(&|kind| !kind.is_rainbow_wild() && kind.can_sit_on_color(c));
        let anchored = ps.has_non_rainbow_in(c, catalog);
        let missing = c.set_size().saturating_sub(ps.sets[c.idx()].len()).max(!anchored as usize);
        !ps.is_complete_set(c, catalog)
            && (anchored || solid > 0)
            && missing <= plays
            && missing <= solid + rainbows
    })
}

fn draw_slot(kind: CardKind) -> Option<usize> {
    Some(match kind {
        CardKind::JustSayNo => 0,
        CardKind::DealBreaker => 1,
        CardKind::SuperSlyDeal => 2,
        CardKind::MarketCrash => 3,
        CardKind::Repossession => 4,
        CardKind::ToughLuck => 5,
        CardKind::PassGo | CardKind::PassGoGoGo => 6,
        CardKind::GoAgain => 7,
        CardKind::RainbowWild => 8,
        CardKind::DualWild(_, _) => 9,
        CardKind::DoubleTheRent | CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent => 10,
        CardKind::DebtCollector | CardKind::Yoink | CardKind::ForcedDebt => 11,
        CardKind::Property(c) => DRAW_SCALE.len() + c.idx(),
        _ => return None,
    })
}

/// Encodes what `player` cannot see. Critic and teacher input only.
///
/// Four opponent blocks of 50 in turn order, zero for empty seats: the hand histogram (0.25 per
/// card), then has Just Say No, their number / 3, has Deal Breaker, has a steal, has Tough Luck,
/// has a wild, properties / 5, can finish a set this turn. Then 24 for the draw pile: counts of
/// the `draw_slot` groups, share left of each color's natural properties, draw and discard sizes.
pub fn encode_oracle_obs(state: &GameState, player: usize, out: &mut [f32; ORACLE_DIM]) {
    out.fill(0.0);
    let cat = &state.catalog;
    for (slot, ps) in opponents(state, player) {
        let block = &mut out[slot * ORACLE_PER_OPP..][..ORACLE_PER_OPP];
        for &id in &ps.hand {
            block[cat[id as usize].canonical_bucket as usize] += 0.25;
        }
        let count = |keep: &dyn Fn(CardKind) -> bool| {
            ps.hand.iter().filter(|&&id| keep(cat[id as usize].kind)).count() as f32
        };
        let has = |keep: &dyn Fn(CardKind) -> bool| count(keep).min(1.0);
        let is_active = std::ptr::eq(ps, &state.players[state.active_player]);
        let plays = if is_active { state.plays_left as usize } else { 3 };
        block[NUM_BUCKETS..].copy_from_slice(&[
            has(&|k| k == CardKind::JustSayNo),
            count(&|k| k == CardKind::JustSayNo) / 3.0,
            has(&|k| k == CardKind::DealBreaker),
            has(&is_steal),
            has(&|k| k == CardKind::ToughLuck),
            has(&is_wild),
            count(&CardKind::is_property_like) / 5.0,
            can_complete_set(ps, plays, cat) as u8 as f32,
        ]);
    }

    let draw = &mut out[ORACLE_DRAW..];
    for slot in state.draw_pile.iter().filter_map(|&id| draw_slot(cat[id as usize].kind)) {
        draw[slot] += 1.0;
    }
    let sizes = Color::ALL.into_iter().map(|c| c.set_size() as f32);
    for (x, scale) in draw.iter_mut().zip(DRAW_SCALE.into_iter().chain(sizes)) {
        *x /= scale;
    }
    let piles = DRAW_SCALE.len() + NUM_COLORS;
    draw[piles] = state.draw_pile.len() as f32 / 115.0;
    draw[piles + 1] = state.discard_pile.len() as f32 / 115.0;
}

/// Encodes what each opponent of `player` really holds, as 0/1 training targets.
///
/// Four opponent blocks of 16 in turn order: Just Say No, two or more of them, Deal Breaker,
/// another steal, a tempo card (Tough Luck, Pass Go, Go Again), a wild, then one flag per color
/// for a card that can sit on it. `mask` is 1 for real opponents and 0 for empty seats.
pub fn encode_belief_targets(
    state: &GameState,
    player: usize,
    out: &mut [f32; BELIEF_DIM],
    mask: &mut [f32; BELIEF_DIM],
) {
    out.fill(0.0);
    mask.fill(0.0);
    for (slot, ps) in opponents(state, player) {
        let base = slot * BELIEF_PER_OPP;
        mask[base..base + BELIEF_PER_OPP].fill(1.0);
        let block = &mut out[base..base + BELIEF_PER_OPP];
        for kind in ps.hand.iter().map(|&id| state.catalog[id as usize].kind) {
            match kind {
                CardKind::JustSayNo if block[0] == 1.0 => block[1] = 1.0,
                CardKind::JustSayNo => block[0] = 1.0,
                CardKind::DealBreaker => block[2] = 1.0,
                CardKind::ToughLuck | CardKind::PassGo | CardKind::PassGoGoGo | CardKind::GoAgain => {
                    block[4] = 1.0
                }
                kind if is_steal(kind) => block[3] = 1.0,
                kind if is_wild(kind) => block[5] = 1.0,
                _ => {}
            }
            for c in Color::ALL.into_iter().filter(|&c| kind.can_sit_on_color(c)) {
                block[6 + c.idx()] = 1.0;
            }
        }
    }
}

/// Indices of at most `cap` legal actions, in order. When some must go, the most numerous action
/// types are thinned evenly first, so rare moves such as Deal Breaker always stay on offer.
fn capped(legal: &[Action], cap: usize) -> Vec<usize> {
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
fn capped_with(legal: &[Action], cap: usize, pick: usize) -> (Vec<usize>, usize) {
    let mut kept = capped(legal, cap);
    if !kept.contains(&pick) {
        let swap = (0..kept.len())
            .filter(|&at| discriminant(&legal[kept[at]]) == discriminant(&legal[pick]))
            .min_by_key(|&at| kept[at].abs_diff(pick))
            .unwrap_or(kept.len() - 1);
        kept[swap] = pick;
        kept.sort_unstable();
    }
    let at = kept.iter().position(|&i| i == pick).unwrap();
    (kept, at)
}

/// Complete sets of `seat` and of its strongest opponent.
fn set_counts(state: &GameState, seat: usize) -> (u8, u8) {
    let best = opponents(state, seat).map(|(_, ps)| ps.complete_sets_count(&state.catalog)).max();
    (state.players[seat].complete_sets_count(&state.catalog), best.unwrap_or(0))
}

/// Decision randomness per seat, seeded as in `arena::play_game`.
fn seat_rngs(seed: u64, players: usize) -> Vec<Rng> {
    (1..=players as u64).map(|i| Rng::from_seed(seed ^ i.wrapping_mul(0x9E37_79B9_7F4A_7C15))).collect()
}

struct Env {
    state: GameState,
    /// Legal actions at the pending decision, empty once the game is over.
    legal: Vec<Action>,
    /// The subset last shown by `observe`, when not all of `legal` fit.
    offered: Option<Vec<Action>>,
    /// Who decides now, or who decided last once the game is over.
    seat: usize,
    focal: usize,
    episode: u64,
    /// Whether the final reward was already paid.
    paid: bool,
    rngs: Vec<Rng>,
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
    envs: Vec<Env>,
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
            env.offered = (env.legal.len() > max_actions)
                .then(|| capped(&env.legal, max_actions).into_iter().map(|i| env.legal[i]).collect());
            let (state, seat) = (&env.state, env.seat);
            encode_obs(state, seat, obs.try_into().unwrap());
            encode_oracle_obs(state, seat, oracle.try_into().unwrap());
            encode_belief_targets(state, seat, belief.try_into().unwrap(), mask.try_into().unwrap());
            let choices = env.choices();
            let (shown, rest) = actions.split_at_mut(choices.len() * ACT_DIM);
            for (slot, &action) in shown.chunks_exact_mut(ACT_DIM).zip(choices) {
                encode_action(state, seat, action, slot.try_into().unwrap());
            }
            rest.fill(0.0);
            *count = choices.len().max(1) as u32;
            *player = seat as u8;
            let (mine, rival) = set_counts(state, seat);
            meta.copy_from_slice(&[mine as u16, rival as u16, state.turn_number as u16, env.focal as u16]);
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
fn record_game(cfg: &ExportConfig, bot: &ApexBot, game: usize) -> (u64, Vec<u8>) {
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
        let decision = bot.decide(&state, &legal, &mut rngs[seat]);
        let pick = legal.iter().position(|&a| a == decision.action).expect("the bot plays a legal action");
        let explore = matches!(state.decision, PendingDecision::MainTurn)
            && explorer.next_f64() < cfg.eps
            && decision.lethal.is_none()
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
    let mut file = File::create(out)?;
    let mut header = Vec::with_capacity(32);
    header.extend(MAGIC);
    header.extend([VERSION, cfg.ruleset as u8, cfg.players as u8]);
    for dim in [OBS_DIM, ORACLE_DIM, BELIEF_DIM, ACT_DIM] {
        header.extend((dim as u32).to_le_bytes());
    }
    header.extend(0u64.to_le_bytes());
    file.write_all(&header)?;

    let next = AtomicUsize::new(0);
    let threads = cfg.threads.max(1);
    let (sender, receiver) = sync_channel(threads);
    let mut samples = 0;
    std::thread::scope(|scope| -> io::Result<()> {
        for _ in 0..threads {
            let (sender, next) = (sender.clone(), &next);
            scope.spawn(move || loop {
                let game = next.fetch_add(1, Ordering::Relaxed);
                if game >= cfg.games || sender.send((game, record_game(cfg, bot, game))).is_err() {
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
    let usage = "export-suphx <classic|no_mercy> <2..5> <games> <threads> <out.suphx> [--profile p.json] [--budget 40] [--rollouts 0] [--seed 20261226] [--eps 0.05] [--max-actions 64]";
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
    let (mut budget, mut rollouts, mut profile) = (40, 0, None);
    for pair in flags.chunks(2) {
        let [flag, value] = pair else {
            return Err(usage.into());
        };
        match flag.as_str() {
            "--profile" => profile = Some(value),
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
    let mut bot = ApexBot::new("apex", rollouts).with_plan_budget(budget);
    if let Some(path) = profile {
        bot = bot.with_profile_file(Path::new(path)).map_err(|e| format!("{path}: {e}"))?;
    }
    let start = Instant::now();
    let samples = export_suphx(&cfg, &bot, Path::new(out)).map_err(|e| format!("{out}: {e}"))?;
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
    use crate::arena::play_game;
    use crate::ffi::*;
    use std::ffi::CString;

    const TABLES: [(Ruleset, usize); 4] =
        [(Ruleset::Classic, 2), (Ruleset::Classic, 4), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 5)];

    fn oracle(s: &GameState, p: usize) -> [f32; ORACLE_DIM] {
        let mut out = [f32::NAN; ORACLE_DIM];
        encode_oracle_obs(s, p, &mut out);
        out
    }

    fn belief(s: &GameState, p: usize) -> ([f32; BELIEF_DIM], [f32; BELIEF_DIM]) {
        let (mut out, mut mask) = ([f32::NAN; BELIEF_DIM], [f32::NAN; BELIEF_DIM]);
        encode_belief_targets(s, p, &mut out, &mut mask);
        (out, mask)
    }

    /// Everything the policy sees at the pending decision.
    fn policy_view(s: &GameState) -> (Vec<Action>, Vec<f32>) {
        let p = s.decision_player();
        let legal = s.legal_actions();
        let mut obs = [0.0; OBS_DIM];
        encode_obs(s, p, &mut obs);
        let mut view = obs.to_vec();
        for &a in &legal {
            let mut row = [0.0; ACT_DIM];
            encode_action(s, p, a, &mut row);
            view.extend(row);
        }
        (legal, view)
    }

    /// Trades `seat`'s whole hand for exactly `kinds`, taken from the draw pile.
    fn give(s: &mut GameState, seat: usize, kinds: &[CardKind]) {
        let hand = std::mem::take(&mut s.players[seat].hand);
        s.draw_pile.extend(hand);
        for &kind in kinds {
            let at = s.draw_pile.iter().position(|&id| s.catalog[id as usize].kind == kind).unwrap();
            let id = s.draw_pile.remove(at);
            s.players[seat].hand.push(id);
        }
    }

    #[test]
    fn hidden_hands_reach_the_critic_but_never_the_policy() {
        for (ruleset, players) in TABLES {
            let mut s = GameState::new(ruleset, players, 5);
            let mut rng = Rng::from_seed(9);
            let mut differed = 0;
            for _ in 0..300 {
                let legal = s.legal_actions();
                if legal.is_empty() {
                    break;
                }
                let me = s.decision_player();
                let other = s.determinize(me, &mut rng);
                assert_eq!(policy_view(&s), policy_view(&other));
                differed += (oracle(&s, me) != oracle(&other, me) && belief(&s, me) != belief(&other, me)) as u32;
                s.step(legal[rng.gen_range(legal.len())]);
            }
            assert!(differed > 20, "{ruleset:?} {players}p: {differed}");
        }
    }

    #[test]
    fn oracle_and_belief_describe_the_hands() {
        let mut s = GameState::new(Ruleset::Classic, 3, 1);
        give(&mut s, 2, &[CardKind::JustSayNo, CardKind::JustSayNo, CardKind::SlyDeal, CardKind::PassGo]);
        give(
            &mut s,
            0,
            &[
                CardKind::Property(Color::Brown),
                CardKind::DualWild(Color::LightBlue, Color::Brown),
                CardKind::DealBreaker,
            ],
        );
        s.verify_invariants().unwrap();
        let before = policy_view(&s);

        let (targets, _) = belief(&s, 1);
        let mut expected = [0.0; BELIEF_DIM];
        for i in [0, 1, 3, 4] {
            expected[i] = 1.0;
        }
        for i in [2, 5, 6 + Color::Brown.idx(), 6 + Color::LightBlue.idx()] {
            expected[BELIEF_PER_OPP + i] = 1.0;
        }
        assert_eq!(targets, expected);

        let view = oracle(&s, 1);
        assert_eq!(view[CardKind::JustSayNo.bucket() as usize], 0.5);
        assert_eq!(view[NUM_BUCKETS..ORACLE_PER_OPP], [1.0, 2.0 / 3.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
        let second = &view[ORACLE_PER_OPP..2 * ORACLE_PER_OPP];
        assert_eq!(second[NUM_BUCKETS..], [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.4, 1.0]);
        assert!(view[2 * ORACLE_PER_OPP..ORACLE_DRAW].iter().all(|&x| x == 0.0));
        let left = |kind| s.draw_pile.iter().filter(|&&id| s.catalog[id as usize].kind == kind).count() as f32;
        assert_eq!(view[ORACLE_DRAW], left(CardKind::JustSayNo) / 5.0);
        assert_eq!(view[ORACLE_DRAW + 1], left(CardKind::DealBreaker) / 3.0);
        assert_eq!(view[ORACLE_DRAW + 12], left(CardKind::Property(Color::Brown)) / 2.0);
        assert_eq!(view[ORACLE_DIM - 2], s.draw_pile.len() as f32 / 115.0);

        // One play is not enough for two cards.
        s.plays_left = 1;
        assert_eq!(oracle(&s, 1)[2 * ORACLE_PER_OPP - 1], 0.0);
        s.plays_left = 3;

        // Seat 0 decides. Swapping the cards of the other two is invisible to it.
        let hands = (s.players[1].hand.clone(), s.players[2].hand.clone());
        let old = (oracle(&s, 0), belief(&s, 0));
        s.players[1].hand[..4].copy_from_slice(&hands.1);
        s.players[2].hand.copy_from_slice(&hands.0[..4]);
        s.verify_invariants().unwrap();
        assert_eq!(policy_view(&s), before);
        assert_ne!(oracle(&s, 0), old.0);
        assert_ne!(belief(&s, 0), old.1);
    }

    #[test]
    fn a_set_of_rainbow_wilds_needs_a_solid_card() {
        let mut s = GameState::new(Ruleset::Classic, 2, 1);
        give(&mut s, 0, &[CardKind::RainbowWild, CardKind::RainbowWild]);
        let can = |s: &GameState, plays| can_complete_set(&s.players[0], plays, &s.catalog);
        assert!(!can(&s, 3));
        give(&mut s, 0, &[CardKind::RainbowWild, CardKind::Property(Color::Utility)]);
        assert!(can(&s, 2));
        assert!(!can(&s, 1));
    }

    #[test]
    fn belief_mask_covers_exactly_the_real_opponents() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            for players in 2..=5 {
                let s = GameState::new(ruleset, players, 3);
                for p in 0..players {
                    let (targets, mask) = belief(&s, p);
                    let real = (players - 1) * BELIEF_PER_OPP;
                    assert!(mask[..real].iter().all(|&m| m == 1.0));
                    assert!(mask[real..].iter().chain(&targets[real..]).all(|&x| x == 0.0));
                    assert!(targets.iter().all(|&x| x == 0.0 || x == 1.0));
                    let hidden = &oracle(&s, p)[(players - 1) * ORACLE_PER_OPP..ORACLE_DRAW];
                    assert!(hidden.iter().all(|&x| x == 0.0));
                }
            }
        }
    }

    #[test]
    fn capping_thins_common_moves_and_keeps_the_pick() {
        let mut legal = vec![Action::EndTurn];
        legal.extend((0..50).map(|i| Action::PlaySlyDeal { hand_idx: 0, target: 1, color: Color::Red, card_idx: i }));
        legal.extend((0..5).map(|i| Action::BankCard { hand_idx: i }));
        legal.push(Action::PlayDealBreaker { hand_idx: 6, target: 1, color: Color::Red });
        for cap in 1..=legal.len() + 1 {
            let kept = capped(&legal, cap);
            assert_eq!(kept.len(), cap.min(legal.len()));
            assert!(kept.windows(2).all(|w| w[0] < w[1]));
            for pick in 0..legal.len() {
                let (kept, at) = capped_with(&legal, cap, pick);
                assert_eq!((kept.len(), kept[at]), (cap.min(legal.len()), pick));
                assert!(kept.windows(2).all(|w| w[0] < w[1]));
            }
        }
        let kept = capped(&legal, 16);
        assert!([0, 51, 52, 53, 54, 55, 56].iter().all(|i| kept.contains(i)));
    }

    /// Python's side of the C ABI.
    struct Client {
        ptr: *mut SuphxVecEnv,
        max_actions: usize,
        obs: Vec<f32>,
        oracle: Vec<f32>,
        belief: Vec<f32>,
        mask: Vec<f32>,
        actions: Vec<f32>,
        counts: Vec<u32>,
        players: Vec<u8>,
        meta: Vec<u16>,
        rewards: Vec<f32>,
        dones: Vec<u8>,
        winners: Vec<i8>,
        prev_seats: Vec<u8>,
    }

    impl Client {
        fn new(n: usize, (ruleset, players): (Ruleset, usize), threads: usize, mode: u8, max_actions: usize) -> Self {
            let ptr = unsafe {
                md_vec_new(n, ruleset as u8, players as u8, threads, 77, mode, 12, std::ptr::null())
            };
            assert!(!ptr.is_null());
            Self {
                ptr,
                max_actions,
                obs: vec![f32::NAN; n * md_obs_dim()],
                oracle: vec![f32::NAN; n * md_oracle_dim()],
                belief: vec![f32::NAN; n * md_belief_dim()],
                mask: vec![f32::NAN; n * md_belief_dim()],
                actions: vec![f32::NAN; n * max_actions * md_act_dim()],
                counts: vec![0; n],
                players: vec![9; n],
                meta: vec![999; n * 4],
                rewards: vec![f32::NAN; n],
                dones: vec![9; n],
                winners: vec![9; n],
                prev_seats: vec![9; n],
            }
        }

        fn env(&self) -> &SuphxVecEnv {
            unsafe { &*self.ptr }
        }

        fn observe(&mut self) {
            unsafe {
                md_vec_observe(
                    self.ptr,
                    self.max_actions,
                    self.obs.as_mut_ptr(),
                    self.oracle.as_mut_ptr(),
                    self.belief.as_mut_ptr(),
                    self.mask.as_mut_ptr(),
                    self.actions.as_mut_ptr(),
                    self.counts.as_mut_ptr(),
                    self.players.as_mut_ptr(),
                    self.meta.as_mut_ptr(),
                );
            }
        }

        fn step(&mut self, actions: &[u32], auto_reset: bool) {
            unsafe {
                md_vec_step(
                    self.ptr,
                    actions.as_ptr(),
                    self.rewards.as_mut_ptr(),
                    self.dones.as_mut_ptr(),
                    self.winners.as_mut_ptr(),
                    self.prev_seats.as_mut_ptr(),
                    auto_reset as u8,
                );
            }
        }

        fn random_actions(&self, rng: &mut Rng) -> Vec<u32> {
            self.counts.iter().map(|&n| rng.gen_range(n as usize) as u32).collect()
        }
    }

    impl Drop for Client {
        fn drop(&mut self) {
            unsafe { md_vec_free(self.ptr) };
        }
    }

    /// Plays random moves over the C ABI and returns everything it reported.
    fn drive(table: (Ruleset, usize), threads: usize, mode: u8, steps: usize) -> Vec<(Vec<u8>, Vec<i8>, Vec<u16>)> {
        let n = 6;
        let mut client = Client::new(n, table, threads, mode, 24);
        let mut rng = Rng::from_seed(3);
        let mut log = Vec::new();
        for _ in 0..steps {
            client.observe();
            for i in 0..n {
                let count = client.counts[i] as usize;
                let env = &client.env().envs[i];
                env.state.verify_invariants().unwrap();
                assert!((2..=24).contains(&count));
                assert_eq!(count, env.legal.len().min(24));
                assert_eq!(client.players[i] as usize, env.state.decision_player());
                assert_eq!(client.meta[i * 4 + 3] as usize, env.focal);
                if mode == 1 {
                    assert_eq!(client.players[i] as usize, env.focal);
                }
                let rows = &client.actions[i * 24 * ACT_DIM..][..24 * ACT_DIM];
                for (k, row) in rows.chunks(ACT_DIM).enumerate() {
                    assert_eq!(row[..35].iter().sum::<f32>(), (k < count) as u8 as f32);
                }
            }
            assert!(client.obs.iter().chain(&client.oracle).chain(&client.belief).all(|x| x.is_finite()));
            let (players, meta) = (client.players.clone(), client.meta.clone());
            client.step(&client.random_actions(&mut rng), true);
            for i in 0..n {
                assert_eq!(client.prev_seats[i], players[i]);
                let expected = match client.winners[i] {
                    -1 => 0.0,
                    w if w as u8 == players[i] => 1.0,
                    _ => -1.0,
                };
                assert_eq!(client.rewards[i], expected);
                assert!(client.dones[i] == 1 || client.winners[i] == -1);
                let focal = meta[i * 4 + 3] as usize;
                assert_eq!(client.env().envs[i].focal, (focal + client.dones[i] as usize) % table.1);
            }
            log.push((client.dones.clone(), client.winners.clone(), meta));
        }
        log
    }

    /// Games finish, and the thread count changes nothing.
    fn check_whole_games(ruleset: Ruleset, mode: u8, steps: usize) {
        for table in TABLES.into_iter().filter(|table| table.0 == ruleset) {
            let log = drive(table, 4, mode, steps);
            assert!(log.iter().any(|(dones, ..)| dones.contains(&1)), "{table:?} mode {mode}");
            assert_eq!(log, drive(table, 1, mode, steps));
        }
    }

    #[test]
    fn classic_self_play_runs_whole_games() {
        check_whole_games(Ruleset::Classic, 0, 900);
    }

    #[test]
    fn no_mercy_self_play_runs_whole_games() {
        check_whole_games(Ruleset::NoMercy, 0, 900);
    }

    #[test]
    fn classic_focal_play_runs_whole_games() {
        check_whole_games(Ruleset::Classic, 1, 160);
    }

    #[test]
    fn no_mercy_focal_play_runs_whole_games() {
        check_whole_games(Ruleset::NoMercy, 1, 160);
    }

    #[test]
    fn focal_games_on_given_deals_match_the_arena() {
        for (ruleset, players) in TABLES {
            let seeds: Vec<u64> = (0..4).map(|i| 1000 + i / 2).collect();
            let focal: Vec<u8> = (0..4).map(|i| (i % 2) as u8).collect();
            let bot = ApexBot::new("apex", 0).with_plan_budget(12);
            let mut client = Client::new(4, (ruleset, players), 2, 1, 64);
            unsafe { md_vec_reset_deals(client.ptr, seeds.as_ptr(), focal.as_ptr()) };
            client.observe();
            let first = client.obs.clone();
            let mut paid = [0.0; 4];
            while client.dones != [1; 4] {
                let actions: Vec<u32> = client
                    .env()
                    .envs
                    .iter()
                    .map(|env| {
                        if env.legal.is_empty() {
                            return 0;
                        }
                        let action = bot.decide(&env.state, &env.legal, &mut Rng::from_seed(0)).action;
                        env.legal.iter().position(|&a| a == action).unwrap() as u32
                    })
                    .collect();
                client.step(&actions, false);
                for (total, reward) in paid.iter_mut().zip(&client.rewards) {
                    *total += reward;
                }
            }
            for i in 0..4 {
                let winner = play_game(ruleset, &vec![&bot as &dyn crate::bots::Bot; players], seeds[i]).winner;
                assert_eq!(client.winners[i], winner.map_or(-1, |w| w as i8));
                let result = winner.map_or(0.0, |w| if w == focal[i] as usize { 1.0 } else { -1.0 });
                assert_eq!(paid[i], result);
            }

            // A finished game stays finished, pays once and still shows a usable row.
            client.observe();
            assert_eq!(client.counts, [1; 4]);
            assert!(client.actions.iter().all(|&x| x == 0.0));
            assert_eq!(client.players, focal);
            let winners = client.winners.clone();
            client.step(&[0; 4], false);
            assert_eq!((&client.dones, &client.winners), (&vec![1; 4], &winners));
            assert_eq!(client.rewards, [0.0; 4]);

            unsafe { md_vec_reset_deals(client.ptr, seeds.as_ptr(), focal.as_ptr()) };
            client.observe();
            assert_eq!(client.obs, first);
        }
    }

    #[test]
    fn bad_settings_give_a_null_env() {
        let missing = CString::new("/nonexistent/profile.json").unwrap();
        let make = |ruleset, players, mode, path| unsafe { md_vec_new(1, ruleset, players, 1, 1, mode, 12, path) };
        assert!(make(1, 2, 1, missing.as_ptr()).is_null());
        assert!(make(2, 2, 0, std::ptr::null()).is_null());
        assert!(make(1, 6, 0, std::ptr::null()).is_null());
        assert!(make(1, 2, 2, std::ptr::null()).is_null());
        let empty = CString::new("").unwrap();
        let env = make(1, 2, 1, empty.as_ptr());
        assert!(!env.is_null());
        unsafe { md_vec_free(env) };
    }

    #[test]
    fn exported_files_parse_and_do_not_depend_on_threads() {
        let u16_at = |b: &[u8], at: usize| u16::from_le_bytes(b[at..at + 2].try_into().unwrap());
        let u32_at = |b: &[u8], at: usize| u32::from_le_bytes(b[at..at + 4].try_into().unwrap()) as usize;
        let f32_at = |b: &[u8], at: usize| f32::from_le_bytes(b[at..at + 4].try_into().unwrap());
        let bot = ApexBot::new("apex", 0).with_plan_budget(12);
        for (ruleset, players) in TABLES {
            let export = |threads: usize| {
                let name = format!("suphx-{}-{ruleset:?}-{players}-{threads}.suphx", std::process::id());
                let path = std::env::temp_dir().join(name);
                let cfg = ExportConfig { ruleset, players, games: 5, threads, seed: 8, eps: 0.3, max_actions: 12 };
                let samples = export_suphx(&cfg, &bot, &path).unwrap();
                let bytes = std::fs::read(&path).unwrap();
                std::fs::remove_file(&path).unwrap();
                (samples, bytes)
            };
            let (samples, bytes) = export(3);
            assert_eq!(export(1), (samples, bytes.clone()));

            assert_eq!(bytes[..8], [b'M', b'D', b'S', b'X', b'1', 1, ruleset as u8, players as u8]);
            assert_eq!([8, 12, 16, 20].map(|at| u32_at(&bytes, at)), [OBS_DIM, ORACLE_DIM, BELIEF_DIM, ACT_DIM]);
            assert_eq!(u64::from_le_bytes(bytes[24..32].try_into().unwrap()), samples);
            let (mut at, mut read, mut explored) = (32, 0, 0);
            while at < bytes.len() {
                let record = &bytes[at..];
                let (n, chosen) = (u16_at(record, 0) as usize, u16_at(record, 2) as usize);
                assert!((2..=12).contains(&n) && chosen < n);
                assert!((record[4] as usize) < players);
                assert!((-1..players as i8).contains(&(record[5] as i8)));
                assert!(record[6] < 3 && record[7] < 3);
                assert!(u16_at(record, 8) >= 1 && u16_at(record, 10) <= EXPLORED);
                explored += u16_at(record, 10);
                let mask = 12 + 4 * (OBS_DIM + ORACLE_DIM + BELIEF_DIM);
                assert_eq!(f32_at(record, mask), 1.0);
                let rows = mask + 4 * BELIEF_DIM;
                for k in 0..n {
                    let kind: f32 = (0..35).map(|j| f32_at(record, rows + 4 * (k * ACT_DIM + j))).sum();
                    assert_eq!(kind, 1.0);
                }
                at += rows + 4 * n * ACT_DIM;
                read += 1;
            }
            assert_eq!((at, read), (bytes.len(), samples));
            assert!(explored > 0);
        }
    }
}
