//! Fixed-capacity inline card list, so cloning a `GameState` during search does not allocate.

use std::ops::{Deref, DerefMut};

/// More than the number of cards that can legally sit on one color in either edition.
const CAPACITY: usize = 15;

#[derive(Clone, Copy)]
pub struct CardList {
    items: [u16; CAPACITY],
    len: u16,
}

impl CardList {
    #[inline]
    pub const fn new() -> Self {
        Self { items: [0; CAPACITY], len: 0 }
    }

    #[inline]
    pub fn push(&mut self, id: u16) {
        self.items[self.len as usize] = id;
        self.len += 1;
    }

    #[inline]
    pub fn pop(&mut self) -> Option<u16> {
        let last = self.last().copied()?;
        self.len -= 1;
        Some(last)
    }

    #[inline]
    pub fn remove(&mut self, index: usize) -> u16 {
        let id = self[index];
        let len = self.len as usize;
        self.items.copy_within(index + 1..len, index);
        self.len -= 1;
        id
    }

    #[inline]
    pub fn clear(&mut self) {
        self.len = 0;
    }

    #[inline]
    pub fn retain(&mut self, mut keep: impl FnMut(&u16) -> bool) {
        let mut kept = 0;
        for i in 0..self.len as usize {
            let id = self.items[i];
            if keep(&id) {
                self.items[kept] = id;
                kept += 1;
            }
        }
        self.len = kept as u16;
    }
}

impl Default for CardList {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

impl Deref for CardList {
    type Target = [u16];
    #[inline]
    fn deref(&self) -> &[u16] {
        &self.items[..self.len as usize]
    }
}

impl DerefMut for CardList {
    #[inline]
    fn deref_mut(&mut self) -> &mut [u16] {
        &mut self.items[..self.len as usize]
    }
}

impl std::fmt::Debug for CardList {
    #[inline]
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.deref().fmt(f)
    }
}

impl PartialEq for CardList {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.deref() == other.deref()
    }
}

impl Eq for CardList {}

impl std::hash::Hash for CardList {
    #[inline]
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.deref().hash(state);
    }
}

impl Extend<u16> for CardList {
    #[inline]
    fn extend<I: IntoIterator<Item = u16>>(&mut self, iter: I) {
        iter.into_iter().for_each(|id| self.push(id));
    }
}

impl FromIterator<u16> for CardList {
    #[inline]
    fn from_iter<I: IntoIterator<Item = u16>>(iter: I) -> Self {
        let mut list = Self::new();
        list.extend(iter);
        list
    }
}

impl From<Vec<u16>> for CardList {
    #[inline]
    fn from(ids: Vec<u16>) -> Self {
        ids.into_iter().collect()
    }
}

impl IntoIterator for CardList {
    type Item = u16;
    type IntoIter = std::iter::Take<std::array::IntoIter<u16, CAPACITY>>;
    #[inline]
    fn into_iter(self) -> Self::IntoIter {
        self.items.into_iter().take(self.len as usize)
    }
}

impl<'a> IntoIterator for &'a CardList {
    type Item = &'a u16;
    type IntoIter = std::slice::Iter<'a, u16>;
    #[inline]
    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<'a> Extend<&'a u16> for CardList {
    #[inline]
    fn extend<I: IntoIterator<Item = &'a u16>>(&mut self, iter: I) {
        self.extend(iter.into_iter().copied());
    }
}

impl PartialEq<Vec<u16>> for CardList {
    #[inline]
    fn eq(&self, other: &Vec<u16>) -> bool {
        self.deref() == other.as_slice()
    }
}
