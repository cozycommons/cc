//! The computer players. Tier 4 uses the network when one is loaded, and plays like tier 3 without it.

use crate::net::Net;
use crate::plan::*;
use crate::rng::Rng;
use crate::rollout;
use crate::score::*;
use crate::shape::Shape;
use crate::state::*;
use crate::tiles::*;
use std::sync::OnceLock;

pub const TIERS: [&str; 5] = ["Beginner", "Casual", "Intermediate", "Tactical", "Neural AI"];

/// Measured with `mj-arena ladder`, Classic and Casual. Beginner is 1000 by definition.
pub const RATINGS: [[u16; 5]; 2] = [[1000, 1388, 1518, 1577, 1577], [1000, 1074, 1170, 1218, 1218]];

/// Lets playouts settle it between the planner's favorites.
pub fn choose_by_search(h: &Hand, worlds: usize, most: usize, rng: &mut Rng) -> Action {
    let legal = h.legal();
    if let Some(only) = obvious(&legal) {
        return only;
    }
    rollout::search(h, &shortlist(h, &legal, most), worlds, rng)[0].action
}

/// The only legal action, or a win: nobody passes one up.
pub fn obvious(legal: &[Action]) -> Option<Action> {
    if legal.len() == 1 { Some(legal[0]) } else { legal.iter().copied().find(|&a| is_win(a)) }
}

pub fn is_win(action: Action) -> bool {
    matches!(action, SELF_DRAW | WIN)
}

/// The legal actions without the discards that the tier 3 planner ranks below its first `most`.
pub fn shortlist(h: &Hand, legal: &[Action], most: usize) -> Vec<Action> {
    if h.phase != Phase::Turn {
        return legal.to_vec();
    }
    let seat = h.to_move();
    let ranked = rank_discards(h, seat, &h.hands[seat], h.melds(seat), &style(3));
    let weak: Vec<Action> = ranked.iter().skip(most).map(|c| c.action).collect();
    legal.iter().copied().filter(|a| !weak.contains(a)).collect()
}

/// How a bot weighs its options.
#[derive(Clone, Copy)]
pub struct Style {
    /// Aim for hands that meet the faan minimum and weigh their value. Otherwise only count steps.
    pub plans: bool,
    /// Count the tiles that improve the hand.
    pub counts_tiles: bool,
    /// Weigh the danger of discards.
    pub defends: bool,
    /// How often to play a random discard.
    pub slips: f32,
    /// Overrides the tuned planner.
    pub brain: Option<&'static Brain>,
}

impl Style {
    fn brain(&self, h: &Hand) -> &'static Brain {
        self.brain.unwrap_or_else(|| brain(&h.rules))
    }
}

pub fn style(tier: usize) -> Style {
    let full = Style { plans: true, counts_tiles: true, defends: true, slips: 0.0, brain: None };
    match tier {
        0 => Style { plans: false, counts_tiles: false, defends: false, slips: 0.25, ..full },
        1 => Style { counts_tiles: false, defends: false, slips: 0.15, ..full },
        2 => Style { defends: false, slips: 0.06, ..full },
        _ => full,
    }
}

static MODEL: OnceLock<Net> = OnceLock::new();

/// Plays as one of `TIERS`.
pub fn play(h: &Hand, tier: usize, rng: &mut Rng) -> Action {
    match MODEL.get() {
        Some(net) if tier == 4 => net.choose(h),
        _ => choose(h, &style(tier), rng),
    }
}

pub fn model_loaded() -> bool {
    MODEL.get().is_some()
}

/// The first network stays for the life of the program.
pub fn load_model(bytes: &[u8]) -> Result<(), String> {
    let net = Net::parse(bytes)?;
    MODEL.set(net).map_err(|_| "a network is already loaded".into())
}

/// The fast player used inside playouts.
pub const QUICK: Style = Style { plans: true, counts_tiles: false, defends: true, slips: 0.0, brain: None };

pub fn choose(h: &Hand, style: &Style, rng: &mut Rng) -> Action {
    let legal = h.legal();
    if let Some(only) = obvious(&legal) {
        return only;
    }
    if h.phase == Phase::Turn && style.slips > 0.0 && rng.next_f32() < style.slips {
        let discards: Vec<Action> = legal.iter().copied().filter(|&a| a < CONCEALED_KONG).collect();
        return discards[rng.gen_range(discards.len())];
    }
    favorite(&legal, &rate(h, &legal, style))
}

