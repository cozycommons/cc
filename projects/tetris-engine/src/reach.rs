use serde::{Deserialize, Serialize};

use crate::board::{Board, WIDTH};
use crate::piece::{ActivePiece, Piece, Room, Spin};
use crate::ruleset::Rules;
use crate::state::{Action, GameState, LockOutcome, Transition};

/// One choice: hold first or not, then lock this pose.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Move {
    #[serde(default)]
    pub hold: bool,
    #[serde(flatten)]
    pub piece: ActivePiece,
}

impl Move {
    /// Plays the move through the kernel after `ms` have passed. `None` if the pose does not
    /// fit, belongs to another piece, or needs a hold that is not allowed. It is not checked
    /// that inputs can reach the pose: `placements` lists those that can.
    pub fn play(&self, state: &GameState, ms: u32) -> Option<(GameState, LockOutcome)> {
        let mut next = state.clone();
        if self.hold && next.apply(Action::Hold) != Ok(Transition::Done) {
            return None;
        }
        let same_piece = next.active.is_some_and(|active| active.piece == self.piece.piece);
        if !same_piece || !next.board.fits(&self.piece.cells()) {
            return None;
        }
        let outcome = lock(&mut next, self.piece, ms)?;
        Some((next, outcome))
    }
}

pub(crate) fn lock(state: &mut GameState, piece: ActivePiece, ms: u32) -> Option<LockOutcome> {
    state.apply(Action::Elapse { ms }).ok()?;
    state.active = Some(piece);
    match state.apply(Action::HardDrop) {
        Ok(Transition::Locked(outcome)) => Some(outcome),
        _ => None,
    }
}

/// A move and the shortest inputs that make it, `Hold` first if used and `HardDrop` last.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Placement {
    pub choice: Move,
    pub path: Vec<Action>,
}

struct Step {
    pose: ActivePiece,
    parent: u32,
    input: Action,
}

/// A set of poses. The spin and fifth-kick flags are all the kernel remembers of the last input
/// and its kick, so together with the position they are the complete search state.
struct PoseSet([u128; Self::COLUMNS * 4 * 6]);

impl PoseSet {
    /// Pivots can sit up to two cells outside the well.
    const MARGIN: i8 = 2;
    const COLUMNS: usize = WIDTH + 2 * Self::MARGIN as usize;

    fn insert(&mut self, pose: &ActivePiece) -> bool {
        let flags = pose.spin as usize * 2 + usize::from(pose.fifth_kick);
        let column = (pose.x + Self::MARGIN) as usize;
        let slot = &mut self.0[(column * 4 + pose.rotation as usize) * 6 + flags];
        let bit = 1 << (pose.y + Self::MARGIN);
        let new = *slot & bit == 0;
        *slot |= bit;
        new
    }
}

/// Every pose a piece can reach, in order of input count.
pub struct Reach {
    steps: Vec<Step>,
    landings: Vec<(ActivePiece, u32)>,
}

impl Reach {
    pub fn explore(board: &Board, start: ActivePiece) -> Self {
        Self::explore_with(&Rules::tetris_friends(), board, start)
    }

    pub fn explore_with(rules: &Rules, board: &Board, start: ActivePiece) -> Self {
        Self::explore_turning(rules, board, start, true)
    }

    fn explore_turning(rules: &Rules, board: &Board, start: ActivePiece, half_turns: bool) -> Self {
        use Action::*;
        let room = &Room::new(board, start.piece);
        let mut seen = PoseSet([0; PoseSet::COLUMNS * 4 * 6]);
        let mut landed = PoseSet([0; PoseSet::COLUMNS * 4 * 6]);
        let mut steps = Vec::with_capacity(1024);
        let mut landings: Vec<(ActivePiece, u32)> = Vec::with_capacity(64);
        let mut shapes = Vec::with_capacity(64);
        seen.insert(&start);
        steps.push(Step { pose: start, parent: 0, input: HardDrop });
        let mut at = 0;
        while at < steps.len() {
            let pose = steps[at].pose;
            let floor = room.landed(&pose);
            if landed.insert(&floor) {
                // Two rotations can fill the same cells. The first one found is the shortest.
                let shape = (floor.shape(), floor.spin);
                if !shapes.contains(&shape) {
                    shapes.push(shape);
                    landings.push((floor, at as u32));
                }
            }
            let mut visit = |input, next: Option<ActivePiece>| {
                if let Some(pose) = next.filter(|next| seen.insert(next)) {
                    steps.push(Step { pose, parent: at as u32, input });
                }
            };
            visit(Left, pose.moved_in(room, -1, 0));
            visit(Right, pose.moved_in(room, 1, 0));
            // An O fills the same cells however it turns, so only a League turn that spins matters.
            if pose.piece != Piece::O || rules.is_league() {
                let useful = |to: &ActivePiece| to.piece != Piece::O || to.spin != Spin::None;
                let turned = |turns| pose.turned(rules, room, turns).filter(useful);
                visit(RotateCw, turned(1));
                visit(RotateCcw, turned(3));
                visit(Rotate180, turned(2).filter(|_| half_turns));
            }
            if floor.y < pose.y {
                visit(SoftDrop, pose.moved_in(room, 0, -1));
            }
            at += 1;
        }
        Self { steps, landings }
    }

