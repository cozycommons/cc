use crate::piece::Piece;
use crate::ruleset::RuleError;

const TAPS: usize = 17;

/// The game's 16-bit two-tap additive generator. It deals the bags and picks garbage holes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TapRng {
    ring: [u16; TAPS],
    head: u8,
}

impl TapRng {
    /// Only the low 16 bits of the seed count.
    pub fn new(seed: u32) -> Self {
        let mut value = seed as u16;
        let ring = std::array::from_fn(|_| {
            let slot = value;
            value = value.rotate_left(5).wrapping_add(97);
            slot
        });
        let mut rng = Self { ring, head: 0 };
        for _ in 0..100 {
            rng.draw();
        }
        rng
    }

    /// A value in `0..2048`.
    pub fn draw(&mut self) -> u16 {
        let head = self.head as usize;
        let other = self.ring[(head + 10) % TAPS];
        let mixed = self.ring[head].rotate_left(3).wrapping_add(other.rotate_left(5));
        self.ring[head] = mixed;
        self.head = ((head + TAPS - 1) % TAPS) as u8;
        mixed & 2047
    }
}

/// An endless seeded 7-bag. It stays outside `GameState`, which knows only what was revealed.
#[derive(Clone, Debug)]
pub struct Dealer {
    rng: TapRng,
    undealt: BagBelief,
}

impl Dealer {
    pub fn new(seed: u32) -> Self {
        Self { rng: TapRng::new(seed), undealt: BagBelief::default() }
    }
}

impl Iterator for Dealer {
    type Item = Piece;

    fn next(&mut self) -> Option<Piece> {
        loop {
            let piece = Piece::ALL[self.rng.draw() as usize % Piece::ALL.len()];
            if self.undealt.reveal(piece).is_ok() {
                return Some(piece);
            }
        }
    }
}

/// The pieces that can still come next: those left in the bag being revealed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct BagBelief(u8);

impl Default for BagBelief {
    fn default() -> Self {
        Self(0x7f)
    }
}

impl BagBelief {
    pub fn contains(self, piece: Piece) -> bool {
        self.0 >> piece as u8 & 1 == 1
    }

    pub fn reveal(&mut self, piece: Piece) -> Result<(), RuleError> {
        if !self.contains(piece) {
            return Err(RuleError::PieceNotInBag(piece));
        }
        self.0 &= !(1 << piece as u8);
        if self.0 == 0 {
            *self = Self::default();
        }
        Ok(())
    }
}
