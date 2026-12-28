//! Plain-English coaching on top of `DealFishBot::rate`: graded top moves, a read on each opponent's
//! hand, and the reason behind every move.
//!
//! Everything here is worked out from the table, the deciding player's own hand and public memory.
//! The advice quotes findings from `STRATEGY_GUIDE.md`.

use crate::apex::{attack_targets, ApexBot, Phase};
use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::describe::{card_display_name, card_for_hand_slot, describe_action, describe_effect};
use crate::features::{encode_action, ACT_DIM};
use crate::json::{json_f64, json_str};
use crate::search_pro::Belief;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, PlayerState};
use crate::suphx::{is_steal, is_wild, BELIEF_PER_OPP};
use crate::suphx_net::{from_logit, Concept, Probe, Rating, SuphxEval};

mod advice;
mod notes;

pub use notes::{bot_note, BotNote};

const TOP_MOVES: usize = 4;
/// A driver that moves the odds by less than this is noise.
const DRIVER_FLOOR: f64 = 0.01;
/// Gap between the network's Just Say No read and card counting that is worth a remark.
const READ_GAP: f64 = 0.08;

// ---------------------------------------------------------------------------
// Grades
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Grade {
    Best,
    Good,
    Inaccuracy,
    Mistake,
    Blunder,
}

impl Grade {
    pub const ALL: [Grade; 5] = [Grade::Best, Grade::Good, Grade::Inaccuracy, Grade::Mistake, Grade::Blunder];

    /// `delta_wp` is the played move's win odds minus the best move's, so never above zero.
    pub fn of(delta_wp: f64) -> Self {
        match delta_wp {
            d if d >= -0.01 => Grade::Best,
            d if d >= -0.03 => Grade::Good,
            d if d >= -0.06 => Grade::Inaccuracy,
            d if d >= -0.12 => Grade::Mistake,
            _ => Grade::Blunder,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Grade::Best => "Best",
            Grade::Good => "Good",
            Grade::Inaccuracy => "Inaccuracy",
            Grade::Mistake => "Mistake",
            Grade::Blunder => "Blunder",
        }
    }
}

/// Accuracy in percent from the average win odds lost per move, on the curve chess sites use.
pub fn accuracy_pct(mean_loss: f64) -> f64 {
    (103.1668 * (-0.04354 * 100.0 * mean_loss.max(0.0)).exp() - 3.1668).clamp(0.0, 100.0)
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

/// Puts player names and spaced color names into text written for seats and color ids.
pub fn humanize(text: &str, names: &[String]) -> String {
    let mut out = text.replace("DarkBlue", "Dark Blue").replace("LightBlue", "Light Blue");
    for (seat, name) in names.iter().enumerate().skip(1) {
        out = out.replace(&format!("Seat {seat}"), name).replace(&format!("seat {seat}"), name);
    }
    out
}

pub fn action_label(state: &GameState, action: Action, names: &[String]) -> String {
    humanize(&describe_action(state, action).label, names)
}

pub fn color_name(c: Color) -> &'static str {
    match c {
        Color::LightBlue => "Light Blue",
        Color::DarkBlue => "Dark Blue",
        _ => c.name(),
    }
}

fn pct(p: f64) -> String {
    match p {
        p if p > 0.0 && p < 0.01 => "under 1%".into(),
        p if p < 1.0 && p > 0.99 => "over 99%".into(),
        _ => format!("{:.0}%", p * 100.0),
    }
}

fn ordinal(n: u8) -> &'static str {
    match n {
        1 => "first",
        2 => "second",
        _ => "third",
    }
}

