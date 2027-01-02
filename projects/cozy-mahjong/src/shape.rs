//! How many tiles a hand still needs. Distance 0 is complete and 1 is ready, so shanten is distance - 1.
//!
//! A `Vector` holds, for one suit, the fewest tiles to add to hold `m` melds and `p` pairs. Four of them
//! combine into the distance of a whole hand.

use crate::tiles::*;
use std::cell::RefCell;

pub const FAR: u8 = 40;

/// Indexed by `melds + 5 * pairs`, for 0-4 melds and 0-1 pairs.
pub type Vector = [u8; 10];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Style {
    Any = 0,
    Pungs = 1,
    Chows = 2,
}

const EMPTY: Vector = [0, FAR, FAR, FAR, FAR, FAR, FAR, FAR, FAR, FAR];
const SUIT_BITS: u32 = 15;
const HONOR_BITS: u32 = 12;

#[derive(Clone, Copy)]
struct SuitEntry {
    key: u32,
    styles: [Vector; 3],
}

#[derive(Clone, Copy)]
struct HonorEntry {
    key: u32,
    vector: Vector,
}

struct Cache {
    suits: Vec<SuitEntry>,
    honors: Vec<HonorEntry>,
}

thread_local! {
    static CACHE: RefCell<Cache> = RefCell::new(Cache {
        suits: vec![SuitEntry { key: u32::MAX, styles: [EMPTY; 3] }; 1 << SUIT_BITS],
        honors: vec![HonorEntry { key: u32::MAX, vector: EMPTY }; 1 << HONOR_BITS],
    });
}

#[inline]
fn slot(key: u32, bits: u32) -> usize {
    (key.wrapping_mul(0x9E37_79B1) >> (32 - bits)) as usize
}

fn solve_suit(c: &[u8], style: Style) -> Vector {
    // State: chows started two ranks back and one rank back, melds, pair.
    const W: usize = 5;
    let at = |a: usize, b: usize, m: usize, p: usize| ((a * W + b) * W + m) * 2 + p;
    let mut now = [FAR; W * W * W * 2];
    now[0] = 0;
    let most_chows = match style {
        Style::Any => 2, // three equal chows are the same tiles as three pungs
        Style::Pungs => 0,
        Style::Chows => 4,
    };
    for i in 0..9 {
        let mut next = [FAR; W * W * W * 2];
        for a in 0..W {
            for b in 0..W - a {
                for m in a + b..W {
                    for p in 0..2 {
                        let cost = now[at(a, b, m, p)];
                        if cost >= FAR {
                            continue;
                        }
                        let room = if i <= 6 { most_chows.min(4 - m) } else { 0 };
                        for s in 0..=room {
                            for t in 0..=usize::from(style != Style::Chows && m + s < 4) {
                                for q in 0..=1 - p {
                                    let need = a + b + s + 3 * t + 2 * q;
                                    if need > 4 {
                                        continue;
                                    }
                                    let total = cost + (need as u8).saturating_sub(c[i]);
                                    let to = &mut next[at(b, s, m + s + t, p + q)];
                                    *to = (*to).min(total);
                                }
                            }
                        }
                    }
                }
            }
        }
        now = next;
    }
    let mut out = [FAR; 10];
    for m in 0..5 {
        for p in 0..2 {
            out[m + 5 * p] = now[at(0, 0, m, p)];
        }
    }
    out
}

fn solve_honors(c: &[u8], forced: u32) -> Vector {
    let mut v = EMPTY;
    for (i, &n) in c.iter().enumerate() {
        let meld = 3u8.saturating_sub(n);
        let pair = 2u8.saturating_sub(n);
        let mut next = [FAR; 10];
        for m in 0..5 {
            for p in 0..2 {
                let cost = v[m + 5 * p];
                if cost >= FAR {
                    continue;
                }
                if m < 4 {
                    let to = &mut next[m + 1 + 5 * p];
                    *to = (*to).min(cost + meld);
                }
                if forced >> i & 1 == 0 {
                    let to = &mut next[m + 5 * p];
                    *to = (*to).min(cost);
                    if p == 0 {
                        let to = &mut next[m + 5];
                        *to = (*to).min(cost + pair);
                    }
                }
            }
        }
        v = next;
    }
    v
}

