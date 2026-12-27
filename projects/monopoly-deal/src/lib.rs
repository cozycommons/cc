//! Monopoly Deal (Classic "With Mercy" + No Mercy G3071) high-speed engine & AI library.
//!
//! Everything reachable from `wasm_api` builds for `wasm32-unknown-unknown`, where clocks and threads
//! panic at run time. `suphx_net::bench` needs them, so it is native only.

pub mod apex;
pub mod bots;
pub mod card_list;
pub mod cards;
pub mod coach;
pub mod describe;
pub mod engine;
pub mod features;
pub mod json;
pub mod linear_policy;
pub mod puzzles;
pub mod rng;
pub mod search_pro;
pub mod state;
pub mod suphx;
pub mod suphx_net;
pub mod wasm_api;
