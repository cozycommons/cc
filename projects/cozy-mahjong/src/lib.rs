//! Hong Kong Mahjong: rules, bots, coach and the browser bridge. RULES_SPEC.md is the rules contract.

#[cfg(not(target_arch = "wasm32"))]
pub mod arena;
#[cfg(not(target_arch = "wasm32"))]
pub mod belief;
pub mod bots;
pub mod coach;
#[cfg(not(target_arch = "wasm32"))]
pub mod export;
pub mod features;
pub mod game;
pub mod json;
pub mod net;
pub mod plan;
pub mod puzzles;
pub mod rng;
pub mod rollout;
pub mod score;
pub mod shape;
pub mod state;
#[cfg(not(target_arch = "wasm32"))]
pub mod stats;
pub mod tiles;
pub mod wasm_api;