/// The action with the highest value. Ties go to passing, then to a kong.
pub fn favorite(legal: &[Action], values: &[f32]) -> Action {
    let order = |a: Action| (a == PASS, a);
    let best = (0..legal.len()).max_by(|&i, &j| values[i].total_cmp(&values[j]).then(order(legal[i]).cmp(&order(legal[j]))));
    legal[best.expect("a legal action")]
}

/// What a planner thinks each legal action is worth, in its own units. Wins are infinitely good.
pub fn rate(h: &Hand, legal: &[Action], style: &Style) -> Vec<f32> {
    let seat = h.to_move();
    let mut out = vec![f32::INFINITY; legal.len()];
    if h.phase == Phase::Turn {
        for c in rank_discards(h, seat, &h.hands[seat], h.melds(seat), style) {
            if let Some(i) = legal.iter().position(|&a| a == c.action) {
                out[i] = c.value;
            }
        }
        for (i, &a) in legal.iter().enumerate().filter(|(_, &a)| a >= CONCEALED_KONG && !is_win(a)) {
            out[i] = if a == FLOWER_WIN { FLOWERS_WORTH } else { worth_after_own_kong(h, seat, a, style) };
        }
    } else {
        let calm = Style { defends: false, ..*style };
        for (i, &a) in legal.iter().enumerate().filter(|(_, &a)| !is_win(a)) {
            out[i] = worth_after(h, seat, a, &calm);
            if a == PASS && style.plans {
                out[i] *= style.brain(h).claim_at();
            }
        }
    }
    out
}

/// Planner value a hand must promise before seven flowers are worth playing on with.
const FLOWERS_WORTH: f32 = 20.0;

/// Small preference for keeping tiles that connect, used to order equal discards.
fn links(hand: &Counts, unseen: &Counts, t: u8) -> f32 {
    let t = t as usize;
    let mut n = 3.0 * (hand[t] - 1) as f32 + 0.1 * unseen[t] as f32;
    if t < 27 {
        let r = t % 9;
        for (d, w) in [(1, 2.0), (2, 1.0)] {
            if r >= d {
                n += w * f32::from(hand[t - d].min(2)) + 0.05 * w;
            }
            if r + d < 9 {
                n += w * f32::from(hand[t + d].min(2)) + 0.05 * w;
            }
        }
    }
    n
}

#[derive(Clone, Copy)]
pub struct Choice {
    pub action: Action,
    pub value: f32,
}

fn plain_value(o: &Outlook, hand: &Counts, shape: &Shape) -> f32 {
    let mut d = shape.distance(o.need);
    if o.need == 4 && o.rules.seven_pairs {
        d = d.min(crate::shape::seven_pairs(hand));
    }
    10.0 - d as f32
}

pub fn best_discard(h: &Hand, seat: usize, hand: &Counts, melds: &[Meld], style: &Style) -> Choice {
    let all = rank_discards(h, seat, hand, melds, style);
    all.into_iter().reduce(|a, b| if b.value > a.value { b } else { a }).expect("a tile to discard")
}