#[inline]
fn key(c: &[u8]) -> u32 {
    c.iter().fold(0, |k, &n| k * 5 + n as u32)
}

/// Both vectors together. Meld counts beyond four are dropped.
#[inline]
pub fn join(a: &Vector, b: &Vector) -> Vector {
    let mut out = [FAR; 10];
    for i in 0..5 {
        for j in 0..5 - i {
            let m = i + j;
            out[m] = out[m].min(a[i] + b[j]);
            out[m + 5] = out[m + 5].min((a[i] + b[j + 5]).min(a[i + 5] + b[j]));
        }
    }
    out
}

/// Vectors of every suit, style and the honors for one concealed hand.
#[derive(Clone, Copy)]
pub struct Shape {
    pub suits: [[Vector; 3]; 3],
    pub honors: [u8; 7],
}

impl Shape {
    pub fn new(hand: &Counts) -> Self {
        let mut shape = Shape { suits: [[EMPTY; 3]; 3], honors: [0; 7] };
        for s in 0..3 {
            shape.set_suit(hand, s);
        }
        shape.honors.copy_from_slice(&hand[27..34]);
        shape
    }

    /// Recomputes the part of the shape that holds tile `t`.
    #[inline]
    pub fn update(&mut self, hand: &Counts, t: u8) {
        if t < 27 {
            self.set_suit(hand, suit(t));
        } else {
            self.honors[t as usize - 27] = hand[t as usize];
        }
    }

    fn set_suit(&mut self, hand: &Counts, s: usize) {
        let c = &hand[s * 9..s * 9 + 9];
        let key = key(c);
        self.suits[s] = CACHE.with(|cache| {
            let entry = &mut cache.borrow_mut().suits[slot(key, SUIT_BITS)];
            if entry.key != key {
                let styles = [solve_suit(c, Style::Any), solve_suit(c, Style::Pungs), solve_suit(c, Style::Chows)];
                *entry = SuitEntry { key, styles };
            }
            entry.styles
        });
    }

    /// The honors vector. `forced` marks honors that must become pungs. All Chows allows only an honor pair.
    pub fn honor_vector(&self, style: Style, forced: u32) -> Vector {
        let key = key(&self.honors) << 7 | forced;
        let mut v = CACHE.with(|cache| {
            let entry = &mut cache.borrow_mut().honors[slot(key, HONOR_BITS)];
            if entry.key != key {
                *entry = HonorEntry { key, vector: solve_honors(&self.honors, forced) };
            }
            entry.vector
        });
        if style == Style::Chows {
            for m in 1..5 {
                v[m] = FAR;
                v[m + 5] = FAR;
            }
        }
        v
    }

    /// Tiles needed for `melds` more melds and a pair, using any suit.
    pub fn distance(&self, melds: usize) -> u8 {
        let mut v = self.honor_vector(Style::Any, 0);
        for s in 0..3 {
            v = join(&v, &self.suits[s][0]);
        }
        v[melds + 5]
    }
}

pub fn seven_pairs(hand: &Counts) -> u8 {
    let pairs = hand.iter().filter(|&&n| n >= 2).count() as u8;
    let kinds = hand.iter().filter(|&&n| n >= 1).count() as u8;
    7 - pairs.min(7) + 7u8.saturating_sub(kinds)
}

