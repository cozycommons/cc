#![forbid(unsafe_code)]

pub mod board;
pub mod eval;
pub mod garbage;
pub mod piece;
pub mod queue;
pub mod reach;
pub mod ruleset;
pub mod search;
pub mod state;

pub use board::{Board, BOARD_HEIGHT, VISIBLE_HEIGHT, WIDTH};
pub use eval::{evaluate, Earned, EvalBreakdown, Features, WEIGHTS};
pub use garbage::{GarbageQueue, PendingBatch};
pub use piece::{ActivePiece, Piece, Rotation, Spin};
pub use queue::{BagBelief, Dealer, TapRng};
pub use reach::{placements, Move, Placement, Reach};
pub use ruleset::{friends_attack, RuleError, Rules, Ruleset};
pub use search::{analyze_choice, search, Choice, Report, RootMove, SearchConfig, Stop};
pub use state::{Action, GameState, LockOutcome, TopOut, Transition, TranspositionKey};