fn join(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => one.to_string(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

// ---------------------------------------------------------------------------
// Opponent radar
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct OpponentRead {
    pub seat: usize,
    pub hand_count: usize,
    pub jsn: f64,
    /// The same odds from card counting alone.
    pub jsn_counting: f64,
    pub two_plus_jsn: f64,
    pub deal_breaker: f64,
    pub steal_bomb: f64,
    pub tempo_bomb: f64,
    pub wild: f64,
    pub top_colors: Vec<(Color, f64)>,
    pub cues: Vec<String>,
}

/// P(at least one of `copies` cards is in a random `hand` out of `total`).
fn hypergeometric(total: usize, copies: usize, hand: usize) -> f64 {
    let others = total.saturating_sub(copies);
    let none: f64 = (0..hand.min(total)).map(|i| others.saturating_sub(i) as f64 / (total - i) as f64).product();
    1.0 - none
}

fn odds(p: f64) -> f64 {
    let p = p.clamp(1e-4, 1.0 - 1e-4);
    p / (1.0 - p)
}

/// Joins the network's read, which never saw public memory, with what public memory changes.
/// `informed` and `plain` are the same card count with and without that memory.
fn with_memory(net: Option<f64>, informed: f64, plain: f64) -> f64 {
    match net {
        Some(_) if informed <= 0.0 || informed >= 1.0 => informed,
        Some(p) => {
            let o = odds(p) * odds(informed) / odds(plain);
            o / (1.0 + o)
        }
        None => informed,
    }
}

fn is_tempo(kind: CardKind) -> bool {
    matches!(kind, CardKind::ToughLuck | CardKind::PassGo | CardKind::PassGoGoGo | CardKind::GoAgain)
}

/// What `me` can tell about each opponent's hand, clockwise.
pub fn opponent_radar(state: &GameState, me: usize, eval: Option<&SuphxEval>) -> Vec<OpponentRead> {
    let cat = &state.catalog;
    let kind = |id: u16| cat[id as usize].kind;
    let belief = Belief::with_memory(state, me, true);
    let plain = Belief::with_memory(state, me, false);
    let memory = &state.public_memory;
    (0..state.num_players - 1)
        .map(|slot| {
            let seat = (me + 1 + slot) % state.num_players;
            let ps = &state.players[seat];
            let known = &belief.known_hands[seat];
            let unknown = ps.hand.len().saturating_sub(known.len());
            let net = |i: usize| eval.map(|e| e.belief_probs[slot * BELIEF_PER_OPP + i] as f64);
            let read = |i: usize, category: CardCategory, keep: &dyn Fn(CardKind) -> bool| {
                let count = |ids: &[u16]| ids.iter().filter(|&&id| keep(kind(id))).count();
                let slots = match memory.draws_since_empty_category[seat][category as usize] {
                    Some(drawn) => unknown.min(drawn as usize),
                    None => unknown,
                };
                let informed = if count(known) > 0 {
                    1.0
                } else {
                    hypergeometric(belief.unseen.len(), count(&belief.unseen), slots)
                };
                let counted = hypergeometric(plain.unseen.len(), count(&plain.unseen), ps.hand.len());
                with_memory(net(i), informed, counted)
            };
            let at_least_two = |b: &Belief| b.jsn[seat][2] + b.jsn[seat][3];
            let jsn = with_memory(net(0), belief.p_has_jsn(seat), plain.p_has_jsn(seat));
            let mut colors: Vec<(Color, f64)> = Color::ALL
                .into_iter()
                .map(|c| (c, read(6 + c.idx(), CardCategory::Property, &|k| k.can_sit_on_color(c))))
                .collect();
            colors.sort_by(|a, b| b.1.total_cmp(&a.1));
            colors.truncate(3);
            let mut out = OpponentRead {
                seat,
                hand_count: ps.hand.len(),
                jsn,
                jsn_counting: hypergeometric(plain.unseen.len(), plain.threats.just_say_no, ps.hand.len()),
                two_plus_jsn: with_memory(net(1), at_least_two(&belief), at_least_two(&plain)).min(jsn),
                deal_breaker: read(2, CardCategory::Action, &|k| k == CardKind::DealBreaker),
                steal_bomb: read(3, CardCategory::Action, &is_steal),
                tempo_bomb: read(4, CardCategory::Action, &is_tempo),
                wild: read(5, CardCategory::Property, &is_wild),
                top_colors: colors,
                cues: Vec::new(),
            };
            out.cues = cues(state, me, &out, known, eval.is_some(), plain.threats.just_say_no);
            out
        })
        .collect()
}

fn cues(state: &GameState, me: usize, read: &OpponentRead, known: &[u16], neural: bool, unseen_jsn: usize) -> Vec<String> {
    let cat = &state.catalog;
    let ps = &state.players[read.seat];
    let memory = &state.public_memory;
    let mut out = Vec::new();
    if !known.is_empty() {
        let names: Vec<String> = known.iter().map(|&id| card_display_name(cat[id as usize].kind)).collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        out.push(format!("Known card in hand from Tough Luck: {}", join(&names)));
    }
    if unseen_jsn == 0 && read.hand_count > 0 {
        out.push("Every Just Say No is accounted for, so nothing can be blocked".into());
    } else if let Some(drawn) = memory.draws_since_no_jsn[read.seat] {
        let since = match drawn {
            0 => "no cards drawn since".to_string(),
            1 => "1 card drawn since".to_string(),
            n => format!("{n} cards drawn since"),
        };
        out.push(if memory.hard_no_jsn[read.seat] {
            format!("Tough Luck stripped every Action card, {since}")
        } else {
            format!("Let a big attack through earlier, so Just Say No is less likely ({since})")
        });
    }
    let gap = read.jsn - read.jsn_counting;
    if neural && gap.abs() >= READ_GAP {
        let (side, meaning) =
            if gap > 0.0 { ("above", "likely holding defense") } else { ("below", "likely without a shield") };
        out.push(format!("Neural JSN read {:+.0}% {side} raw card counting, {meaning}", gap * 100.0));
    }
    let sets = ps.complete_sets_count(cat);
    if sets >= 2 {
        out.push("Two full sets down, one more wins".into());
    }
    if let Some(c) = one_short(ps, state) {
        out.push(format!("One card from finishing {}", color_name(c)));
    }
    let owed_to_me = ps.debt_owed_to.iter().filter(|&&c| c as usize == me).count();
    if owed_to_me > 0 {
        out.push("Owes you a Debt Chip and must hand you a card next turn".into());
    }
    match read.hand_count {
        0 => out.push("Empty hand: draws 5 cards next turn".into()),
        n if n >= 7 => out.push(format!("Holding {n} cards, probably saving up for one big turn")),
        _ => {}
    }
    out.truncate(4);
    out
}

pub(crate) fn empties_hand(s: &GameState, a: Action) -> bool {
    if !matches!(s.decision, PendingDecision::MainTurn) || crate::apex::action_kind(s, a).is_none() {
        return false;
    }
    let spent = match a {
        Action::PlayPassGo { .. } | Action::PlayToughLuck { .. } => return false,
        Action::PlayRent { double_count, .. } => 1 + double_count as usize,
        _ => 1,
    };
    s.players[s.decision_player()].hand.len() == spent
}

/// The most valuable group one card short of a full set.
fn one_short(ps: &PlayerState, state: &GameState) -> Option<Color> {
    Color::ALL
        .into_iter()
        .filter(|&c| ps.sets[c.idx()].len() + 1 == c.set_size() && ps.has_non_rainbow_in(c, &state.catalog))
        .max_by_key(|c| c.base_rent(c.set_size()))
}

/// What the rules let a creditor do with a card that settles a Debt Chip.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gift {
    pub must_bank: bool,
    pub hits_you: bool,
    pub hits_rival: bool,
    pub finishes_set: bool,
}

impl Gift {
    /// `None` unless `action` settles a debt.
    pub fn of(state: &GameState, action: Action) -> Option<Self> {
        let Action::SettleDebt { hand_idx, debt_idx } = action else { return None };
        let me = state.decision_player();
        let creditor = state.players[me].debt_owed_to[debt_idx as usize] as usize;
        let (after, plays) = state.gift_plays(me, creditor, state.players[me].hand[hand_idx as usize]);
        let hits = |seat: usize| plays.iter().any(|&a| attack_targets(&after, a)[seat]);
        let sets = |s: &GameState| s.players[creditor].complete_sets_count(&s.catalog);
        let finishes = |&a: &Action| {
            let mut next = after.clone();
            matches!(a, Action::PlayProperty { .. }) && {
                next.step(a);
                sets(&next) > sets(&after)
            }
        };
        Some(Self {
            must_bank: plays.iter().all(|a| matches!(a, Action::BankCard { .. })),
            hits_you: hits(me),
            hits_rival: (0..state.num_players).any(|seat| seat != me && seat != creditor && hits(seat)),
            finishes_set: plays.iter().any(finishes),
        })
    }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct Driver {
    pub factor: &'static str,
    pub impact_wp: f64,
}

#[derive(Clone, Debug)]
pub struct MoveLine {
    pub action_idx: usize,
    pub label: String,
    pub win_prob: f64,
    pub delta_wp: f64,
    pub neural_prob: Option<f64>,
    pub grade: Grade,
    pub why: String,
    pub risk_level: &'static str,
    pub risk_tags: Vec<&'static str>,
    pub if_blocked_wp: Option<f64>,
    pub drivers: Vec<Driver>,
    pub tag: &'static str,
    /// The rest of the turn, starting with this move. Only for the best move, like `contrast`.
    pub plan: Vec<String>,
    /// Why the runner-up is worse.
    pub contrast: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CoachReport {
    pub source: &'static str,
    pub win_prob: f64,
    pub danger: &'static str,
    pub top_moves: Vec<MoveLine>,
    /// Win odds lost by each legal move, or `None` if it was not looked at closely.
    pub move_deltas: Vec<Option<f64>>,
    pub opponent_radar: Vec<OpponentRead>,
    pub tip: String,
}

impl CoachReport {
    pub fn new(state: &GameState, legal: &[Action], rating: &Rating, names: &[String]) -> Self {
        let me = state.decision_player();
        let radar = opponent_radar(state, me, rating.eval.as_ref());
        let coach = Coach { state, me, names, radar: &radar, rating, legal };

        let mut order: Vec<usize> =
            (0..legal.len()).filter(|&i| rating.twin[i] == i && rating.deep[i] && i != rating.best).collect();
        order.sort_by(|&a, &b| rating.move_wp[b].total_cmp(&rating.move_wp[a]));
        let mut top_moves: Vec<MoveLine> = Vec::with_capacity(TOP_MOVES);
        for i in std::iter::once(rating.best).filter(|&i| i < legal.len()).chain(order) {
            let label = action_label(state, legal[i], names);
            if top_moves.len() == TOP_MOVES {
                break;
            }
            if top_moves.iter().all(|m| m.label != label) {
                let delta_wp = rating.move_wp[i] - rating.win_prob;
                let (risk_level, risk_tags, if_blocked_wp) = coach.risks(i);
                top_moves.push(MoveLine {
                    action_idx: i,
                    label,
                    win_prob: rating.move_wp[i],
                    delta_wp,
                    neural_prob: rating.neural_prob.as_ref().map(|p| p[i]).filter(|&p| p > 0.0),
                    grade: Grade::of(delta_wp),
                    why: coach.why(i),
                    risk_level,
                    risk_tags,
                    if_blocked_wp,
                    drivers: Vec::new(),
                    tag: coach.tag(i),
                    plan: Vec::new(),
                    contrast: None,
                });
            }
        }
        coach.attribute(&mut top_moves);
        let contrast = coach.contrast(&top_moves);
        if let Some(best) = top_moves.first_mut() {
            (best.plan, best.contrast) = (coach.plan(best.action_idx), contrast);
        }
        let delta = |&t: &usize| rating.deep[t].then(|| rating.move_wp[t] - rating.win_prob);
        let move_deltas = rating.twin.iter().map(delta).collect();
        let danger = coach.danger();
        let tip = coach.tip(danger);
        Self {
            source: rating.source.name(),
            win_prob: rating.win_prob,
            danger,
            top_moves,
            move_deltas,
            opponent_radar: radar,
            tip,
        }
    }

    pub fn to_json(&self, names: &[String]) -> String {
        let deltas: Vec<String> = self.move_deltas.iter().map(|d| d.map_or("null".into(), json_f64)).collect();
        format!(
            r#"{{"source":{},"win_prob":{},"danger":{},"top_moves":{},"move_deltas":[{}],"opponent_radar":{},"tip":{}}}"#,
            json_str(self.source),
            json_f64(self.win_prob),
            json_str(self.danger),
            top_moves_json(&self.top_moves),
            deltas.join(","),
            radar_json(&self.opponent_radar, names),
            json_str(&self.tip)
        )
    }
}

pub fn top_moves_json(moves: &[MoveLine]) -> String {
    let rows: Vec<String> = moves
        .iter()
        .map(|m| {
            let tags = m.risk_tags.iter().map(|t| json_str(t)).collect::<Vec<_>>().join(",");
            let drivers = m.drivers.iter().map(|d| {
                let polarity = if d.impact_wp < 0.0 { "risk" } else { "pro" };
                format!(r#"{{"factor":{},"impact_wp":{},"polarity":"{polarity}"}}"#,
                    json_str(d.factor), json_f64(d.impact_wp))
            }).collect::<Vec<_>>().join(",");
            let plan = m.plan.iter().map(|step| json_str(step)).collect::<Vec<_>>().join(",");
            format!(
                r#"{{"action_idx":{},"label":{},"win_prob":{},"delta_wp":{},"neural_prob":{},"grade":{},"why":{},"risk_level":{},"risk_tags":[{tags}],"if_blocked_wp":{},"drivers":[{drivers}],"tag":{},"plan":[{plan}],"contrast":{}}}"#,
                m.action_idx,
                json_str(&m.label),
                json_f64(m.win_prob),
                json_f64(m.delta_wp),
                m.neural_prob.map_or("null".into(), json_f64),
                json_str(m.grade.name()),
                json_str(&m.why),
                json_str(m.risk_level),
                m.if_blocked_wp.map_or("null".into(), json_f64),
                json_str(m.tag),
                m.contrast.as_deref().map_or("null".into(), json_str)
            )
        })
        .collect();
    format!("[{}]", rows.join(","))
}

pub fn radar_json(radar: &[OpponentRead], names: &[String]) -> String {
    let rows: Vec<String> = radar
        .iter()
        .map(|o| {
            let colors: Vec<String> = o
                .top_colors
                .iter()
                .map(|(c, p)| format!(r#"{{"color":{},"prob":{}}}"#, json_str(c.name()), json_f64(*p)))
                .collect();
            let cues: Vec<String> = o.cues.iter().map(|c| json_str(c)).collect();
            format!(
                r#"{{"seat":{},"name":{},"hand_count":{},"jsn":{},"jsn_counting":{},"two_plus_jsn":{},"deal_breaker":{},"steal_bomb":{},"tempo_bomb":{},"wild":{},"top_colors":[{}],"cues":[{}]}}"#,
                o.seat,
                json_str(&names[o.seat]),
                o.hand_count,
                json_f64(o.jsn),
                json_f64(o.jsn_counting),
                json_f64(o.two_plus_jsn),
                json_f64(o.deal_breaker),
                json_f64(o.steal_bomb),
                json_f64(o.tempo_bomb),
                json_f64(o.wild),
                colors.join(","),
                cues.join(",")
            )
        })
        .collect();
    format!("[{}]", rows.join(","))
}

/// Why the played move got its grade, against the best one.
pub fn verdict(state: &GameState, legal: &[Action], rating: &Rating, played: usize, names: &[String]) -> String {
    if legal.len() == 1 {
        return "The only legal move.".into();
    }
    let me = state.decision_player();
    let radar = opponent_radar(state, me, rating.eval.as_ref());
    let coach = Coach { state, me, names, radar: &radar, rating, legal };
    let lost = rating.win_prob - rating.move_wp[played];
    if rating.twin[played] == rating.twin[rating.best] {
        return coach.why(rating.best);
    }
    let best = action_label(state, legal[rating.best], names);
    if Grade::of(-lost) == Grade::Best {
        return format!("As good as {best}. {}", coach.why(played));
    }
    let points = (100.0 * lost).round();
    let s = if points == 1.0 { "" } else { "s" };
    format!("{best} was better by {points:.0} point{s} of win odds. {}", coach.why(rating.best))
}

// ---------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------

struct Coach<'a> {
    state: &'a GameState,
    me: usize,
    names: &'a [String],
    radar: &'a [OpponentRead],
    rating: &'a Rating,
    legal: &'a [Action],
}

impl Coach<'_> {
    fn no_mercy(&self) -> bool {
        self.state.ruleset == Ruleset::NoMercy
    }

    fn mine(&self) -> &PlayerState {
        &self.state.players[self.me]
    }

    fn sets_of(&self, seat: usize) -> u8 {
        self.state.players[seat].complete_sets_count(&self.state.catalog)
    }

    fn name(&self, seat: usize) -> &str {
        &self.names[seat]
    }

    fn read(&self, seat: usize) -> &OpponentRead {
        self.radar.iter().find(|r| r.seat == seat).expect("an opponent seat")
    }

    fn any(&self, of: fn(&OpponentRead) -> f64) -> f64 {
        1.0 - self.radar.iter().map(|r| 1.0 - of(r)).product::<f64>()
    }

    fn holds(&self, kind: CardKind) -> usize {
        self.mine().hand.iter().filter(|&&id| self.state.catalog[id as usize].kind == kind).count()
    }

    fn opponents(&self) -> Vec<usize> {
        self.radar.iter().map(|r| r.seat).collect()
    }

    /// The rival with the most full sets.
    fn leader(&self) -> (usize, u8) {
        let rivals = self.radar.iter().map(|r| (r.seat, self.sets_of(r.seat)));
        rivals.fold((self.radar[0].seat, 0), |best, r| if r.1 > best.1 { r } else { best })
    }

    fn danger(&self) -> &'static str {
        let level = |p: f64| (p / (1.0 - p)).ln();
        let fair = 1.0 / self.state.num_players as f64;
        let edge = level(self.rating.win_prob.clamp(0.001, 0.999)) - level(fair);
        let (leader, sets) = self.leader();
        let match_point = sets >= 2 && one_short(&self.state.players[leader], self.state).is_some();
        match edge {
            e if e <= -1.3 || (match_point && e <= -0.5) => "critical",
            e if e <= -0.3 => "behind",
            e if e < 0.3 => "even",
            _ => "ahead",
        }
    }

    /// How likely an attack on `targets` is to be cancelled, or how it helps if it is.
    fn shield_note(&self, targets: &[usize], played: Option<CardKind>) -> String {
        let bombs = [CardKind::DealBreaker, CardKind::SuperSlyDeal, CardKind::Repossession, CardKind::MarketCrash];
        let shield = 1.0 - targets.iter().map(|&t| 1.0 - self.read(t).jsn).product::<f64>();
        let who = if targets.len() == 1 { self.name(targets[0]) } else { "someone" };
        let bigger = bombs.into_iter().find(|&b| {
            Some(b) != played && !played.is_some_and(|p| bombs.contains(&p)) && self.holds(b) > 0
        });
        if shield < 0.01 {
            return " Nobody it hits can hold a Just Say No, so it lands.".into();
        }
        if let Some(bomb) = bigger.filter(|_| shield >= 0.15) {
            return format!(
                " Good bait: {who} has a Just Say No {} of the time, and one spent here cannot stop your {}.",
                pct(shield),
                card_display_name(bomb)
            );
        }
        if shield >= 0.25 {
            return format!(" Expect a Just Say No from {who} about {} of the time.", pct(shield));
        }
        String::new()
    }

    /// What a bill of `amount` does to each of `targets`.
    fn bill_note(&self, amount: u32, targets: &[usize]) -> String {
        let cat = &self.state.catalog;
        let mut chips = Vec::new();
        let mut boards = Vec::new();
        for &t in targets {
            let ps = &self.state.players[t];
            if ps.total_payable_value(cat) < amount {
                if self.no_mercy() && ps.debt_chips_available > 0 {
                    chips.push(self.name(t));
                } else if ps.total_payable_value(cat) == 0 {
                    continue;
                } else {
                    boards.push(self.name(t));
                }
            } else if ps.bank_value(cat) < amount {
                boards.push(self.name(t));
            }
        }
        let mut out = String::new();
        if !chips.is_empty() {
            out += &format!(
                " {} cannot cover it, so you take what is there and a Debt Chip. Owing one nearly halves comeback odds.",
                join(&chips)
            );
        }
        if !boards.is_empty() {
            out += &format!(" {} cannot pay it all from the Bank, so table cards start moving to you.", join(&boards));
        }
        if out.is_empty() {
            out = " They can cover it with cash, so this mainly thins their Bank.".into();
        }
        out
    }

    fn set_note(&self, color: Color, added: usize) -> String {
        let cat = &self.state.catalog;
        let held = self.mine().sets[color.idx()].len();
        let size = color.set_size();
        if self.mine().is_complete_set(color, cat) {
            return format!("{} is already full, so this is a spare.", color_name(color));
        }
        if held + added >= size {
            let n = self.sets_of(self.me) + 1;
            let mut out = format!("Completes {}, your {} full set.", color_name(color), ordinal(n));
            let steal = self.any(|r| r.steal_bomb.max(r.deal_breaker));
            if n == 2 && steal >= 0.3 {
                out += &format!(" It also paints a target on you: someone holds a steal {} of the time.", pct(steal));
            }
            return out;
        }
        let mut out = format!("Moves {} to {} of {size}.", color_name(color), held + added);
        if size == 2 {
            out += " Two-card sets show up in winning boards about twice as often as the rest.";
        } else if held + added + 1 == size {
            out += " One more finishes it, and the rent climbs already.";
        }
        out
    }

    fn risks(&self, i: usize) -> (&'static str, Vec<&'static str>, Option<f64>) {
        let s = self.state;
        let a = self.legal[i];
        let mut f = [0.0; ACT_DIM];
        encode_action(s, self.me, a, &mut f);
        let mut tags = Vec::new();
        let hits = attack_targets(s, a);
        let attack = hits.contains(&true);
        let shield = 1.0 - self.radar.iter().filter(|r| hits[r.seat]).map(|r| 1.0 - r.jsn).product::<f64>();
        let blocked = attack.then(|| from_logit(ApexBot::new("coach", 0).blocked_logit(s, a)));
        if self.rating.lethal.is_some_and(|(j, p)| i == j && p >= 1.0 - 1e-9) {
            return ("low", vec!["Exact Lethal"], blocked);
        }
        let mut risk = 0;
        if attack {
            if shield >= 0.2 {
                tags.push("JSN Risk");
                risk = if shield >= 0.5 { 2 } else { 1 };
                let cost = match a { Action::PlayRent { double_count, .. } => 1 + double_count, _ => 1 };
                if s.active_player == self.me && s.plays_left <= cost {
                    tags.push("Last-Play Trap");
                    risk = 2;
                } else if matches!(a, Action::PlayRent { .. } | Action::PlayBirthday { .. } | Action::PlayDebtCollector { .. })
                    && [CardKind::DealBreaker, CardKind::SuperSlyDeal, CardKind::Repossession].iter().any(|&k| self.holds(k) > 0) {
                    tags.push("JSN Bait");
                }
            }
            if Phase::of(s, self.me).behind { tags.push("Salvage Gamble"); }
            if f[37] > 0.0 { tags.push("Breaks a Set"); }
            if f[46] > 0.0 { tags.push("Debt Pressure"); }
        }
        match a {
            Action::BankCard { .. } if f[54] == 0.0 => tags.push("Safe Bank"),
            Action::BankCard { .. } => {
                tags.push("Gives Up Action");
                risk = if f[53] > 0.75 { 2 } else { 1 };
            }
            Action::PlayProperty { .. } | Action::FlipWild { .. } => {
                let theft = if f[35] > 0.0 { self.any(|r| r.deal_breaker) } else { self.any(|r| r.steal_bomb) };
                if theft >= 0.25 {
                    tags.push("Steal Risk");
                    risk = if theft > 0.6 { 2 } else { 1 };
                }
                if self.flip_breaks_set(a) { tags.push("Breaks Your Set"); risk = 2; }
            }
            Action::SettleDebt { debt_idx, .. } => {
                let creditor = self.mine().debt_owed_to[debt_idx as usize] as usize;
                if self.sets_of(creditor) >= 2 { tags.push("Feeds Leader"); risk = 2; }
                tags.push("Debt Settlement");
                if self.gift(a).is_some_and(|g| g.hits_you || g.finishes_set) { risk = 2; tags.push("Dangerous Gift"); }
            }
            Action::PayProp { color, prop_idx } if self.breaks_set(color, prop_idx) => { tags.push("Breaks Your Set"); risk = 2; }
            Action::PlayJsn { .. } => { tags.push("Spends Shield"); risk = 1; }
            Action::EndTurn if self.no_mercy() && self.mine().bank.is_empty() => {
                tags.push("Debt-Chip Risk"); risk = 1;
            }
            Action::EndTurn => tags.push("Hold Cards"),
            Action::PlayPassGo { .. } => tags.push("Fresh Cards"),
            _ => {}
        }
        if f[35] >= 1.0 { tags.push(if attack { "Set if Unblocked" } else { "Set Complete" }); }
        if empties_hand(s, a) { tags.push("Draw-5 Push"); }
        if tags.is_empty() {
            tags.push(if attack { "Attack" } else if f[44] > 0.0 { "Build a Set" } else { "Win Race" });
        }
        tags.truncate(3);
        (["low", "medium", "high"][risk], tags, blocked)
    }

    fn attribute(&self, moves: &mut [MoveLine]) {
        let r = self.rating;
        if let Some(net) = r.net.as_ref().filter(|_| !moves.is_empty()) {
            let indices: Vec<_> = moves.iter().take(2).map(|m| m.action_idx).collect();
            let actions: Vec<_> = indices.iter().map(|&i| self.legal[i]).collect();
            let probe = Probe::new(net, self.state, &actions);
            let debt = self.state.players.iter().any(|p| !p.debt_owed_to.is_empty());
            let groups = [
                Concept::Threat,
                if debt { Concept::Debt } else { Concept::Bank },
                if self.mine().total_properties() > 0 { Concept::Sets } else { Concept::Cards },
                if actions.iter().any(|&a| attack_targets(self.state, a).contains(&true)) {
                    Concept::Blocks
                } else { Concept::Theft },
            ];
            for (group, masked) in groups.into_iter().zip(probe.without_each(&groups)) {
                let odds = r.masked_wp(self.state, &indices, &masked);
                for (m, wp) in moves.iter_mut().zip(odds) {
                    let impact_wp = m.win_prob - wp;
                    if impact_wp.abs() >= 0.00001 {
                        m.drivers.push(Driver { factor: group.name(), impact_wp });
                    }
                }
            }
        }
        for m in moves {
            m.drivers.sort_by(|a,b| b.impact_wp.abs().total_cmp(&a.impact_wp.abs()));
            let loud = m.drivers.iter().filter(|d| d.impact_wp.abs() >= DRIVER_FLOOR).count();
            m.drivers.truncate(loud.clamp(1, 3));
            if m.drivers.is_empty() {
                let best_other = (0..r.twin.len()).filter(|&j| r.deep[j] && r.twin[j] != m.action_idx)
                    .map(|j| r.planner_wp[j]).max_by(f64::total_cmp);
                let (factor, reference) = match best_other {
                    Some(p) => ("Planner edge over other moves", p),
                    None => ("Planner outlook vs even odds", 1.0 / self.state.num_players as f64),
                };
                m.drivers.push(Driver { factor, impact_wp: r.planner_wp[m.action_idx] - reference });
            }
        }
    }

    fn why(&self, index: usize) -> String {
        humanize(&self.reason(index), &[])
    }

    fn reason(&self, index: usize) -> String {
        let action = self.legal[index];
        let mut f = [0.0f32; ACT_DIM];
        encode_action(self.state, self.me, action, &mut f);
        let kind = |h: u8| {
            card_for_hand_slot(self.state, self.me, h).map(|id| self.state.catalog[id as usize].kind)
        };
        let lethal = self.rating.lethal.filter(|&(i, _)| i == self.rating.twin[index]);
        let shields = |targets: &[usize], hand_idx: u8| self.shield_note(targets, kind(hand_idx));
        if f[36] > 0.5 {
            let attacked = match action {
                Action::PlaySlyDeal { target, .. } | Action::PlayForcedDeal { target, .. } | Action::PlayDealBreaker { target, .. } => {
                    vec![target as usize]
                }
                Action::PlaySuperSlyDeal { .. } => self.opponents(),
                _ => Vec::new(),
            };
            if attacked.is_empty() {
                return "Wins the game on the spot: that is your third full set.".into();
            }
            return format!("Lethal: if it lands you have three full sets.{}", self.shield_note(&attacked, None));
        }
        let body = match action {
            Action::EndTurn => self.end_turn_note(),
            Action::BankCard { hand_idx } => self.bank_note(kind(hand_idx)),
            Action::PlayProperty { hand_idx, color } => {
                let mut out = self.set_note(color, 1);
                if self.no_mercy() && kind(hand_idx) == Some(CardKind::RainbowWild) && f[35] < 0.5 {
                    out += " Careful: Super Sly Deal sweeps every Rainbow Wild, whatever color is called.";
                }
                out
            }
            Action::FlipWild { from_color, to_color, .. } => {
                format!("Moving a wild is free. {} It leaves {}.", self.set_note(to_color, 1), color_name(from_color))
            }
            Action::PlayPassGo { .. } => {
                let drawn = if self.no_mercy() { 7usize.saturating_sub(self.mine().hand.len() - 1) } else { 2 };
                let mut out = format!("Draws {drawn} card{} for one play.", if drawn == 1 { "" } else { "s" });
                if self.state.plays_left > 1 {
                    out += " Draw first, then choose your other plays with more to pick from.";
                }
                out
            }
            Action::PlayGoAgain { .. } => {
                if self.state.plays_left <= 1 {
                    "Your last play becomes a whole new turn: 2 more cards and 3 more plays.".into()
                } else {
                    format!("Starts a new turn now, but throws away the {} plays you have left.", self.state.plays_left - 1)
                }
            }
            Action::PlayHouse { color, .. } => format!("Adds $3M rent to {}, and pays a bill for you later.", color_name(color)),
            Action::PlayHotel { color, .. } => format!("Adds $4M rent to {}, on top of the House.", color_name(color)),
            Action::PlayShack { color, .. } => {
                let rent = self.mine().rent_for_color(color, self.state.ruleset, &self.state.catalog) + 5;
                format!("{} now charges ${rent}M. A Shack and a doubled rent is what forces Debt Chips.", color_name(color))
            }
            Action::PlayRent { hand_idx, target, .. } => {
                let targets = target.map_or_else(|| self.opponents(), |t| vec![t as usize]);
                let amount = self.bill(action).unwrap_or(0);
                let who = if targets.len() == 1 { self.name(targets[0]).to_string() } else { "every opponent".into() };
                format!("Charges {who} ${amount}M.{}{}", self.bill_note(amount, &targets), shields(&targets, hand_idx))
            }
            Action::PlayDebtCollector { hand_idx, target } => {
                let t = [target as usize];
                format!("Charges {} $5M.{}{}", self.name(t[0]), self.bill_note(5, &t), shields(&t, hand_idx))
            }
            Action::PlayYoink { hand_idx, target } => {
                let t = [target as usize];
                format!("Charges {} $10M.{}{}", self.name(t[0]), self.bill_note(10, &t), shields(&t, hand_idx))
            }
            Action::PlayBirthday { hand_idx } => {
                let t = self.opponents();
                format!("Collects $2M from everyone.{}{}", self.bill_note(2, &t), shields(&t, hand_idx))
            }
            Action::PlaySlyDeal { hand_idx, target, color, .. } => {
                let t = target as usize;
                format!("Takes a {} card from {}. {}{}", color_name(color), self.name(t), self.theft_note(t, color), shields(&[t], hand_idx))
            }
            Action::PlayForcedDeal { hand_idx, my_color, target, target_color, .. } => {
                let t = target as usize;
                format!(
                    "Swaps your {} for {}'s {}. {}{}",
                    color_name(my_color),
                    self.name(t),
                    color_name(target_color),
                    self.theft_note(t, target_color),
                    shields(&[t], hand_idx)
                )
            }
            Action::PlayDealBreaker { hand_idx, target, color } => {
                let t = target as usize;
                let mut out = format!("Takes the whole {} set from {}.", color_name(color), self.name(t));
                if self.sets_of(t) >= 2 {
                    out += " That breaks a player who was one set from winning.";
                }
                if f[35] > 0.9 {
                    out += &format!(" It becomes your {} full set.", ordinal(self.sets_of(self.me) + 1));
                }
                out + &shields(&[t], hand_idx)
            }
            Action::PlayForcedDebt { hand_idx, target } => {
                let t = target as usize;
                format!(
                    "{} takes a Debt Chip and must hand you a card at the start of the next turn. Owing one nearly halves comeback odds.{}",
                    self.name(t),
                    shields(&[t], hand_idx)
                )
            }
            Action::PlayHeist { hand_idx } => {
                let gain = (f[41] * 15.0).round();
                format!("Takes the top card of each opponent's Bank, about ${gain:.0}M.{}", shields(&self.opponents(), hand_idx))
            }
            Action::PlayUnfairTrade { hand_idx, target } => self.trade_note(target as usize) + &shields(&[target as usize], hand_idx),
            Action::PlayTaxCollector { hand_idx, target } => {
                let t = target as usize;
                let gain = (f[41] * 15.0).round();
                format!("{} keeps one Bank card and gives up about ${gain:.0}M.{}", self.name(t), shields(&[t], hand_idx))
            }
            Action::PlayMarketCrash { hand_idx } => {
                let broken = (f[37] * 3.0).round() as usize;
                let mut out = "Takes one property of your choice from every opponent, even out of a full set.".to_string();
                if broken > 0 {
                    out += &format!(" It can break {broken} full set{}.", if broken == 1 { "" } else { "s" });
                }
                out + &shields(&self.opponents(), hand_idx)
            }
            Action::PlaySuperSlyDeal { hand_idx, color } => self.sweep_note(color, f[37] > 0.5) + &shields(&self.opponents(), hand_idx),
            Action::PlayRepossession { hand_idx, target } => {
                let t = target as usize;
                let taken = self.state.players[t].total_properties().saturating_sub(1);
                let mut out = format!("{} keeps one property and gives up {taken}.", self.name(t));
                if self.sets_of(t) > 0 {
                    out += &format!(" That wipes out {} full set{}.", self.sets_of(t), if self.sets_of(t) == 1 { "" } else { "s" });
                }
                out + &shields(&[t], hand_idx)
            }
            Action::PlayToughLuck { hand_idx, target, category } => self.strip_note(target as usize, category) + &shields(&[target as usize], hand_idx),
            Action::SettleDebt { hand_idx, debt_idx } => self.gift_note(index, kind(hand_idx), self.mine().debt_owed_to[debt_idx as usize] as usize),
            Action::AcceptEffect => self.accept_note(),
            Action::PlayJsn { .. } => self.refuse_note(),
            Action::PayBank { bank_idx } => {
                let card = self.state.catalog[self.mine().bank[bank_idx as usize] as usize].kind;
                match card {
                    CardKind::Money(_) => "Cash is the cheapest way to pay. Your properties stay on the table.".into(),
                    _ => format!("Pays with the {} you banked. There is no change, so match the bill closely.", card_display_name(card)),
                }
            }
            Action::PayProp { color, prop_idx } => {
                if self.breaks_set(color, prop_idx) {
                    format!("Breaks your full {} set. Only worth it if nothing else covers the bill.", color_name(color))
                } else if self.mine().is_complete_set(color, &self.state.catalog) {
                    format!("A spare: your {} set stays full without it.", color_name(color))
                } else {
                    format!("Gives up {} progress, but keeps your fuller sets together.", color_name(color))
                }
            }
            Action::PayBuilding { color, .. } => format!("The building on {} pays the bill and the set survives.", color_name(color)),
            Action::PickMarketCrashProp { color, .. } => match self.state.decision {
                PendingDecision::ChooseMarketCrashPick { victim, .. } => self.theft_note(victim, color),
                _ => String::new(),
            },
            Action::PickHeistCard { .. } => "Take the biggest bill: it also makes the next charge harder for them to cover.".into(),
            Action::KeepTaxBank { .. } => "Keep the largest card, since everything else is gone either way.".into(),
            Action::KeepRepossessionProp { color, .. } => {
                format!("Keeping {} leaves the best base to rebuild from, and denies it to the attacker.", color_name(color))
            }
            Action::AssignToPlayer { target } | Action::AssignWithoutShack { target } => {
                let t = target as usize;
                if t == self.leader().0 && self.leader().1 > 0 {
                    format!("Feeding {} is dangerous: nobody at the table has more full sets.", self.name(t))
                } else {
                    format!("{} gets the least out of this card.", self.name(t))
                }
            }
            Action::DiscardCard { hand_idx } => match kind(hand_idx) {
                Some(k) if index == self.rating.best => {
                    format!("{} does the least for you from here. Keep shields, steals and set finishers.", card_display_name(k))
                }
                Some(k) => format!("Gives up {}, which still had more to offer than your weakest card.", card_display_name(k)),
                None => String::new(),
            },
        };
        match lethal {
            Some((_, p)) if p >= 0.2 => format!("Starts a line that wins this turn about {} of the time. {body}", pct(p)),
            _ => body,
        }
    }

    fn end_turn_note(&self) -> String {
        let hand = self.mine().hand.len();
        if hand > 7 {
            return format!("You would have to discard {} card{} first.", hand - 7, if hand == 8 { "" } else { "s" });
        }
        if self.state.plays_left == 0 {
            return "No plays left. Pass the turn.".into();
        }
        if self.holds(CardKind::JustSayNo) > 0 && self.sets_of(self.me) > 0 {
            return "Keeps your Just Say No behind the sets you have down.".into();
        }
        if !self.no_mercy() && self.state.num_players > 2 {
            return "Holding back is fine here: at Classic tables of three or more, waiting for one big turn beats laying everything down.".into();
        }
        if self.no_mercy() {
            return "What is left in hand is worth more there than on the table, where sweeps and Repossession reach it.".into();
        }
        "Nothing left in hand improves the table. In a two-player Classic race, though, unused plays are usually lost tempo.".into()
    }

    fn bank_note(&self, kind: Option<CardKind>) -> String {
        let Some(kind) = kind else { return String::new() };
        let cat = &self.state.catalog;
        let bank = self.mine().bank_value(cat);
        let opening = Phase::of(self.state, self.me).opening;
        match kind {
            CardKind::Money(v) => {
                let after = bank + v as u32;
                if self.no_mercy() && bank < 10 && after >= 10 {
                    format!("Brings your Bank to ${after}M, enough to eat a $10M Yoink! without a Debt Chip.")
                } else if self.no_mercy() && after < 10 {
                    format!("Brings your Bank to ${after}M. Cash is what keeps you out of Debt Chips here.")
                } else if bank < 5 {
                    format!("Brings your Bank to ${after}M. Cash first: without it, the next bill takes properties.")
                } else {
                    format!("Brings your Bank to ${after}M. Winners finish with $14M to $18M, so more cash still helps.")
                }
            }
            CardKind::Hotel => "Treat an early Hotel as $4M cash. It needs a full set with a House first, and champions bank it about 9 times in 10.".into(),
            CardKind::House if self.sets_of(self.me) == 0 => "With no full set to build on, a House is $3M cash. Champions bank it about 9 times in 10 early on.".into(),
            CardKind::TaxCollector if opening => "Early Banks are too thin to tax, so this is $5M cash. Champions bank it about 8 times in 10 in the opening.".into(),
            CardKind::UnfairTrade if opening => "Nobody has a Bank worth swapping for yet, so take the $4M now.".into(),
            CardKind::JustSayNo => "A Just Say No in the Bank is $4M. In hand it saves a set or the game, so this is a last resort.".into(),
            CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b)
                if [a, b].iter().all(|c| self.mine().sets[c.idx()].is_empty()) =>
            {
                format!("You own no {} or {}, so this rent charges nothing. Use it as cash.", color_name(a), color_name(b))
            }
            k if is_steal(k) || k == CardKind::DealBreaker || is_tempo(k) => format!(
                "{} is worth far more played than banked. Champions almost never cash it in.",
                card_display_name(k)
            ),
            k => format!("Uses {} as cash, taking your Bank to ${}M.", card_display_name(k), bank + self.bank_value_of(k)),
        }
    }

    fn bank_value_of(&self, kind: CardKind) -> u32 {
        self.state.catalog.iter().find(|d| d.kind == kind).map_or(0, |d| d.bank_value as u32)
    }

    fn theft_note(&self, victim: usize, color: Color) -> String {
        let breaks = self.state.players[victim].is_complete_set(color, &self.state.catalog);
        let mut out = self.set_note(color, 1);
        if breaks {
            out += &format!(" It also breaks {}'s full set.", self.name(victim));
        } else if one_short(&self.state.players[victim], self.state) == Some(color) {
            out += &format!(" It also stops {} from finishing it.", self.name(victim));
        }
        out
    }

    fn sweep_note(&self, color: Color, breaks: bool) -> String {
        let cat = &self.state.catalog;
        let (mut cards, mut rainbows) = (0, 0);
        for seat in self.opponents() {
            for &id in self.state.players[seat].sets.iter().flatten() {
                let kind = cat[id as usize].kind;
                cards += kind.can_sit_on_color(color) as usize;
                rainbows += kind.is_rainbow_wild() as usize;
            }
        }
        let mut out = format!("Sweeps {cards} card{} from the table.", if cards == 1 { "" } else { "s" });
        if rainbows > 0 {
            out += " Any call also drags along every Rainbow Wild.";
        }
        if breaks {
            out += " It breaks a full set.";
        }
        if self.mine().sets[color.idx()].len() + cards >= color.set_size() && !self.mine().is_complete_set(color, cat) {
            out += &format!(" You end up with a full {} set.", color_name(color));
        }
        out
    }

    fn trade_note(&self, target: usize) -> String {
        let cat = &self.state.catalog;
        let (mine, theirs) = (self.mine().bank_value(cat), self.state.players[target].bank_value(cat));
        if theirs > mine {
            format!("Swaps your ${mine}M Bank for {}'s ${theirs}M, a ${}M swing.", self.name(target), 2 * (theirs - mine))
        } else {
            format!("Hands over ${mine}M for {}'s ${theirs}M, so it costs you money.", self.name(target))
        }
    }

    fn strip_note(&self, target: usize, category: CardCategory) -> String {
        let cards = self.state.players[target].hand.len();
        match category {
            CardCategory::Action => format!(
                "Call Action: it takes every Just Say No, steal and rent out of {}'s {cards} cards. Champions call it 97% of the time.",
                self.name(target)
            ),
            CardCategory::Property => format!(
                "Takes the properties in {}'s hand but leaves the shields and steals. Calling Property by habit loses 5 to 7 points of win rate.",
                self.name(target)
            ),
            CardCategory::Money => format!(
                "Only takes loose cash and leaves {} fully armed. Calling Money by habit loses 6 to 11 points of win rate.",
                self.name(target)
            ),
        }
    }

    fn breaks_set(&self, color: Color, prop_idx: u8) -> bool {
        self.mine().breaks_set(color, prop_idx as usize, &self.state.catalog)
    }

    /// Whether a flip leaves the player with fewer full sets.
    fn flip_breaks_set(&self, a: Action) -> bool {
        let Action::FlipWild { from_color, card_idx, .. } = a else { return false };
        self.breaks_set(from_color, card_idx) && self.features(a)[35] < 0.0
    }

    fn gift(&self, a: Action) -> Option<Gift> {
        Gift::of(self.state, a)
    }

    fn gift_note(&self, index: usize, kind: Option<CardKind>, creditor: usize) -> String {
        let Some(kind) = kind else { return String::new() };
        let who = self.name(creditor);
        let card = card_display_name(kind);
        let gift = self.gift(self.legal[index]).expect("a settlement");
        if gift.hits_you {
            return format!("{who} must play {card} at once, and it can hurt you. Settle with something duller.");
        }
        match kind {
            _ if gift.finishes_set => format!("{card} would finish a set for {who}. Settle with something duller."),
            k if k.is_property_like() => format!("Settles the chip with {card}. Check that it does not finish a set for {who}."),
            _ if gift.must_bank => {
                let end = if self.costly_give(index) { "but you lose a card worth keeping" } else { "and you will not miss it" };
                format!("{who} can only bank it, for ${}M, {end}.", self.bank_value_of(kind))
            }
            _ => format!("{who} has to play {card} right now. It helps them a little but cannot touch you."),
        }
    }

    fn pending(&self) -> Option<(usize, usize, u8, &PendingEffect)> {
        match &self.state.decision {
            PendingDecision::RespondJsn { attacker, defender, jsn_count, effect, .. } => {
                Some((*attacker, *defender, *jsn_count, effect))
            }
            _ => None,
        }
    }

    fn effect_name(&self, effect: &PendingEffect) -> String {
        humanize(&describe_effect(effect, &self.state.catalog), self.names)
    }

    fn accept_note(&self) -> String {
        let Some((attacker, defender, stack, effect)) = self.pending() else { return String::new() };
        let what = self.effect_name(effect);
        if stack % 2 == 1 {
            return format!("Lets the block on {what} stand and keeps your own Just Say No for defense.");
        }
        if defender != self.me {
            return format!("Not your fight: {what} hits {}, so save the shield.", self.name(defender));
        }
        if self.state.is_catastrophic_bomb(defender, effect) {
            return format!("Letting {what} land costs a set or most of your board.");
        }
        format!("You can live with {what} from {}. Save the shield for a steal that takes a set.", self.name(attacker))
    }

    fn refuse_note(&self) -> String {
        let Some((attacker, defender, stack, effect)) = self.pending() else { return String::new() };
        let what = self.effect_name(effect);
        if stack % 2 == 1 {
            return format!("Cancels their Just Say No, so {what} goes through after all.");
        }
        if defender != self.me {
            return format!("Spends your shield on {}'s problem.", self.name(defender));
        }
        let counter = if attacker == self.state.active_player && self.state.plays_left == 0 {
            format!(" {} has no plays left, so it cannot be countered.", self.name(attacker))
        } else {
            let p = self.read(attacker).jsn;
            if p >= 0.15 { format!(" {} can counter about {} of the time.", self.name(attacker), pct(p)) } else { String::new() }
        };
        let stakes = if self.state.is_catastrophic_bomb(defender, effect) {
            "This is the attack you were saving it for."
        } else if matches!(effect, PendingEffect::ToughLuck { category: CardCategory::Action }) {
            "It would take this Just Say No anyway, along with every other Action card."
        } else if Phase::of(self.state, self.me).behind {
            "When you are behind, block more freely: a shield you die holding is worth nothing."
        } else {
            "Saving shields only for the biggest steals loses in every format, so a costly hit is worth a block."
        };
        format!("Stops {what}. {stakes}{counter}")
    }

    fn tip(&self, danger: &str) -> String {
        let cat = &self.state.catalog;
        let phase = Phase::of(self.state, self.me);
        let (leader, sets) = self.leader();
        let bank = self.mine().bank_value(cat);
        if let Some((_, p)) = self.rating.lethal.filter(|&(_, p)| p >= 0.5) {
            return format!("There is a win this turn, about {} of the time. Look for your third set before anything else.", pct(p));
        }
        match &self.state.decision {
            PendingDecision::RespondJsn { .. } => {
                return "Ask two things: does this take a set or a win path, and can they counter? Block if the first is yes.".into()
            }
            PendingDecision::PayDebt { .. } => {
                return "Pay with cash, then buildings, then your weakest group. You never get change, so stay close to the bill.".into()
            }
            PendingDecision::MainTurn if matches!(self.legal.first(), Some(Action::SettleDebt { .. })) => {
                return "Give the dullest card you have: small bills and dead rents, never a steal, Tough Luck or a two-card color.".into()
            }
            PendingDecision::MainTurn => {}
            _ => return "Pick what helps you most and the leader least.".into(),
        }
        if phase.behind && self.no_mercy() && !self.mine().debt_owed_to.is_empty() {
            return "Clear the Debt Chip first. Owing one while behind cuts comeback odds from about 33% to 18% in a duel.".into();
        }
        if phase.behind {
            return format!(
                "{} needs one more set. Break one now if you can, otherwise keep a full hand and your shield: comebacks need a big steal.",
                self.name(leader)
            );
        }
        if phase.ahead {
            return format!(
                "You are one set away. Someone holds a steal {} of the time, so finish fast or keep a Just Say No back.",
                pct(self.any(|r| r.steal_bomb.max(r.deal_breaker)))
            );
        }
        if self.no_mercy() && bank < 10 {
            return format!("Your Bank is ${bank}M. Getting past $10M keeps a Yoink! from turning into a Debt Chip.");
        }
        if phase.opening && self.mine().bank.is_empty() {
            return "Bank something before you spread out. Laying properties with no cash loses in every format.".into();
        }
        if sets > 0 && danger != "ahead" {
            return format!("{} has a full set down. Aim attacks where they help you most, not blindly at the leader.", self.name(leader));
        }
        if !self.no_mercy() && self.state.num_players > 2 {
            return "At this table patience pays: build a hand that can win in one big turn.".into();
        }
        "Use all three plays while the board is open. Tempo wins duels.".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grades_follow_the_published_cutoffs() {
        let grades = [0.0, -0.01, -0.011, -0.03, -0.031, -0.06, -0.061, -0.12, -0.121, -1.0].map(|d| Grade::of(d).name());
        assert_eq!(
            grades,
            ["Best", "Best", "Good", "Good", "Inaccuracy", "Inaccuracy", "Mistake", "Mistake", "Blunder", "Blunder"]
        );
    }

    #[test]
    fn accuracy_falls_from_a_perfect_hundred_to_zero() {
        assert_eq!(accuracy_pct(0.0), 100.0);
        assert!((60.0..70.0).contains(&accuracy_pct(0.1)));
        assert_eq!(accuracy_pct(1.0), 0.0);
    }

    #[test]
    fn counting_matches_the_urn() {
        assert!((hypergeometric(10, 1, 3) - 0.3).abs() < 1e-12);
        assert!((hypergeometric(5, 2, 2) - 0.7).abs() < 1e-12);
        assert_eq!(hypergeometric(4, 0, 4), 0.0);
        assert_eq!(hypergeometric(4, 1, 4), 1.0);
        assert_eq!(hypergeometric(0, 0, 3), 0.0);
    }

    #[test]
    fn certain_knowledge_beats_the_network() {
        assert_eq!(with_memory(Some(0.9), 0.0, 0.3), 0.0);
        assert_eq!(with_memory(Some(0.1), 1.0, 0.3), 1.0);
        assert!((with_memory(Some(0.4), 0.3, 0.3) - 0.4).abs() < 1e-9);
        assert!(with_memory(Some(0.4), 0.1, 0.3) < 0.4);
        assert_eq!(with_memory(None, 0.2, 0.3), 0.2);
    }
}