pub fn thirteen_orphans(hand: &Counts) -> u8 {
    let mut kinds = 0;
    let mut pair = 0;
    for t in (0..KINDS as u8).filter(|&t| is_orphan(t)) {
        kinds += u8::from(hand[t as usize] > 0);
        pair |= u8::from(hand[t as usize] > 1);
    }
    14 - kinds - pair
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Rng;

    fn distance(text: &str, open: usize) -> u8 {
        Shape::new(&counts(&parse(text))).distance(4 - open)
    }

    #[test]
    fn known_distances() {
        assert_eq!(distance("123m 456p 789s EEE RR", 0), 0);
        assert_eq!(distance("123m 456p 789s EEE R", 0), 1);
        assert_eq!(distance("123m 456p 789s EE RR", 0), 1);
        assert_eq!(distance("1111222233334444m", 0), 0);
        assert_eq!(distance("111222333m 44455p", 0), 0);
        assert_eq!(distance("147m 258p 369s ESWN", 0), 9); // one tile of each of five blocks
        assert_eq!(distance("RR", 4), 0);
        assert_eq!(distance("R", 4), 1);
        // Waiting on a fifth copy is not waiting.
        assert_eq!(distance("1111m", 3), 2);
    }

    #[test]
    fn special_hands() {
        assert_eq!(seven_pairs(&counts(&parse("1122m 3344p 5566s RR"))), 0);
        // Four of a kind is one pair, not two.
        assert_eq!(seven_pairs(&counts(&parse("1111m 3344p 5566s RR"))), 2);
        assert_eq!(thirteen_orphans(&counts(&parse("19m 19p 19s ESWNRGBB"))), 0);
        assert_eq!(thirteen_orphans(&counts(&parse("19m 19p 19s ESWNRGB"))), 1);
    }

    /// Adds `left` tiles by brute force and checks completion with an independent recursive solver.
    fn reachable(hand: &mut Counts, from: usize, left: u8, melds: usize) -> bool {
        if left == 0 {
            return holds(hand, melds);
        }
        for t in from..KINDS {
            if hand[t] < 4 {
                hand[t] += 1;
                let ok = reachable(hand, t, left - 1, melds);
                hand[t] -= 1;
                if ok {
                    return true;
                }
            }
        }
        false
    }

    /// Whether the hand contains `melds` melds and a pair, with any tiles left over.
    fn holds(hand: &Counts, melds: usize) -> bool {
        fn take(hand: &mut Counts, from: usize, melds: usize) -> bool {
            if melds == 0 {
                return true;
            }
            for t in from..KINDS {
                if hand[t] >= 3 {
                    hand[t] -= 3;
                    let ok = take(hand, t, melds - 1);
                    hand[t] += 3;
                    if ok {
                        return true;
                    }
                }
                if t < 27 && t % 9 < 7 && hand[t] > 0 && hand[t + 1] > 0 && hand[t + 2] > 0 {
                    for k in 0..3 {
                        hand[t + k] -= 1;
                    }
                    let ok = take(hand, t, melds - 1);
                    for k in 0..3 {
                        hand[t + k] += 1;
                    }
                    if ok {
                        return true;
                    }
                }
            }
            false
        }
        let mut hand = *hand;
        for t in 0..KINDS {
            if hand[t] >= 2 {
                hand[t] -= 2;
                if take(&mut hand, 0, melds) {
                    return true;
                }
                hand[t] += 2;
            }
        }
        false
    }

    #[test]
    fn distance_matches_brute_force() {
        let mut rng = Rng::from_seed(7);
        for round in 0..400 {
            let melds = 1 + round % 3;
            // Few kinds, so that hands are near completion and blocks overlap.
            let kinds: Vec<usize> = (0..KINDS).filter(|_| rng.gen_range(3) == 0).collect();
            if kinds.len() * 4 < melds * 3 + 2 {
                continue;
            }
            let mut hand = [0u8; KINDS];
            for _ in 0..melds * 3 + 1 {
                loop {
                    let t = kinds[rng.gen_range(kinds.len())];
                    if hand[t] < 4 {
                        hand[t] += 1;
                        break;
                    }
                }
            }
            let d = Shape::new(&hand).distance(melds);
            if d > 3 {
                continue;
            }
            assert!(reachable(&mut hand, 0, d, melds), "{hand:?} cannot finish in {d}");
            assert!(d == 0 || !reachable(&mut hand, 0, d - 1, melds), "{hand:?} finishes before {d}");
        }
    }
}
