//! C-ABI bridge (`cdylib`) so Python / PyTorch CUDA RL trainers on formd-t1 (RTX 4090)
//! and GHOST-S1 (RTX 2070 Super) can step thousands of Monopoly Deal games/sec with zero drift!

use crate::cards::Ruleset;
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::state::{Action, GameState};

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
