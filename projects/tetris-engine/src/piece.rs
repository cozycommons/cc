use serde::{Deserialize, Serialize};

use crate::board::Board;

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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ActivePiece {
    pub piece: Piece,
    pub rotation: Rotation,
    /// Pivot column and row.
    pub x: i8,
    pub y: i8,
    /// The T-spin this piece scores if it locks without moving again.
    #[serde(default)]
    pub spin: Spin,
    /// The T got here through kick index 4. Turning in place afterwards keeps this set.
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
        let next =
            Self { x: self.x + dx, y: self.y + dy, spin: Spin::None, fifth_kick: false, ..*self };
        board.fits(&next.cells()).then_some(next)
    }

    #[must_use]
    pub fn rotated(&self, board: &Board, clockwise: bool) -> Option<Self> {
        let rotation = self.rotation.turned(clockwise);
        let from = self.piece.offsets(self.rotation);
        let to = self.piece.offsets(rotation);
        for (kick, (a, b)) in from.iter().zip(to).enumerate() {
            let (dx, dy) = (a.0 - b.0, a.1 - b.1);
            let mut next = Self { rotation, x: self.x + dx, y: self.y + dy, ..*self };
            if !board.fits(&next.cells()) {
                continue;
            }
            if self.piece == Piece::T {
                next.fifth_kick = kick == 4 || (self.fifth_kick && (dx, dy) == (0, 0));
                next.spin = next.classify_t_spin(board);
            }
            return Some(next);
        }
        None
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
