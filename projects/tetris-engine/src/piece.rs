use serde::{Deserialize, Serialize};

use crate::board::{Board, WIDTH};
use crate::ruleset::Rules;

/// Declared in the order the Friends bag numbers its pieces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Piece {
    Z,
    L,
    O,
    S,
    I,
    J,
    T,
}

impl Piece {
    pub const ALL: [Self; 7] = {
        use Piece::*;
        [Z, L, O, S, I, J, T]
    };

    /// Cells around the pivot when facing north, with y pointing up.
    const fn north(self) -> [(i8, i8); 4] {
        match self {
            Self::Z => [(-1, 1), (0, 1), (0, 0), (1, 0)],
            Self::L => [(-1, 0), (0, 0), (1, 0), (1, 1)],
            Self::O => [(0, 0), (1, 0), (0, 1), (1, 1)],
            Self::S => [(-1, 0), (0, 0), (0, 1), (1, 1)],
            Self::I => [(-1, 0), (0, 0), (1, 0), (2, 0)],
            Self::J => [(-1, 1), (-1, 0), (0, 0), (1, 0)],
            Self::T => [(-1, 0), (0, 0), (1, 0), (0, 1)],
        }
    }

    /// SRS+ kicks with y pointing up, tried in order. The pivot of an I moves by `i_pivot` as well.
    fn srs_plus(self, from: Rotation, to: Rotation) -> &'static [(i8, i8)] {
        use Rotation::*;
        match (self, from, to) {
            (Self::O, ..) => &[(0, 0)],
            (Self::I, North, East) => &[(0, 0), (1, 0), (-2, 0), (-2, -1), (1, 2)],
            (Self::I, North, West) => &[(0, 0), (-1, 0), (2, 0), (2, -1), (-1, 2)],
            (Self::I, East, North) => &[(0, 0), (-1, 0), (2, 0), (-1, -2), (2, 1)],
            (Self::I, West, North) => &[(0, 0), (1, 0), (-2, 0), (1, -2), (-2, 1)],
            (Self::I, East, South) => &[(0, 0), (-1, 0), (2, 0), (-1, 2), (2, -1)],
            (Self::I, West, South) => &[(0, 0), (1, 0), (-2, 0), (1, 2), (-2, -1)],
            (Self::I, South, East) => &[(0, 0), (-2, 0), (1, 0), (-2, 1), (1, -2)],
            (Self::I, South, West) => &[(0, 0), (2, 0), (-1, 0), (2, 1), (-1, -2)],
            (Self::I, North, _) => &[(0, 0), (0, 1)],
            (Self::I, East, _) => &[(0, 0), (1, 0)],
            (Self::I, South, _) => &[(0, 0), (0, -1)],
            (Self::I, West, _) => &[(0, 0), (-1, 0)],
            (_, North, South) => &[(0, 0), (0, 1), (1, 1), (-1, 1), (1, 0), (-1, 0)],
            (_, South, North) => &[(0, 0), (0, -1), (-1, -1), (1, -1), (-1, 0), (1, 0)],
            (_, East, West) => &[(0, 0), (1, 0), (1, 2), (1, 1), (0, 2), (0, 1)],
            (_, West, East) => &[(0, 0), (-1, 0), (-1, 2), (-1, 1), (0, 2), (0, 1)],
            (_, _, East) => &[(0, 0), (-1, 0), (-1, 1), (0, -2), (-1, -2)],
            (_, _, West) => &[(0, 0), (1, 0), (1, 1), (0, -2), (1, -2)],
            (_, East, _) => &[(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],
            (_, _, _) => &[(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],
        }
    }

    /// SRS pivot offsets by facing. Kick `i` moves the pivot by `from[i] - to[i]`.
    fn offsets(self, facing: Rotation) -> &'static [(i8, i8)] {
        match (self, facing) {
            (Self::O, _) => &[(0, 0)],
            (Self::I, Rotation::North) => &[(0, 0), (-1, 0), (2, 0), (-1, 0), (2, 0)],
            (Self::I, Rotation::East) => &[(-1, 0), (0, 0), (0, 0), (0, 1), (0, -2)],
            (Self::I, Rotation::South) => &[(-1, 1), (1, 1), (-2, 1), (1, 0), (-2, 0)],
            (Self::I, Rotation::West) => &[(0, 1), (0, 1), (0, 1), (0, -1), (0, 2)],
            (_, Rotation::East) => &[(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],
            (_, Rotation::West) => &[(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],
            (_, Rotation::North | Rotation::South) => &[(0, 0); 5],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Rotation {
    North,
    East,
    South,
    West,
}

impl Rotation {
    const ALL: [Self; 4] = [Self::North, Self::East, Self::South, Self::West];

    pub fn turned(self, clockwise: bool) -> Self {
        Self::ALL[(self as usize + if clockwise { 1 } else { 3 }) % 4]
    }

    /// Where the pivot of an I sits inside its box, relative to facing north.
    const fn i_pivot(self) -> (i8, i8) {
        [(0, 0), (1, 0), (1, -1), (0, -1)][self as usize]
    }

    const fn apply(self, (x, y): (i8, i8)) -> (i8, i8) {
        match self {
            Self::North => (x, y),
            Self::East => (y, -x),
            Self::South => (-x, -y),
            Self::West => (-y, x),
        }
    }
}

/// Every piece in every rotation, relative to its pivot. The O never turns.
const SHAPES: [[[(i8, i8); 4]; 4]; 7] = {
    let mut shapes = [[[(0, 0); 4]; 4]; 7];
    let mut i = 0;
    while i < 7 * 4 * 4 {
        let (piece, turn, cell) = (Piece::ALL[i / 16], i / 4 % 4, i % 4);
        let turned = if matches!(piece, Piece::O) { Rotation::North } else { Rotation::ALL[turn] };
        shapes[i / 16][turn][cell] = turned.apply(piece.north()[cell]);
        i += 1;
    }
    shapes
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Spin {
    #[default]
    None,
    Mini,
    Full,
}

/// A board that can say whether a pose fits.
pub(crate) trait Well {
    fn board(&self) -> &Board;
    fn has_room(&self, pose: &ActivePiece) -> bool;
}

impl Well for Board {
    fn board(&self) -> &Board {
        self
    }

    fn has_room(&self, pose: &ActivePiece) -> bool {
        self.fits(&pose.cells())
    }
}

/// Everywhere one kind of piece fits, worked out once so that each question is one bit test.
pub(crate) struct Room<'a> {
    board: &'a Board,
    /// Bit `y` is set if the piece fits with its pivot in row `y`. The pivot is always one of the
    /// piece's own cells, so it never leaves the well.
    rows: [[u64; WIDTH]; 4],
}

impl<'a> Room<'a> {
    pub fn new(board: &'a Board, piece: Piece) -> Self {
        let rows = SHAPES[piece as usize].map(|shape| {
            std::array::from_fn(|x| {
                shape.iter().fold(u64::MAX, |rows, &(dx, dy)| {
                    let column = board.columns().get(x.wrapping_add_signed(dx.into()));
                    let open = column.map_or(0, |column| !column);
                    rows & if dy < 0 { open << -dy } else { open >> dy }
                })
            })
        });
        Self { board, rows }
    }

    /// Where a hard drop leaves a pose that fits, like `ActivePiece::landed`.
    pub fn landed(&self, pose: &ActivePiece) -> ActivePiece {
        let rows = self.rows[pose.rotation as usize][pose.x as usize];
        let blocked = !rows & ((1 << pose.y) - 1);
        pose.fallen(pose.y - (u64::BITS - blocked.leading_zeros()) as i8)
    }
}

impl Well for Room<'_> {
    fn board(&self) -> &Board {
        self.board
    }

    fn has_room(&self, pose: &ActivePiece) -> bool {
        let rows = self.rows[pose.rotation as usize].get(pose.x as usize);
        (0..u64::BITS as i8).contains(&pose.y) && rows.is_some_and(|rows| rows >> pose.y & 1 == 1)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ActivePiece {
    pub piece: Piece,
    pub rotation: Rotation,
    /// Pivot column and row.
    pub x: i8,
    pub y: i8,
    /// The spin this piece scores if it locks without moving again. In Friends only a T has one.
    #[serde(default)]
    pub spin: Spin,
    /// The T got here through kick index 4. Turning in place afterwards keeps this set.
    /// League judges every turn by itself and leaves this unset.
    #[serde(default)]
    pub fifth_kick: bool,
}

impl ActivePiece {
    pub fn new(piece: Piece, x: i8, y: i8) -> Self {
        Self { piece, rotation: Rotation::North, x, y, spin: Spin::None, fifth_kick: false }
    }

    pub fn cells(&self) -> [(i8, i8); 4] {
        SHAPES[self.piece as usize][self.rotation as usize]
            .map(|(dx, dy)| (self.x + dx, self.y + dy))
    }

    /// The cells in a fixed order, equal for any two poses that fill the same ones.
    pub fn shape(&self) -> [(i8, i8); 4] {
        let mut cells = self.cells();
        cells.sort_unstable();
        cells
    }

    #[must_use]
    pub fn moved(&self, board: &Board, dx: i8, dy: i8) -> Option<Self> {
        self.moved_in(board, dx, dy)
    }

    pub(crate) fn moved_in(&self, well: &impl Well, dx: i8, dy: i8) -> Option<Self> {
        let next =
            Self { x: self.x + dx, y: self.y + dy, spin: Spin::None, fifth_kick: false, ..*self };
        well.has_room(&next).then_some(next)
    }

    /// Where a hard drop leaves the piece. Falling loses the spin.
    #[must_use]
    pub fn landed(&self, board: &Board) -> Self {
        self.fallen(board.drop_distance(&self.cells()))
    }

    pub(crate) fn fallen(&self, rows: i8) -> Self {
        match rows {
            0 => *self,
            fall => Self { y: self.y - fall, spin: Spin::None, fifth_kick: false, ..*self },
        }
    }

    #[must_use]
    pub fn rotated(&self, board: &Board, clockwise: bool) -> Option<Self> {
        self.rotated_in(board, clockwise)
    }

    fn rotated_in(&self, well: &impl Well, clockwise: bool) -> Option<Self> {
        let rotation = self.rotation.turned(clockwise);
        let from = self.piece.offsets(self.rotation);
        let to = self.piece.offsets(rotation);
        for (kick, (a, b)) in from.iter().zip(to).enumerate() {
            let (dx, dy) = (a.0 - b.0, a.1 - b.1);
            let mut next = Self { rotation, x: self.x + dx, y: self.y + dy, ..*self };
            if !well.has_room(&next) {
                continue;
            }
            if self.piece == Piece::T {
                next.fifth_kick = kick == 4 || (self.fifth_kick && (dx, dy) == (0, 0));
                next.spin = next.classify_t_spin(well.board());
            }
            return Some(next);
        }
        None
    }

    /// Turns clockwise by one to three quarters under either ruleset. Friends has no half turn.
    pub(crate) fn turned(
        &self,
        rules: &Rules,
        well: &impl Well,
        quarter_turns: u8,
    ) -> Option<Self> {
        match quarter_turns {
            _ if rules.is_league() => self.rotated_srs_plus_in(well, quarter_turns),
            2 => None,
            _ => self.rotated_in(well, quarter_turns == 1),
        }
    }

    /// Turns clockwise by one to three quarters with the League's SRS+ kicks.
    #[must_use]
    pub fn rotated_srs_plus(&self, board: &Board, quarter_turns: u8) -> Option<Self> {
        self.rotated_srs_plus_in(board, quarter_turns)
    }

    fn rotated_srs_plus_in(&self, well: &impl Well, quarter_turns: u8) -> Option<Self> {
        let rotation = Rotation::ALL[(self.rotation as usize + usize::from(quarter_turns)) % 4];
        let pivot = |at: Rotation| if self.piece == Piece::I { at.i_pivot() } else { (0, 0) };
        let (from, to) = (pivot(self.rotation), pivot(rotation));
        let at = (self.x + to.0 - from.0, self.y + to.1 - from.1);
        for (kick, (dx, dy)) in self.piece.srs_plus(self.rotation, rotation).iter().enumerate() {
            let fifth_kick = quarter_turns != 2 && kick == 4 && *dy == -2;
            let mut next = Self { rotation, x: at.0 + dx, y: at.1 + dy, fifth_kick, ..*self };
            if well.has_room(&next) {
                next.spin = next.classify_all_mini_plus(well);
                next.fifth_kick = false;
                return Some(next);
            }
        }
        None
    }

    /// All-Mini+: any piece that cannot move in any direction scores at least a mini.
    fn classify_all_mini_plus(&self, well: &impl Well) -> Spin {
        let stuck = |(dx, dy)| !well.has_room(&Self { x: self.x + dx, y: self.y + dy, ..*self });
        let t_spin = match self.piece {
            Piece::T => self.classify_t_spin(well.board()),
            _ => Spin::None,
        };
        match t_spin {
            Spin::None if [(0, 1), (0, -1), (-1, 0), (1, 0)].into_iter().all(stuck) => Spin::Mini,
            _ => t_spin,
        }
    }

    fn classify_t_spin(&self, board: &Board) -> Spin {
        let filled = |corner| {
            let (dx, dy) = self.rotation.apply(corner);
            board.is_filled(self.x + dx, self.y + dy)
        };
        let front = [(-1, 1), (1, 1)].map(filled);
        let back = [(-1, -1), (1, -1)].map(filled);
        let corners = front.iter().chain(&back).filter(|&&corner| corner).count();
        match corners {
            0..=2 => Spin::None,
            _ if self.fifth_kick || front == [true, true] => Spin::Full,
            _ => Spin::Mini,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_room_agrees_with_its_board_about_every_pose() {
        let mut fitting = 0;
        for seed in 1..=40u64 {
            // Scattered cells, filled to the very top for some seeds.
            let noise = |x: u64| seed.wrapping_mul(0x9e37_79b9_7f4a_7c15).rotate_left(7 * x as u32);
            let height = [8, 20, 40, 63][seed as usize % 4];
            let column = |x| noise(x as u64) & noise(x as u64 + 20) & ((1 << height) - 1);
            let board = Board::from_columns(std::array::from_fn(column));
            for (piece, rotation) in Piece::ALL.iter().flat_map(|&p| Rotation::ALL.map(|r| (p, r)))
            {
                let room = Room::new(&board, piece);
                for (x, y) in (-3..13).flat_map(|x| (-3..67).map(move |y| (x, y))) {
                    let spin = Spin::Mini;
                    let pose = ActivePiece { rotation, spin, ..ActivePiece::new(piece, x, y) };
                    assert_eq!(room.has_room(&pose), board.has_room(&pose), "{seed} {pose:?}");
                    if board.has_room(&pose) {
                        assert_eq!(room.landed(&pose), pose.landed(&board), "{seed} {pose:?}");
                        fitting += 1;
                    }
                }
            }
        }
        assert!(fitting > 100_000, "{fitting}");
    }
}
