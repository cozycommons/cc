//! Card definitions, rent schedules, and official decks for Classic ("With Mercy")
//! and Monopoly Deal: No Mercy (G3071).

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Ruleset {
    /// Classic 106-card Monopoly Deal ("With Mercy": complete sets protected from
    /// Sly/Forced Deal, shortfall forgiven when table assets run out).
    Classic = 0,
    /// Monopoly Deal: No Mercy (G3071, 115 playable cards + 3 Debt Chips/player).
    NoMercy = 1,
}

impl Ruleset {
    pub fn name(self) -> &'static str {
        match self {
            Ruleset::Classic => "classic",
            Ruleset::NoMercy => "no_mercy",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "classic" | "mercy" | "with_mercy" | "with-mercy" => Some(Ruleset::Classic),
            "no_mercy" | "no-mercy" | "nomercy" => Some(Ruleset::NoMercy),
            _ => None,
        }
    }
}

pub const NUM_COLORS: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[repr(u8)]
pub enum Color {
    Brown = 0,
    LightBlue = 1,
    Pink = 2,
    Orange = 3,
    Red = 4,
    Yellow = 5,
    Green = 6,
    DarkBlue = 7,
    Railroad = 8,
    Utility = 9,
}

impl Color {
    pub const ALL: [Color; NUM_COLORS] = [
        Color::Brown,
        Color::LightBlue,
        Color::Pink,
        Color::Orange,
        Color::Red,
        Color::Yellow,
        Color::Green,
        Color::DarkBlue,
        Color::Railroad,
        Color::Utility,
    ];

    #[inline]
    pub fn from_u8(v: u8) -> Color {
        Self::ALL[v as usize]
    }

    #[inline]
    pub fn idx(self) -> usize {
        self as usize
    }

