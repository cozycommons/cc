//! C-ABI bridge (`cdylib`) so Python / PyTorch CUDA RL trainers
//! can step thousands of Monopoly Deal games/sec with zero drift!

use crate::apex::ApexBot;
use crate::cards::Ruleset;
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::features_v2::CODE_DIM;
use crate::features_v3::OBS_DIM_V3;
use crate::state::{Action, GameState, MAX_PLAYERS};
use crate::suphx::{Observation, ObservationV3, Outcome, SuphxVecEnv, BELIEF_DIM, ORACLE_DIM};
use std::ffi::{c_char, CStr};
use std::path::Path;
use std::slice::{from_raw_parts, from_raw_parts_mut};

pub struct EnvHandle {
    state: GameState,
    legal_cache: Vec<Action>,
}

#[no_mangle]
pub extern "C" fn md_obs_dim() -> usize {
    OBS_DIM
}

#[no_mangle]
pub extern "C" fn md_act_dim() -> usize {
    ACT_DIM
}

#[no_mangle]
pub extern "C" fn md_env_new(ruleset: u8, num_players: u8, seed: u64) -> *mut EnvHandle {
    let rs = if ruleset == 0 {
        Ruleset::Classic
    } else {
        Ruleset::NoMercy
    };
    let state = GameState::new(rs, num_players as usize, seed);
    let legal_cache = state.legal_actions();
    Box::into_raw(Box::new(EnvHandle { state, legal_cache }))
}

#[no_mangle]
pub unsafe extern "C" fn md_env_free(ptr: *mut EnvHandle) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

#[no_mangle]
pub unsafe extern "C" fn md_env_reset(
    ptr: *mut EnvHandle,
    ruleset: u8,
    num_players: u8,
    seed: u64,
) {
    let env = &mut *ptr;
    let rs = if ruleset == 0 {
        Ruleset::Classic
    } else {
        Ruleset::NoMercy
    };
    env.state = GameState::new(rs, num_players as usize, seed);
    env.legal_cache = env.state.legal_actions();
}

#[no_mangle]
pub unsafe extern "C" fn md_env_is_done(ptr: *const EnvHandle) -> u8 {
    let env = &*ptr;
    if env.state.is_terminal() { 1 } else { 0 }
}

