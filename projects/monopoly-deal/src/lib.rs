//! Monopoly Deal (Classic "With Mercy" + No Mercy G3071) high-speed engine & AI library.
//!
//! Everything reachable from `wasm_api` builds for `wasm32-unknown-unknown`, where clocks and threads
//! panic at run time. Modules that need them, or files or sockets, are native only.

pub mod apex;
pub mod bots;
pub mod card_list;
pub mod cards;
pub mod cfr_micro;
pub mod cfr_subgame;
pub mod coach;
pub mod describe;
pub mod engine;
pub mod fast_rollout;
pub mod features;
pub mod features_v2;
pub mod features_v3;
pub mod json;
pub mod linear_policy;
pub mod puzzles;
pub mod rng;
pub mod search_pro;
pub mod state;
pub mod suphx;
pub mod suphx_net;
pub mod wasm_api;

#[cfg(not(target_arch = "wasm32"))]
pub mod analytics;
#[cfg(not(target_arch = "wasm32"))]
pub mod analyzer;
#[cfg(not(target_arch = "wasm32"))]
pub mod apex_tune;
#[cfg(not(target_arch = "wasm32"))]
pub mod arena;
#[cfg(not(target_arch = "wasm32"))]
pub mod cli_play;
#[cfg(not(target_arch = "wasm32"))]
pub mod distill;
#[cfg(not(target_arch = "wasm32"))]
pub mod ffi;
#[cfg(not(target_arch = "wasm32"))]
pub mod rl_trainer;
#[cfg(not(target_arch = "wasm32"))]
pub mod study;
#[cfg(not(target_arch = "wasm32"))]
pub mod suphx_env;
#[cfg(not(target_arch = "wasm32"))]
pub mod trace;
#[cfg(not(target_arch = "wasm32"))]
pub mod web_server;
