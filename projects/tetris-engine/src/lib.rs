#![deny(unsafe_code)]

pub mod board;
pub mod eval;
pub mod explain;
pub mod garbage;
pub mod piece;
pub mod queue;
pub mod reach;
pub mod ruleset;
pub mod search;
pub mod state;
pub mod tune;
pub mod wasm;

pub use board::{Board, BOARD_HEIGHT, VISIBLE_HEIGHT, WIDTH};
pub use eval::{evaluate, evaluate_with, Earned, EvalBreakdown, Features, Weights, WEIGHTS};
pub use explain::{
    explain_move, CoachingReport, Continuation, ContinuationKind, ExplainError, FactKind, Grade,
    ProvenFact, RankTier, Side, Step, Topic,
};
pub use garbage::{GarbageQueue, PendingBatch};
pub use piece::{ActivePiece, Piece, Rotation, Spin};
pub use queue::{BagBelief, Dealer, TapRng};
pub use reach::{placements, Move, Placement, Reach};
pub use ruleset::{friends_attack, RuleError, Rules, Ruleset};
pub use ruleset::{league_attack, league_surge, split_surge};
pub use search::search_with;
pub use search::{analyze_choice, search, Choice, Report, RootMove, SearchConfig, Stop};
pub use state::{Action, GameState, LockOutcome, TopOut, Transition, TranspositionKey};
