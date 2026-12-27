pub const WIDTH: usize = 10;
pub const BOARD_HEIGHT: usize = 40;
pub const VISIBLE_HEIGHT: usize = 20;
const COLUMN_MASK: u64 = u64::MAX >> (64 - BOARD_HEIGHT);

/// One `u64` per column. Bit `y` is row `y`, and row 0 is the floor row.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Board {
    columns: [u64; WIDTH],
}

impl Board {
    /// `None` when a column has a bit at or above `BOARD_HEIGHT`.
    pub fn from_columns(columns: [u64; WIDTH]) -> Option<Self> {
        columns.iter().all(|column| column & !COLUMN_MASK == 0).then_some(Self { columns })
    }

    pub fn columns(&self) -> &[u64; WIDTH] {
        &self.columns
    }

    /// Everything outside the well counts as filled.
    pub fn is_filled(&self, x: i8, y: i8) -> bool {
        let inside = (0..WIDTH as i8).contains(&x) && (0..BOARD_HEIGHT as i8).contains(&y);
        !inside || self.columns[x as usize] >> y & 1 == 1
    }

    pub fn fits(&self, cells: &[(i8, i8); 4]) -> bool {
        !cells.iter().any(|&(x, y)| self.is_filled(x, y))
    }

    pub fn is_empty(&self) -> bool {
        self.columns == [0; WIDTH]
    }

    /// The cells must fit.
    pub fn place(&mut self, cells: &[(i8, i8); 4]) {
        debug_assert!(self.fits(cells));
        for &(x, y) in cells {
            self.columns[x as usize] |= 1 << y;
        }
    }

    /// Removes every full row at once and returns the mask of rows removed.
    pub fn clear_full_rows(&mut self) -> u64 {
        let full = self.columns.iter().fold(COLUMN_MASK, |rows, c| rows & c);
        // Going from the top down keeps the lower row numbers in `full` valid.
        let mut rows = full;
        while rows != 0 {
            let y = rows.ilog2();
            let below = (1u64 << y) - 1;
            for column in &mut self.columns {
                *column = (*column & below) | (*column >> 1 & !below);
            }
            rows ^= 1 << y;
        }
        full
    }

    /// Pushes the stack up by `rows` rows that are filled except where `holes` has the
    /// column's bit set. Returns whether filled cells left the top of the well.
    pub fn raise(&mut self, rows: u8, holes: u16) -> bool {
        assert!((rows as usize) < BOARD_HEIGHT);
        let fill = (1u64 << rows) - 1;
        let mut overflow = false;
        for (x, column) in self.columns.iter_mut().enumerate() {
            overflow |= *column >> (BOARD_HEIGHT - rows as usize) != 0;
            let garbage = if holes >> x & 1 == 1 { 0 } else { fill };
            *column = (*column << rows | garbage) & COLUMN_MASK;
        }
        overflow
    }
}