/// Returns winning player index (0..num_players-1), or -1 if draw / ongoing.
#[no_mangle]
pub unsafe extern "C" fn md_env_winner(ptr: *const EnvHandle) -> i32 {
    let env = &*ptr;
    match env.state.winner {
        Some(w) => w as i32,
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn md_env_decision_player(ptr: *const EnvHandle) -> u8 {
    let env = &*ptr;
    env.state.decision_player() as u8
}

#[no_mangle]
pub unsafe extern "C" fn md_env_num_legal(ptr: *const EnvHandle) -> usize {
    let env = &*ptr;
    env.legal_cache.len()
}

/// Writes observation (OBS_DIM floats) into `obs_out` and up to `max_actions` action feature vectors
/// (each ACT_DIM floats) into `act_out`. Returns number of legal actions written.
#[no_mangle]
pub unsafe extern "C" fn md_env_observe(
    ptr: *const EnvHandle,
    obs_out: *mut f32,
    act_out: *mut f32,
    max_actions: usize,
) -> usize {
    let env = &*ptr;
    let p = env.state.decision_player();
    let obs_slice = std::slice::from_raw_parts_mut(obs_out, OBS_DIM);
    let obs_arr: &mut [f32; OBS_DIM] = obs_slice.try_into().unwrap();
    encode_obs(&env.state, p, obs_arr);

    let n = env.legal_cache.len().min(max_actions);
    let act_slice = std::slice::from_raw_parts_mut(act_out, n * ACT_DIM);
    for i in 0..n {
        let slot: &mut [f32; ACT_DIM] = (&mut act_slice[i * ACT_DIM..(i + 1) * ACT_DIM])
            .try_into()
            .unwrap();
        encode_action(&env.state, p, env.legal_cache[i], slot);
    }
    n
}

/// Applies legal action at index `action_idx`. Returns 1 if terminal, 0 otherwise.
#[no_mangle]
pub unsafe extern "C" fn md_env_step(ptr: *mut EnvHandle, action_idx: usize) -> u8 {
    let env = &mut *ptr;
    if env.state.is_terminal() || action_idx >= env.legal_cache.len() {
        return if env.state.is_terminal() { 1 } else { 0 };
    }
    let act = env.legal_cache[action_idx];
    env.state.step(act);
    env.legal_cache = env.state.legal_actions();
    if env.state.is_terminal() { 1 } else { 0 }
}

/// Evaluates current state from `player`'s perspective (heuristic potential in [-1, 1]) for shaping.
#[no_mangle]
pub unsafe extern "C" fn md_env_heuristic_value(ptr: *const EnvHandle, player: u8) -> f32 {
    let env = &*ptr;
    crate::bots::eval_state(&env.state, player as usize) as f32
}

#[no_mangle]
pub unsafe extern "C" fn md_env_turn(ptr: *const EnvHandle) -> u32 {
    (*ptr).state.turn_number
}

#[no_mangle]
pub extern "C" fn md_oracle_dim() -> usize {
    ORACLE_DIM
}

#[no_mangle]
pub extern "C" fn md_belief_dim() -> usize {
    BELIEF_DIM
}

#[no_mangle]
pub extern "C" fn md_obs_v3_dim() -> usize {
    OBS_DIM_V3
}

#[no_mangle]
pub extern "C" fn md_code_dim() -> usize {
    CODE_DIM
}

/// Deals `n_envs` games. `ruleset` is 0 for Classic and 1 for No Mercy. `opponent_mode` 0 returns
/// every seat's decisions, 1 has `ApexBot` play all seats but the focal one, planning with
/// `budget` plays and the profile at `profile_path` (null or empty for the built-in one).
/// Returns null, with the reason on stderr, if a setting is invalid or the profile does not load.
#[no_mangle]
pub unsafe extern "C" fn md_vec_new(
    n_envs: usize,
    ruleset: u8,
    num_players: u8,
    threads: usize,
    seed: u64,
    opponent_mode: u8,
    budget: usize,
    profile_path: *const c_char,
) -> *mut SuphxVecEnv {
    let path = if profile_path.is_null() { c"" } else { CStr::from_ptr(profile_path) };
    let make = || -> Result<SuphxVecEnv, String> {
        let ruleset = match ruleset {
            0 => Ruleset::Classic,
            1 => Ruleset::NoMercy,
            other => return Err(format!("unknown ruleset {other}")),
        };
        let players = num_players as usize;
        if !(2..=MAX_PLAYERS).contains(&players) {
            return Err(format!("{players} players"));
        }
        let bot = match opponent_mode {
            0 => None,
            1 => {
                let bot = ApexBot::new("apex", 0).with_plan_budget(budget);
                let path = path.to_str().map_err(|e| e.to_string())?;
                Some(if path.is_empty() {
                    bot
                } else {
                    bot.with_profile_file(Path::new(path)).map_err(|e| format!("{path}: {e}"))?
                })
            }
            other => return Err(format!("unknown opponent mode {other}")),
        };
        Ok(SuphxVecEnv::new(n_envs, ruleset, players, threads, seed, bot))
    };
    match make() {
        Ok(env) => Box::into_raw(Box::new(env)),
        Err(message) => {
            eprintln!("md_vec_new: {message}");
            std::ptr::null_mut()
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn md_vec_free(ptr: *mut SuphxVecEnv) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

/// See `SuphxVecEnv::observe`. Every buffer is C-contiguous and has `n_envs` rows of `OBS_DIM`,
/// `ORACLE_DIM`, `BELIEF_DIM`, `BELIEF_DIM`, `max_actions * ACT_DIM`, 1, 1 and 4 elements.
#[no_mangle]
pub unsafe extern "C" fn md_vec_observe(
    ptr: *mut SuphxVecEnv,
    max_actions: usize,
    obs_out: *mut f32,
    oracle_out: *mut f32,
    belief_out: *mut f32,
    belief_mask_out: *mut f32,
    act_out: *mut f32,
    act_counts_out: *mut u32,
    players_out: *mut u8,
    meta_out: *mut u16,
) {
    let env = &mut *ptr;
    let n = env.len();
    let out = Observation {
        obs: from_raw_parts_mut(obs_out, n * OBS_DIM),
        oracle: from_raw_parts_mut(oracle_out, n * ORACLE_DIM),
        belief: from_raw_parts_mut(belief_out, n * BELIEF_DIM),
        belief_mask: from_raw_parts_mut(belief_mask_out, n * BELIEF_DIM),
        actions: from_raw_parts_mut(act_out, n * max_actions * ACT_DIM),
        action_counts: from_raw_parts_mut(act_counts_out, n),
        players: from_raw_parts_mut(players_out, n),
        meta: from_raw_parts_mut(meta_out, n * 4),
    };
    env.observe(max_actions, out);
}

/// See `SuphxVecEnv::observe_v3`. Every buffer is C-contiguous and has `n_envs` rows of
/// `OBS_DIM_V3`, `ORACLE_DIM`, `BELIEF_DIM`, `BELIEF_DIM`, `max_actions * ACT_DIM`,
/// `max_actions * CODE_DIM`, 1, 1 and 4 elements.
#[no_mangle]
pub unsafe extern "C" fn md_vec_observe_v3(
    ptr: *mut SuphxVecEnv,
    max_actions: usize,
    obs_out: *mut f32,
    oracle_out: *mut f32,
    belief_out: *mut f32,
    belief_mask_out: *mut f32,
    act_out: *mut f32,
    codes_out: *mut u8,
    act_counts_out: *mut u32,
    players_out: *mut u8,
    meta_out: *mut u16,
) {
    let env = &mut *ptr;
    let n = env.len();
    let out = ObservationV3 {
        obs: from_raw_parts_mut(obs_out, n * OBS_DIM_V3),
        oracle: from_raw_parts_mut(oracle_out, n * ORACLE_DIM),
        belief: from_raw_parts_mut(belief_out, n * BELIEF_DIM),
        belief_mask: from_raw_parts_mut(belief_mask_out, n * BELIEF_DIM),
        actions: from_raw_parts_mut(act_out, n * max_actions * ACT_DIM),
        codes: from_raw_parts_mut(codes_out, n * max_actions * CODE_DIM),
        action_counts: from_raw_parts_mut(act_counts_out, n),
        players: from_raw_parts_mut(players_out, n),
        meta: from_raw_parts_mut(meta_out, n * 4),
    };
    env.observe_v3(max_actions, out);
}

/// See `SuphxVecEnv::step`. Every buffer has `n_envs` elements. An out-of-range action aborts the
/// process with a message on stderr.
#[no_mangle]
pub unsafe extern "C" fn md_vec_step(
    ptr: *mut SuphxVecEnv,
    actions_in: *const u32,
    rewards_out: *mut f32,
    dones_out: *mut u8,
    winners_out: *mut i8,
    prev_seats_out: *mut u8,
    auto_reset: u8,
) {
    let env = &mut *ptr;
    let n = env.len();
    let out = Outcome {
        rewards: from_raw_parts_mut(rewards_out, n),
        dones: from_raw_parts_mut(dones_out, n),
        winners: from_raw_parts_mut(winners_out, n),
        prev_seats: from_raw_parts_mut(prev_seats_out, n),
    };
    env.step(from_raw_parts(actions_in, n), auto_reset != 0, out);
}

/// Restarts environment `i` on the deal of `seeds_in[i]` with focal seat `focal_seats_in[i]`.
#[no_mangle]
pub unsafe extern "C" fn md_vec_reset_deals(
    ptr: *mut SuphxVecEnv,
    seeds_in: *const u64,
    focal_seats_in: *const u8,
) {
    let env = &mut *ptr;
    let n = env.len();
    env.reset_deals(from_raw_parts(seeds_in, n), from_raw_parts(focal_seats_in, n));
}