    /// The same landings as `explore`, found faster because the paths may differ. Above the stack
    /// every pose can reach every other, so the piece may as well start just over it. Kicks fall
    /// at most two rows and cells reach two rows below the pivot, hence the margin.
    pub fn landings_from(board: &Board, start: ActivePiece) -> Vec<ActivePiece> {
        Self::landings_with(&Rules::tetris_friends(), board, start)
    }

    pub fn landings_with(rules: &Rules, board: &Board, mut start: ActivePiece) -> Vec<ActivePiece> {
        let filled = board.columns().iter().fold(0, |rows, column| rows | column);
        let clear = (u64::BITS - filled.leading_zeros()) as i8 + 5;
        if start.y > clear {
            start = ActivePiece { y: clear, spin: Spin::None, fifth_kick: false, ..start };
        }
        Self::explore_with(rules, board, start).landings().collect()
    }

    /// Resting poses, one for each distinct set of cells and spin.
    pub fn landings(&self) -> impl ExactSizeIterator<Item = ActivePiece> + '_ {
        self.landings.iter().map(|landing| landing.0)
    }

    /// The shortest inputs from the start to landing `index`, ending in `HardDrop`.
    pub fn path(&self, index: usize) -> Vec<Action> {
        let mut path = vec![Action::HardDrop];
        let mut at = self.landings[index].1 as usize;
        while at != 0 {
            path.push(self.steps[at].input);
            at = self.steps[at].parent as usize;
        }
        path.reverse();
        path
    }
}

/// The states to place from: this one, and the one after a hold when that offers anything new.
pub(crate) fn branches(state: &GameState) -> impl Iterator<Item = (bool, GameState, ActivePiece)> {
    let mut held = state.clone();
    let can_hold = held.apply(Action::Hold) == Ok(Transition::Done);
    // Swapping with a held twin in the same place only costs an input. An empty slot is different:
    // filling it changes the hold and the queue even when the next piece is a twin.
    let useful = can_hold && (state.hold.is_none() || held.active != state.active);
    let states = [Some((false, state.clone())), useful.then_some((true, held))];
    states.into_iter().flatten().filter_map(|(hold, state)| {
        let active = state.active.filter(|_| state.top_out.is_none())?;
        Some((hold, state, active))
    })
}

/// Whether these cells can only be filled with a 180-degree turn on the way.
pub(crate) fn needs_half_turn(state: &GameState, placement: &Placement) -> bool {
    let Move { hold, piece } = placement.choice;
    placement.path.contains(&Action::Rotate180)
        && !branches(state).filter(|branch| branch.0 == hold).any(|(_, state, start)| {
            let reach = Reach::explore_turning(&state.rules, &state.board, start, false);
            let mut landings = reach.landings();
            landings.any(|other| other.shape() == piece.shape())
        })
}

/// Every legal placement with its shortest inputs. Spins stay apart even when their cells match.
/// Holding for a twin piece leads to the same states, so only the shorter inputs are kept.
pub fn placements(state: &GameState) -> Vec<Placement> {
    let mut found: Vec<Placement> = Vec::new();
    let twin = state.active.is_some_and(|active| state.hold == Some(active.piece));
    for (hold, branch, active) in branches(state) {
        let reach = Reach::explore_with(&branch.rules, &branch.board, active);
        for (index, piece) in reach.landings().enumerate() {
            let mut path = reach.path(index);
            if hold {
                path.insert(0, Action::Hold);
            }
            let placement = Placement { choice: Move { hold, piece }, path };
            let same = |other: &&mut Placement| {
                let other = other.choice.piece;
                (other.spin, other.shape()) == (piece.spin, piece.shape())
            };
            match found.iter_mut().find(same).filter(|_| twin && hold) {
                Some(other) if other.path.len() <= placement.path.len() => {}
                Some(other) => *other = placement,
                None => found.push(placement),
            }
        }
    }
    found
}
