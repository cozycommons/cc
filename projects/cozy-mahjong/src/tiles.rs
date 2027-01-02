//! Tile codes and names. See RULES_SPEC.md section 1.

pub const KINDS: usize = 34;
pub const ALL_KINDS: usize = 42;
pub const EAST: u8 = 27;
pub const RED: u8 = 31;
pub const FIRST_BONUS: u8 = 34;
pub const NONE: u8 = 255;

pub type Counts = [u8; KINDS];

#[inline]
pub fn is_honor(t: u8) -> bool {
    (27..34).contains(&t)
}

/// 0 Characters, 1 Dots, 2 Bamboo, 3 honors.
#[inline]
pub fn suit(t: u8) -> usize {
    (t / 9) as usize
}

/// 0-8 inside a suit.
#[inline]
pub fn rank(t: u8) -> u8 {
    t % 9
}

#[inline]
pub fn is_terminal(t: u8) -> bool {
    t < 27 && (rank(t) == 0 || rank(t) == 8)
}

#[inline]
pub fn is_orphan(t: u8) -> bool {
    is_honor(t) || is_terminal(t)
}

/// Seat number 0-3 printed on a bonus tile.
#[inline]
pub fn bonus_seat(t: u8) -> u8 {
    (t - FIRST_BONUS) % 4
}

const DIGITS_ZH: [&str; 9] = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];
const DIGITS_JYUT: [&str; 9] = ["jat1", "ji6", "saam1", "sei3", "ng5", "luk6", "cat1", "baat3", "gau2"];
pub const SUIT_EN: [&str; 3] = ["Characters", "Dots", "Bamboo"];
pub const SUIT_ZH: [&str; 3] = ["萬", "筒", "索"];
const SUIT_JYUT: [&str; 3] = ["maan6", "tung4", "sok3"];
const HONOR_EN: [&str; 7] =
    ["East Wind", "South Wind", "West Wind", "North Wind", "Red Dragon", "Green Dragon", "White Dragon"];
const HONOR_ZH: [&str; 7] = ["東", "南", "西", "北", "中", "發", "白"];
const HONOR_JYUT: [&str; 7] =
    ["dung1 fung1", "naam4 fung1", "sai1 fung1", "bak1 fung1", "hung4 zung1", "faat3 coi4", "baak6 baan2"];
const BONUS_EN: [&str; 8] = ["Spring", "Summer", "Autumn", "Winter", "Plum", "Orchid", "Chrysanthemum", "Bamboo Flower"];
const BONUS_ZH: [&str; 8] = ["春", "夏", "秋", "冬", "梅", "蘭", "菊", "竹"];
const BONUS_JYUT: [&str; 8] = ["ceon1", "haa6", "cau1", "dung1", "mui4", "laan4", "guk1", "zuk1"];
pub const WIND_EN: [&str; 4] = ["East", "South", "West", "North"];
pub const WIND_ZH: [&str; 4] = ["東", "南", "西", "北"];

pub fn name_en(t: u8) -> String {
    match t {
        0..=26 => format!("{} {}", rank(t) + 1, SUIT_EN[suit(t)]),
        27..=33 => HONOR_EN[t as usize - 27].into(),
        34..=41 => BONUS_EN[t as usize - 34].into(),
        _ => "tile".into(),
    }
}

pub fn name_zh(t: u8) -> String {
    match t {
        0..=26 => format!("{}{}", DIGITS_ZH[rank(t) as usize], SUIT_ZH[suit(t)]),
        27..=33 => HONOR_ZH[t as usize - 27].into(),
        34..=41 => BONUS_ZH[t as usize - 34].into(),
        _ => String::new(),
    }
}

pub fn name_jyut(t: u8) -> String {
    match t {
        0..=26 => format!("{} {}", DIGITS_JYUT[rank(t) as usize], SUIT_JYUT[suit(t)]),
        27..=33 => HONOR_JYUT[t as usize - 27].into(),
        34..=41 => BONUS_JYUT[t as usize - 34].into(),
        _ => String::new(),
    }
}

/// Reads a compact hand such as `123m 456p 789s EEE RR`. Letters: m Characters, p Dots, s Bamboo,
/// E S W N winds, R G B dragons (B is the white dragon).
pub fn parse(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let mut digits: Vec<u8> = Vec::new();
    for c in text.chars() {
        match c {
            '1'..='9' => digits.push(c as u8 - b'1'),
            'm' | 'p' | 's' => {
                let base = match c {
                    'm' => 0,
                    'p' => 9,
                    _ => 18,
                };
                out.extend(digits.drain(..).map(|d| base + d));
            }
            ' ' => {}
            _ => {
                let at = "ESWNRGB".find(c).unwrap_or_else(|| panic!("bad tile letter {c}"));
                out.push(27 + at as u8);
            }
        }
    }
    assert!(digits.is_empty(), "digits without a suit in {text}");
    out
}

pub fn counts(tiles: &[u8]) -> Counts {
    let mut c = [0; KINDS];
    for &t in tiles {
        c[t as usize] += 1;
    }
    c
}