    pub fn name(self) -> &'static str {
        match self {
            Color::Brown => "Brown",
            Color::LightBlue => "LightBlue",
            Color::Pink => "Pink",
            Color::Orange => "Orange",
            Color::Red => "Red",
            Color::Yellow => "Yellow",
            Color::Green => "Green",
            Color::DarkBlue => "DarkBlue",
            Color::Railroad => "Railroad",
            Color::Utility => "Utility",
        }
    }

    #[inline]
    pub const fn set_size(self) -> usize {
        match self {
            Color::Brown | Color::DarkBlue | Color::Utility => 2,
            Color::LightBlue
            | Color::Pink
            | Color::Orange
            | Color::Red
            | Color::Yellow
            | Color::Green => 3,
            Color::Railroad => 4,
        }
    }

    #[inline]
    pub fn prop_value(self) -> u8 {
        match self {
            Color::Brown | Color::LightBlue => 1,
            Color::Pink | Color::Orange | Color::Railroad | Color::Utility => 2,
            Color::Red | Color::Yellow => 3,
            Color::Green | Color::DarkBlue => 4,
        }
    }

    #[inline]
    pub fn base_rent(self, count: usize) -> u8 {
        if count == 0 {
            return 0;
        }
        let c = count.min(self.set_size());
        match self {
            Color::Brown => [0, 1, 2][c],
            Color::LightBlue => [0, 1, 2, 3][c],
            Color::Pink => [0, 1, 2, 4][c],
            Color::Orange => [0, 1, 3, 5][c],
            Color::Red => [0, 2, 3, 6][c],
            Color::Yellow => [0, 2, 4, 6][c],
            Color::Green => [0, 2, 4, 7][c],
            Color::DarkBlue => [0, 3, 8][c],
            Color::Railroad => [0, 1, 2, 3, 4][c],
            Color::Utility => [0, 1, 2][c],
        }
    }

    /// Whether Classic House/Hotel can be built on this color.
    #[inline]
    pub fn allows_classic_buildings(self) -> bool {
        !matches!(self, Color::Railroad | Color::Utility)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum CardCategory {
    Money = 0,
    Property = 1,
    Action = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CardKind {
    Money(u8),
    Property(Color),
    DualWild(Color, Color),
    RainbowWild,
    // Rent cards
    DualRent(Color, Color),
    WildRent,
    // No Mercy built-in double rent cards
    DualDoubleRent(Color, Color),
    WildDoubleRent,
    // Shared action cards
    DealBreaker,
    JustSayNo,
    // Classic-only action cards
    PassGo,
    DebtCollector,
    ItsMyBirthday,
    SlyDeal,
    ForcedDeal,
    House,
    Hotel,
    DoubleTheRent,
    // No Mercy-only action cards
    PassGoGoGo,
    GoAgain,
    Shack,
    Yoink,
    ForcedDebt,
    Heist,
    UnfairTrade,
    TaxCollector,
    MarketCrash,
    SuperSlyDeal,
    Repossession,
    ToughLuck,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CardDef {
    pub id: u16,
    pub kind: CardKind,
    pub bank_value: u8,
    pub canonical_bucket: u8,
}

pub const NUM_BUCKETS: usize = 42;

impl CardKind {
    #[inline]
    pub fn category(self) -> CardCategory {
        match self {
            CardKind::Money(_) => CardCategory::Money,
            CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => {
                CardCategory::Property
            }
            _ => CardCategory::Action,
        }
    }

    #[inline]
    pub fn is_property_like(self) -> bool {
        self.category() == CardCategory::Property
    }

    #[inline]
    pub fn can_bank(self) -> bool {
        !self.is_property_like()
    }

    #[inline]
    pub fn is_rainbow_wild(self) -> bool {
        matches!(self, CardKind::RainbowWild)
    }

    #[inline]
    pub fn is_building(self) -> bool {
        matches!(self, CardKind::House | CardKind::Hotel | CardKind::Shack)
    }

    pub fn valid_colors(self) -> [Option<Color>; 2] {
        match self {
            CardKind::Property(c) => [Some(c), None],
            CardKind::DualWild(a, b) => [Some(a), Some(b)],
            _ => [None, None],
        }
    }

    pub fn can_sit_on_color(self, color: Color) -> bool {
        match self {
            CardKind::Property(c) => c == color,
            CardKind::DualWild(a, b) => a == color || b == color,
            CardKind::RainbowWild => true,
            _ => false,
        }
    }

    pub fn bucket(self) -> u8 {
        match self {
            CardKind::Property(c) => c as u8,             // 0..10
            CardKind::DualWild(_, _) => 10,               // 10
            CardKind::RainbowWild => 11,                  // 11
            CardKind::Money(1) => 12,
            CardKind::Money(2) => 13,
            CardKind::Money(3) => 14,
            CardKind::Money(4) => 15,
            CardKind::Money(5) => 16,
            CardKind::Money(10) => 17,
            CardKind::Money(_) => 18, // 15M
            CardKind::DualRent(_, _) => 19,
            CardKind::WildRent => 20,
            CardKind::DualDoubleRent(_, _) => 21,
            CardKind::WildDoubleRent => 22,
            CardKind::DealBreaker => 23,
            CardKind::JustSayNo => 24,
            CardKind::PassGo => 25,
            CardKind::DebtCollector => 26,
            CardKind::ItsMyBirthday => 27,
            CardKind::SlyDeal => 28,
            CardKind::ForcedDeal => 29,
            CardKind::House => 30,
            CardKind::Hotel => 31,
            CardKind::DoubleTheRent => 32,
            CardKind::PassGoGoGo => 33,
            CardKind::GoAgain => 34,
            CardKind::Shack => 35,
            CardKind::Yoink => 36,
            CardKind::ForcedDebt => 37,
            CardKind::Heist => 38,
            CardKind::UnfairTrade => 39,
            CardKind::TaxCollector => 40,
            CardKind::MarketCrash | CardKind::SuperSlyDeal | CardKind::Repossession | CardKind::ToughLuck => 41,
        }
    }

    pub fn short_name(self) -> &'static str {
        match self {
            CardKind::Money(1) => "$1M",
            CardKind::Money(2) => "$2M",
            CardKind::Money(3) => "$3M",
            CardKind::Money(4) => "$4M",
            CardKind::Money(5) => "$5M",
            CardKind::Money(10) => "$10M",
            CardKind::Money(15) => "$15M",
            CardKind::Money(_) => "$M",
            CardKind::Property(c) => c.name(),
            CardKind::DualWild(_, _) => "DualWild",
            CardKind::RainbowWild => "RainbowWild",
            CardKind::DualRent(_, _) => "DualRent",
            CardKind::WildRent => "WildRent",
            CardKind::DualDoubleRent(_, _) => "Dual2xRent",
            CardKind::WildDoubleRent => "Wild2xRent",
            CardKind::DealBreaker => "DealBreaker",
            CardKind::JustSayNo => "JustSayNo",
            CardKind::PassGo => "PassGo",
            CardKind::DebtCollector => "DebtCollector",
            CardKind::ItsMyBirthday => "Birthday",
            CardKind::SlyDeal => "SlyDeal",
            CardKind::ForcedDeal => "ForcedDeal",
            CardKind::House => "House",
            CardKind::Hotel => "Hotel",
            CardKind::DoubleTheRent => "DoubleRent",
            CardKind::PassGoGoGo => "PassGoGoGo",
            CardKind::GoAgain => "GoAgain",
            CardKind::Shack => "Shack",
            CardKind::Yoink => "Yoink!",
            CardKind::ForcedDebt => "ForcedDebt",
            CardKind::Heist => "Heist",
            CardKind::UnfairTrade => "UnfairTrade",
            CardKind::TaxCollector => "TaxCollector",
            CardKind::MarketCrash => "MarketCrash",
            CardKind::SuperSlyDeal => "SuperSlyDeal",
            CardKind::Repossession => "Repossession",
            CardKind::ToughLuck => "ToughLuck",
        }
    }
}

pub const RENT_PAIRS: [(Color, Color); 5] = [
    (Color::Brown, Color::LightBlue),
    (Color::Pink, Color::Orange),
    (Color::Red, Color::Yellow),
    (Color::Green, Color::DarkBlue),
    (Color::Railroad, Color::Utility),
];

/// Builds the immutable card catalog for the given ruleset.
/// Classic = exactly 106 cards. NoMercy = exactly 115 playable cards.
pub fn build_catalog(ruleset: Ruleset) -> Vec<CardDef> {
    let mut cards = Vec::with_capacity(120);
    let mut push = |kind: CardKind, bank_value: u8, count: usize| {
        for _ in 0..count {
            let id = cards.len() as u16;
            cards.push(CardDef {
                id,
                kind,
                bank_value,
                canonical_bucket: kind.bucket(),
            });
        }
    };

    // 1. Standard Properties (28 cards, identical in both editions)
    for c in Color::ALL {
        push(CardKind::Property(c), c.prop_value(), c.set_size());
    }

    // 2. Property Wildcards (11 cards, identical in both editions)
    push(CardKind::DualWild(Color::LightBlue, Color::Brown), 1, 1);
    push(CardKind::DualWild(Color::LightBlue, Color::Railroad), 4, 1);
    push(CardKind::DualWild(Color::Pink, Color::Orange), 2, 2);
    push(CardKind::DualWild(Color::Red, Color::Yellow), 3, 2);
    push(CardKind::DualWild(Color::Green, Color::DarkBlue), 4, 1);
    push(CardKind::DualWild(Color::Green, Color::Railroad), 4, 1);
    push(CardKind::DualWild(Color::Railroad, Color::Utility), 2, 1);
    push(CardKind::RainbowWild, 0, 2);

    match ruleset {
        Ruleset::Classic => {
            // 3. Money (20 cards)
            push(CardKind::Money(1), 1, 6);
            push(CardKind::Money(2), 2, 5);
            push(CardKind::Money(3), 3, 3);
            push(CardKind::Money(4), 4, 3);
            push(CardKind::Money(5), 5, 2);
            push(CardKind::Money(10), 10, 1);

            // 4. Rent (13 cards: 10 dual + 3 wild)
            for (a, b) in RENT_PAIRS {
                push(CardKind::DualRent(a, b), 1, 2);
            }
            push(CardKind::WildRent, 3, 3);

            // 5. Action cards (34 cards: official 106-card Hasbro deck)
            push(CardKind::DealBreaker, 5, 2);
            push(CardKind::JustSayNo, 4, 3);
            push(CardKind::SlyDeal, 3, 3);
            push(CardKind::ForcedDeal, 3, 3);
            push(CardKind::DebtCollector, 3, 3);
            push(CardKind::ItsMyBirthday, 2, 3);
            push(CardKind::PassGo, 1, 10);
            push(CardKind::House, 3, 3);
            push(CardKind::Hotel, 4, 2);
            push(CardKind::DoubleTheRent, 1, 2);
            debug_assert_eq!(cards.len(), 106);
        }
        Ruleset::NoMercy => {
            // 3. Money (18 cards, up to $15M)
            push(CardKind::Money(1), 1, 4);
            push(CardKind::Money(2), 2, 4);
            push(CardKind::Money(3), 3, 3);
            push(CardKind::Money(4), 4, 3);
            push(CardKind::Money(5), 5, 2);
            push(CardKind::Money(10), 10, 1);
            push(CardKind::Money(15), 15, 1);

            // 4. Rent (16 cards: 5 dual, 5 dual 2x, 3 wild, 3 wild 2x)
            for (a, b) in RENT_PAIRS {
                push(CardKind::DualRent(a, b), 1, 1);
                push(CardKind::DualDoubleRent(a, b), 1, 1);
            }
            push(CardKind::WildRent, 3, 3);
            push(CardKind::WildDoubleRent, 3, 3);

            // 5. Action cards (42 cards)
            push(CardKind::DealBreaker, 3, 3);
            push(CardKind::JustSayNo, 4, 5);
            push(CardKind::PassGoGoGo, 1, 4);
            push(CardKind::GoAgain, 1, 3);
            push(CardKind::Shack, 3, 3);
            push(CardKind::Yoink, 2, 3);
            push(CardKind::ForcedDebt, 2, 3);
            push(CardKind::Heist, 4, 3);
            push(CardKind::UnfairTrade, 4, 2);
            push(CardKind::TaxCollector, 5, 2);
            push(CardKind::MarketCrash, 4, 3);
            push(CardKind::SuperSlyDeal, 3, 3);
            push(CardKind::Repossession, 5, 2);
            push(CardKind::ToughLuck, 5, 3);
            debug_assert_eq!(cards.len(), 115);
        }
    }

    cards
}