/// Discards from a hand that holds one tile too many, each with the value of what is left. Sorted best first when the
/// style counts tiles.
pub fn rank_discards(h: &Hand, seat: usize, hand: &Counts, melds: &[Meld], style: &Style) -> Vec<Choice> {
    let o = Outlook::with(h, seat, melds, h.unseen(seat), style.brain(h));
    let full = Shape::new(hand);
    let mut routes = o.routes(hand);
    if !style.counts_tiles && style.plans {
        // Playouts keep only the routes that look best before the discard.
        let mut rated: Vec<(f32, Route)> =
            routes.iter().map(|r| (o.worth(r, o.distance(r, &full, hand)), *r)).collect();
        rated.sort_by(|a, b| b.0.total_cmp(&a.0));
        routes = rated.into_iter().take(4).map(|(_, r)| r).collect();
    }
    let reads: Vec<Read> = if style.defends {
        (0..4).filter(|&s| s != seat).map(|s| read_opponent(h, s)).collect()
    } else {
        Vec::new()
    };
    let mut options: Vec<(Choice, Reading)> = Vec::with_capacity(14);
    let mut left = *hand;
    for t in 0..KINDS as u8 {
        if hand[t as usize] == 0 {
            continue;
        }
        left[t as usize] -= 1;
        let mut shape = full;
        shape.update(&left, t);
        let reading = read(&o, &routes, &left, &shape);
        let mut value = if style.plans { reading.value } else { plain_value(&o, &left, &shape) };
        if style.plans && !style.counts_tiles && reading.distance == 1 {
            // Even the fast player knows a good wait from a bad one.
            let helpful = total(&improving(&o, &reading.route, &left, &shape));
            value += o.worth_with(&reading.route, 1, helpful) - o.worth(&reading.route, 1);
        }
        let scale = if style.plans { value.max(0.02) * 0.004 } else { 0.01 };
        value -= scale * links(hand, &o.unseen, t);
        // A hand that will not win still pays for what it throws.
        let risk: f32 = reads.iter().map(|r| danger(r, &o.unseen, t) * r.loss).sum();
        value -= style.brain(h).fear() * risk;
        options.push((Choice { action: t, value }, reading));
        left[t as usize] += 1;
    }
    if style.counts_tiles {
        options.sort_by(|a, b| b.0.value.total_cmp(&a.0.value));
        let n = options.len().min(6);
        for (option, reading) in &mut options[..n] {
            left[option.action as usize] -= 1;
            let mut shape = full;
            shape.update(&left, option.action);
            option.value += read_closely(&o, &routes, &left, &shape).value - reading.value;
            left[option.action as usize] += 1;
        }
        options[..n].sort_by(|a, b| b.0.value.total_cmp(&a.0.value));
        // The rest only had a rough look, which flatters. They stay behind.
        let limit = options[n - 1].0.value;
        options[n..].iter_mut().for_each(|o| o.0.value = o.0.value.min(limit - 1e-4));
    }
    options.into_iter().map(|(o, _)| o).collect()
}

fn worth_after_own_kong(h: &Hand, seat: usize, action: Action, style: &Style) -> f32 {
    let mut after = h.hands[seat];
    let mut melds = h.melds(seat).to_vec();
    if action < ADDED_KONG {
        let t = action - CONCEALED_KONG;
        after[t as usize] = 0;
        melds.push(Meld { kind: MeldKind::ConcealedKong, tile: t, claimed: NONE, from: NONE });
    } else {
        after[(action - ADDED_KONG) as usize] -= 1;
    }
    // The replacement tile is a free draw.
    value_of(h, seat, &after, &melds, style) * 1.02
}

/// The value of a hand waiting for its next tile.
fn value_of(h: &Hand, seat: usize, hand: &Counts, melds: &[Meld], style: &Style) -> f32 {
    let o = Outlook::with(h, seat, melds, h.unseen(seat), style.brain(h));
    let shape = Shape::new(hand);
    if !style.plans {
        return plain_value(&o, hand, &shape);
    }
    let routes = o.routes(hand);
    if style.counts_tiles { read_closely(&o, &routes, hand, &shape).value } else { read(&o, &routes, hand, &shape).value }
}

/// Concealed tiles and the meld after a claim.
pub fn after_claim(h: &Hand, seat: usize, action: Action) -> (Counts, Meld) {
    let t = h.offer;
    let mut hand = h.hands[seat];
    let meld = |kind, tile| Meld { kind, tile, claimed: t, from: h.turn };
    match action {
        PONG => {
            hand[t as usize] -= 2;
            (hand, meld(MeldKind::Pong, t))
        }
        KONG => {
            hand[t as usize] -= 3;
            (hand, meld(MeldKind::Kong, t))
        }
        _ => {
            let low = t - (action - CHOW_LOW);
            (low..low + 3).filter(|&k| k != t).for_each(|k| hand[k as usize] -= 1);
            (hand, meld(MeldKind::Chow, low))
        }
    }
}

/// What the tier 3 planner thinks the hand is worth after a claim, or after passing.
pub fn claim_worth(h: &Hand, seat: usize, action: Action) -> f32 {
    worth_after(h, seat, action, &Style { defends: false, ..style(3) })
}

fn worth_after(h: &Hand, seat: usize, action: Action, calm: &Style) -> f32 {
    if !(PONG..=CHOW_HIGH).contains(&action) {
        return value_of(h, seat, &h.hands[seat], h.melds(seat), calm);
    }
    let (hand, meld) = after_claim(h, seat, action);
    let mut melds = h.melds(seat).to_vec();
    melds.push(meld);
    if action == KONG {
        value_of(h, seat, &hand, &melds, calm)
    } else {
        best_discard(h, seat, &hand, &melds, calm).value
    }
}
