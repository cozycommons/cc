#![forbid(unsafe_code)]

pub mod board;
pub mod garbage;
pub mod piece;
pub mod queue;
pub mod ruleset;
pub mod state;

pub use board::{Board, BOARD_HEIGHT, VISIBLE_HEIGHT, WIDTH};
pub use garbage::{GarbageQueue, PendingBatch};
pub use piece::{ActivePiece, Piece, Rotation, Spin};
pub use queue::{BagBelief, Dealer, TapRng};
pub use ruleset::{friends_attack, RuleError, Rules, Ruleset};
pub use state::{Action, GameState, LockOutcome, TopOut, Transition, TranspositionKey};
