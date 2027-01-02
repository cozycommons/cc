//! Faan for a complete hand, and what each player pays. See RULES_SPEC.md sections 5 to 7.

use crate::shape;
use crate::tiles::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MeldKind {
    Chow,
    Pong,
    /// Claimed from a discard 明槓.
    Kong,
    /// Fourth tile added to a pong 加槓.
    AddedKong,
    /// Declared from the hand 暗槓.
    ConcealedKong,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Meld {
    pub kind: MeldKind,
    /// The tile itself, or the lowest tile of a chow.
    pub tile: u8,
    pub claimed: u8,
    pub from: u8,
}

pub const NO_MELD: Meld = Meld { kind: MeldKind::Chow, tile: NONE, claimed: NONE, from: NONE };

impl Meld {
    pub fn is_kong(&self) -> bool {
        matches!(self.kind, MeldKind::Kong | MeldKind::AddedKong | MeldKind::ConcealedKong)
    }

    pub fn is_open(&self) -> bool {
        self.kind != MeldKind::ConcealedKong
    }

    pub fn tiles(&self) -> Vec<u8> {
        match self.kind {
            MeldKind::Chow => vec![self.tile, self.tile + 1, self.tile + 2],
            MeldKind::Pong => vec![self.tile; 3],
            _ => vec![self.tile; 4],
        }
    }

    pub fn add_to(&self, counts: &mut Counts) {
        for t in self.tiles() {
            counts[t as usize] += 1;
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Rules {
    pub casual: bool,
    pub flowers: bool,
    pub min_faan: u8,
    pub max_faan: u8,
    pub seven_pairs: bool,
    pub multi_win: bool,
    /// Passes of the deal in a match: 1, 4 or 16.
    pub length: u8,
}

impl Rules {
    pub const CLASSIC: Rules = Rules {
        casual: false,
        flowers: true,
        min_faan: 3,
        max_faan: 10,
        seven_pairs: false,
        multi_win: true,
        length: 4,
    };
    pub const CASUAL: Rules = Rules { casual: true, min_faan: 0, seven_pairs: true, ..Rules::CLASSIC };

    pub fn wall_len(&self) -> usize {
        if self.flowers {
            144
        } else {
            136
        }
    }

    /// Bonus tiles count as faan only when they do not already pay chips.
    pub fn flower_faan(&self) -> bool {
        self.flowers && !self.casual
    }
}

macro_rules! items {
    ($($name:ident, $id:literal, $zh:literal, $jyut:literal, $en:literal;)*) => {
        #[derive(Clone, Copy, PartialEq, Eq, Debug)]
        pub enum Item { $($name),* }
        impl Item {
            pub const ALL: &'static [Item] = &[$(Item::$name),*];
            /// Id, Chinese, Jyutping, English.
            pub fn text(self) -> (&'static str, &'static str, &'static str, &'static str) {
                match self { $(Item::$name => ($id, $zh, $jyut, $en)),* }
            }
        }
    };
}

items! {
    Chicken, "chicken", "雞糊", "gai1 wu2", "Chicken Hand";
    AllChows, "all_chows", "平糊", "ping4 wu2", "All Chows";
    SelfDraw, "self_draw", "自摸", "zi6 mo1", "Self-draw";
    Concealed, "concealed", "門前清", "mun4 cin4 cing1", "Concealed Hand";
    RedDragon, "red_dragon", "紅中", "hung4 zung1", "Red Dragon Pong";
    GreenDragon, "green_dragon", "發財", "faat3 coi4", "Green Dragon Pong";
    WhiteDragon, "white_dragon", "白板", "baak6 baan2", "White Dragon Pong";
    SeatWind, "seat_wind", "門風", "mun4 fung1", "Seat Wind";
    RoundWind, "round_wind", "圈風", "hyun1 fung1", "Prevailing Wind";
    MixedTerminals, "mixed_terminals", "花么九", "faa1 jiu1 gau2", "Terminals and Honors";
    AllPungs, "all_pungs", "對對糊", "deoi3 deoi3 wu2", "All Pongs";
    MixedSuit, "mixed_suit", "混一色", "wan6 jat1 sik1", "Mixed One Suit";
    SevenPairs, "seven_pairs", "七對子", "cat1 deoi3 zi2", "Seven Pairs";
    SmallDragons, "small_dragons", "小三元", "siu2 saam1 jyun4", "Small Three Dragons";
    SmallWinds, "small_winds", "小四喜", "siu2 sei3 hei2", "Small Four Winds";
    PureSuit, "pure_suit", "清一色", "cing1 jat1 sik1", "All One Suit";
    BigDragons, "big_dragons", "大三元", "daai6 saam1 jyun4", "Big Three Dragons";
    RobKong, "rob_kong", "搶槓", "coeng2 gong3", "Robbing the Kong";
    KongDraw, "kong_draw", "槓上開花", "gong3 soeng6 hoi1 faa1", "Win on a Kong Draw";
    LastTile, "last_tile", "海底撈月", "hoi2 dai2 laau4 jyut6", "Last Tile";
    NoFlowers, "no_flowers", "無花", "mou4 faa1", "No Flowers";
    OwnFlower, "own_flower", "正花", "zing3 faa1", "Own Flower";
    FlowerSet, "flower_set", "一台花", "jat1 toi4 faa1", "Flower Set";
    AllHonors, "all_honors", "字一色", "zi6 jat1 sik1", "All Honors";
    AllTerminals, "all_terminals", "清么九", "cing1 jiu1 gau2", "All Terminals";
    ConcealedPungs, "concealed_pungs", "坎坎糊", "ham2 ham2 wu2", "Four Concealed Pongs";
    NineGates, "nine_gates", "九子連環", "gau2 zi2 lin4 waan4", "Nine Gates";
    BigWinds, "big_winds", "大四喜", "daai6 sei3 hei2", "Big Four Winds";
    ThirteenOrphans, "thirteen_orphans", "十三么", "sap6 saam1 jiu1", "Thirteen Orphans";
    AllKongs, "all_kongs", "十八羅漢", "sap6 baat3 lo4 hon3", "Four Kongs";
    Heavenly, "heavenly", "天糊", "tin1 wu2", "Heavenly Hand";
    Earthly, "earthly", "地糊", "dei6 wu2", "Earthly Hand";
    DoubleKong, "double_kong", "槓上槓自摸", "gong3 soeng6 gong3 zi6 mo1", "Double Kong Self-draw";
    SevenFlowers, "seven_flowers", "花糊", "faa1 wu2", "Seven Flowers";
    EightFlowers, "eight_flowers", "大花糊", "daai6 faa1 wu2", "Eight Flowers";
}

impl Item {
    /// Faan for one of these, as in the table of RULES_SPEC.md.
    pub fn worth(self) -> u8 {
        use Item::*;
        match self {
            Chicken => 0,
            FlowerSet => 2,
            AllPungs | MixedSuit | SevenFlowers => 3,
            SevenPairs => 4,
            SmallDragons => 5,
            SmallWinds => 6,
            PureSuit => 7,
            BigDragons | DoubleKong | EightFlowers => 8,
            AllHonors | AllTerminals | ConcealedPungs | NineGates => 10,
            BigWinds | ThirteenOrphans | AllKongs | Heavenly | Earthly => 13,
            _ => 1,
        }
    }
}

/// Everything about the win except the tiles in hand.
#[derive(Clone, Copy, Default, Debug)]
pub struct WinContext {
    pub self_draw: bool,
    pub seat_wind: u8,
    pub round_wind: u8,
    /// Bit `n` is bonus tile `34 + n`.
    pub flowers: u8,
    pub rob_kong: bool,
    pub kong_draw: bool,
    pub double_kong: bool,
    pub last_tile: bool,
    pub heavenly: bool,
    pub earthly: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Score {
    items: [(Item, u8); 16],
    len: u8,
    /// Before the cap.
    pub raw: u8,
    pub faan: u8,
    pub limit: bool,
}

impl Score {
    const EMPTY: Score = Score { items: [(Item::Chicken, 0); 16], len: 0, raw: 0, faan: 0, limit: false };

    pub fn items(&self) -> &[(Item, u8)] {
        &self.items[..self.len as usize]
    }

    pub fn has(&self, item: Item) -> bool {
        self.items().iter().any(|&(i, _)| i == item)
    }

    fn add(&mut self, item: Item, faan: u8) {
        self.items[self.len as usize] = (item, faan);
        self.len += 1;
        self.raw += faan;
    }

    fn only(item: Item, faan: u8) -> Score {
        let mut s = Score::EMPTY;
        s.add(item, faan);
        s
    }

    fn finish(mut self, rules: &Rules) -> Score {
        if self.len == 0 {
            self.add(Item::Chicken, 0);
        }
        self.faan = self.raw.min(rules.max_faan);
        self.limit = self.raw >= rules.max_faan;
        self
    }
}

pub fn flower_win(flowers: u8, rules: &Rules) -> Score {
    if flowers == 0xFF {
        Score::only(Item::EightFlowers, 8).finish(rules)
    } else {
        Score::only(Item::SevenFlowers, 3).finish(rules)
    }
}

/// Own-seat and full-set faan from bonus tiles, without the No Flowers faan.
pub fn bonus_faan(flowers: u8, seat_wind: u8) -> (u8, u8) {
    let (mut own, mut sets) = (0, 0);
    for family in [flowers & 15, flowers >> 4] {
        if family == 15 {
            sets += 1;
        } else if family >> seat_wind & 1 == 1 {
            own += 1;
        }
    }
    (own, sets)
}

/// A complete hand broken into a pair and melds.
struct Reading {
    pair: u8,
    blocks: [(MeldKind, u8); 4],
    /// How many blocks, from the front, came from the concealed hand.
    hidden: usize,
}

/// The best score of a hand, or `None` if it is not complete. `hand` holds the concealed tiles, winning tile included.
pub fn score(hand: &Counts, melds: &[Meld], win: u8, ctx: &WinContext, rules: &Rules) -> Option<Score> {
    let mut best: Option<Score> = None;
    let mut keep = |s: Score| {
        if best.map_or(true, |b| s.raw > b.raw) {
            best = Some(s);
        }
    };
    if melds.is_empty() {
        if shape::thirteen_orphans(hand) == 0 {
            keep(limits(Score::only(Item::ThirteenOrphans, 13), ctx));
        }
        if rules.seven_pairs && shape::seven_pairs(hand) == 0 {
            keep(seven_pairs(hand, ctx, rules));
        }
    }
    let mut reading = Reading { pair: NONE, blocks: [(MeldKind::Chow, NONE); 4], hidden: 4 - melds.len() };
    for (i, m) in melds.iter().enumerate() {
        reading.blocks[reading.hidden + i] = (m.kind, m.tile);
    }
    let mut rest = *hand;
    for pair in 0..KINDS {
        if rest[pair] >= 2 {
            rest[pair] -= 2;
            reading.pair = pair as u8;
            split(&mut rest, 0, &mut reading, &mut |r| keep(read(hand, melds, r, win, ctx, rules)));
            rest[pair] += 2;
        }
    }
    best.map(|s| s.finish(rules))
}

/// Calls `found` for every way to split `rest` into the hidden blocks.
fn split(rest: &mut Counts, filled: usize, reading: &mut Reading, found: &mut dyn FnMut(&Reading)) {
    let Some(t) = rest.iter().position(|&n| n > 0) else {
        if filled == reading.hidden {
            found(reading);
        }
        return;
    };
    if filled == reading.hidden {
        return;
    }
    if rest[t] >= 3 {
        rest[t] -= 3;
        reading.blocks[filled] = (MeldKind::Pong, t as u8);
        split(rest, filled + 1, reading, found);
        rest[t] += 3;
    }
    if t < 27 && t % 9 < 7 && rest[t + 1] > 0 && rest[t + 2] > 0 {
        for k in 0..3 {
            rest[t + k] -= 1;
        }
        reading.blocks[filled] = (MeldKind::Chow, t as u8);
        split(rest, filled + 1, reading, found);
        for k in 0..3 {
            rest[t + k] += 1;
        }
    }
}

fn read(hand: &Counts, melds: &[Meld], r: &Reading, win: u8, ctx: &WinContext, rules: &Rules) -> Score {
    let pung = |t: u8| r.blocks.iter().any(|&(k, b)| k != MeldKind::Chow && b == t);
    let pungs = r.blocks.iter().filter(|&&(k, _)| k != MeldKind::Chow).count();
    let mut all = *hand;
    for m in melds {
        m.add_to(&mut all);
    }
    let closed = melds.iter().all(|m| !m.is_open());
    let dragons = (RED..34).filter(|&t| pung(t)).count();
    let winds = (EAST..31).filter(|&t| pung(t)).count();

    let mut s = Score::EMPTY;
    if pungs == 0 {
        s.add(Item::AllChows, 1);
    }
    common(&mut s, &all, ctx, rules);
    if closed {
        s.add(Item::Concealed, 1);
    }
    if dragons == 3 {
        s.add(Item::BigDragons, 8);
    } else if dragons == 2 && r.pair >= RED {
        s.add(Item::SmallDragons, 5);
    } else {
        for (i, item) in [Item::RedDragon, Item::GreenDragon, Item::WhiteDragon].into_iter().enumerate() {
            if pung(RED + i as u8) {
                s.add(item, 1);
            }
        }
    }
    if winds == 3 && (EAST..31).contains(&r.pair) {
        s.add(Item::SmallWinds, 6);
    }
    if pung(EAST + ctx.seat_wind) {
        s.add(Item::SeatWind, 1);
    }
    if pung(EAST + ctx.round_wind) {
        s.add(Item::RoundWind, 1);
    }
    if pungs == 4 {
        s.add(Item::AllPungs, 3);
        if mixed_orphans(&all) {
            s.add(Item::MixedTerminals, 1);
        }
    }

    let mut best = limits(s, ctx);
    let mut limit = |item, faan| {
        if faan > best.raw {
            best = Score::only(item, faan);
        }
    };
    if (0..27).all(|t| all[t] == 0) {
        limit(Item::AllHonors, 10);
    }
    if (0..KINDS as u8).all(|t| all[t as usize] == 0 || is_terminal(t)) {
        limit(Item::AllTerminals, 10);
    }
    // On a discard the winning tile makes a claimed pong, unless it completes the pair.
    if pungs == 4 && closed && (ctx.self_draw || r.pair == win) {
        limit(Item::ConcealedPungs, 10);
    }
    if melds.is_empty() && nine_gates(hand) {
        limit(Item::NineGates, 10);
    }
    if winds == 4 {
        limit(Item::BigWinds, 13);
    }
    if melds.len() == 4 && melds.iter().all(|m| m.is_kong()) {
        limit(Item::AllKongs, 13);
    }
    best
}

fn seven_pairs(hand: &Counts, ctx: &WinContext, rules: &Rules) -> Score {
    let mut s = Score::only(Item::SevenPairs, 4);
    common(&mut s, hand, ctx, rules);
    if mixed_orphans(hand) {
        s.add(Item::MixedTerminals, 1);
    }
    let best = limits(s, ctx);
    if (0..27).all(|t| hand[t] == 0) && best.raw < 10 {
        return Score::only(Item::AllHonors, 10);
    }
    best
}

/// Suit, luck and flower faan, which do not depend on the reading.
fn common(s: &mut Score, all: &Counts, ctx: &WinContext, rules: &Rules) {
    let suits = (0..3).filter(|s| all[s * 9..s * 9 + 9].iter().any(|&n| n > 0)).count();
    let honors = all[27..].iter().any(|&n| n > 0);
    if suits == 1 {
        if honors {
            s.add(Item::MixedSuit, 3);
        } else {
            s.add(Item::PureSuit, 7);
        }
    }
    if ctx.self_draw {
        s.add(Item::SelfDraw, 1);
    }
    if ctx.kong_draw || ctx.double_kong {
        s.add(Item::KongDraw, 1);
    }
    if ctx.last_tile {
        s.add(Item::LastTile, 1);
    }
    if ctx.rob_kong {
        s.add(Item::RobKong, 1);
    }
    if rules.flower_faan() {
        let (own, sets) = bonus_faan(ctx.flowers, ctx.seat_wind);
        if ctx.flowers == 0 {
            s.add(Item::NoFlowers, 1);
        }
        if own > 0 {
            s.add(Item::OwnFlower, own);
        }
        if sets > 0 {
            s.add(Item::FlowerSet, 2 * sets);
        }
    }
}

/// The limit hands that depend only on when the hand was won.
fn limits(s: Score, ctx: &WinContext) -> Score {
    if (ctx.heavenly || ctx.earthly) && s.raw < 13 {
        return Score::only(if ctx.heavenly { Item::Heavenly } else { Item::Earthly }, 13);
    }
    if ctx.double_kong && s.raw < 8 {
        return Score::only(Item::DoubleKong, 8);
    }
    s
}

/// Only 1s, 9s and honors, with both kinds present.
fn mixed_orphans(all: &Counts) -> bool {
    let some = |tiles: &[u8]| tiles.iter().any(|&n| n > 0);
    (0..KINDS as u8).all(|t| all[t as usize] == 0 || is_orphan(t)) && some(&all[..27]) && some(&all[27..])
}

fn nine_gates(hand: &Counts) -> bool {
    (0..3).any(|s| {
        let c = &hand[s * 9..s * 9 + 9];
        c.iter().sum::<u8>() == 14 && c.iter().enumerate().all(|(i, &n)| n >= if i == 0 || i == 8 { 3 } else { 1 })
    })
}

const DISCARD_PAYS: [i32; 14] = [1, 2, 4, 8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384];

/// Chips that move for one win. `liable` is the player who pays for everyone on a self-draw (包).
pub fn payments(score: &Score, winner: usize, from: Option<usize>, liable: Option<usize>, rules: &Rules) -> [i32; 4] {
    let (on_discard, each) = if rules.casual {
        let v = (4 + 2 * score.faan as i32) * if score.limit { 2 } else { 1 };
        (2 * v, v)
    } else {
        let full = DISCARD_PAYS[score.faan as usize];
        (full, (full / 2).max(1))
    };
    let mut out = [0; 4];
    match (from, liable) {
        (Some(p), _) => out[p] = -on_discard,
        (None, Some(p)) => out[p] = -3 * each,
        (None, None) => {
            out = [-each; 4];
            out[winner] = 0;
        }
    }
    out[winner] = -out.iter().sum::<i32>();
    out
}
