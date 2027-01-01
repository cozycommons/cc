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

pub use notes::BotNote;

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

/// Cards and plays `a` takes. Each Double The Rent is one more, but a No Mercy 2x Rent is a single card.
pub(crate) fn cards_spent(s: &GameState, a: Action) -> usize {
    match a {
        Action::PlayRent { double_count, .. } if s.ruleset == Ruleset::Classic => 1 + double_count as usize,
        _ => 1,
    }
}

pub(crate) fn empties_hand(s: &GameState, a: Action) -> bool {
    if !matches!(s.decision, PendingDecision::MainTurn) || crate::apex::action_kind(s, a).is_none() {
        return false;
    }
    !matches!(a, Action::PlayPassGo { .. } | Action::PlayToughLuck { .. })
        && s.players[s.decision_player()].hand.len() == cards_spent(s, a)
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
pub struct HoldAdvice {
    pub action_idx: usize,
    pub win_prob: f64,
    pub delta_wp: f64,
    pub why: String,
}

#[derive(Clone, Debug)]
pub struct CoachReport {
    pub source: &'static str,
    pub win_prob: f64,
    pub danger: &'static str,
    pub top_moves: Vec<MoveLine>,
    /// Win odds lost by each legal move, using the short evaluation outside the shortlist.
    pub move_deltas: Vec<Option<f64>>,
    pub hold: Option<HoldAdvice>,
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
                let delta_wp = coach.delta(i);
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
                    tag: coach.sharp_tag(legal[i]).unwrap_or_else(|| coach.tag(i)),
                    plan: Vec::new(),
                    contrast: None,
                });
            }
        }
        coach.attribute(&mut top_moves);
        let contrast = coach.why_not(&top_moves);
        if let Some(best) = top_moves.first_mut() {
            (best.plan, best.contrast) = (coach.plan(best.action_idx), contrast);
        }
        let move_deltas = (0..legal.len()).map(|i| Some(coach.delta(i))).collect();
        // End Turn already has the exact table evaluation even when it missed the search shortlist.
        let hold = legal.iter().position(|&a| a == Action::EndTurn && state.plays_left > 0).map(|i| HoldAdvice {
            action_idx: i,
            win_prob: rating.move_wp[rating.twin[i]],
            delta_wp: coach.delta(i),
            why: coach.why(i),
        });
        let danger = coach.danger();
        let tip = coach.tip(danger);
        Self {
            source: rating.source.name(),
            win_prob: rating.win_prob,
            danger,
            top_moves,
            move_deltas,
            hold,
            opponent_radar: radar,
            tip,
        }
    }

    pub fn to_json(&self, names: &[String]) -> String {
        let deltas: Vec<String> = self.move_deltas.iter().map(|d| d.map_or("null".into(), json_f64)).collect();
        let hold = self.hold.as_ref().map_or_else(|| "null".into(), |h| format!(
            r#"{{"action_idx":{},"win_prob":{},"delta_wp":{},"why":{}}}"#,
            h.action_idx, json_f64(h.win_prob), json_f64(h.delta_wp), json_str(&h.why)
        ));
        format!(
            r#"{{"source":{},"win_prob":{},"danger":{},"top_moves":{},"move_deltas":[{}],"hold":{hold},"opponent_radar":{},"tip":{}}}"#,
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
    let mut text = if Grade::of(-lost) == Grade::Best {
        format!("As good as {best}. {}", coach.why(played))
    } else {
        format!("{best} would improve your win chance by {:.1}%. {}", 100.0 * lost, coach.why(rating.best))
    };
    if let Some(reason) = coach.sharp_reason(legal[rating.best], legal[played]) {
        text += &format!(" {}.", sentence(&reason));
    }
    humanize(&text, names)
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
    fn delta(&self, i: usize) -> f64 {
        (self.rating.move_wp[self.rating.twin[i]] - self.rating.win_prob).min(0.0)
    }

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
            let payers: Vec<usize> = targets.iter().copied().filter(|&t| self.bank(t) >= amount).collect();
            if payers.len() < targets.len() {
                let broke: Vec<&str> = targets.iter().filter(|t| !payers.contains(t)).map(|&t| self.name(t)).collect();
                out += &format!(" {} {} nothing to pay with.", join(&broke), if broke.len() == 1 { "has" } else { "have" });
            }
            if let Some(&t) = payers.iter().min_by_key(|&&t| self.bank(t)) {
                let bank = self.bank(t);
                out += &match payers.len() {
                    1 => format!(" {} has ${bank}M banked to cover it, which leaves about ${}M for the next charge.", self.name(t), bank.saturating_sub(amount)),
                    _ => format!(" Cash covers it. {} is thinnest, going from ${bank}M to about ${}M.", self.name(t), bank.saturating_sub(amount)),
                };
            }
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
            let steal = self.set_theft_odds();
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
                if s.active_player == self.me && s.plays_left as usize <= cards_spent(s, a) {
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
            Action::DiscardCard { .. } => {
                let kind = self.card_of(a);
                let prized = kind.is_some_and(|k| {
                    matches!(k, CardKind::JustSayNo | CardKind::DealBreaker | CardKind::ToughLuck) || is_steal(k)
                });
                let delta = self.delta(i);
                if prized || delta <= -0.06 {
                    tags.push("Costly Discard");
                    risk = 2;
                } else if delta < -0.01 || kind.is_some_and(is_wild) {
                    tags.push("Gives Up Options");
                    risk = 1;
                } else {
                    tags.push("Spare Card");
                }
            }
            Action::FlipWild { .. } if self.hides_set(i) => tags.push("Hides Set"),
            Action::FlipWild { .. } if self.loses_buildings(a) => {
                tags.push("Loses Buildings");
                risk = 2;
            }
            Action::PlayProperty { .. } | Action::FlipWild { .. } => {
                // A flip can finish a new set and break the old one, for a net change of zero.
                let replaces = matches!(a, Action::FlipWild { from_color, card_idx, .. }
                    if f[35] == 0.0 && self.breaks_set(from_color, card_idx));
                let theft = if f[35] > 0.0 || replaces { self.set_theft_odds() } else { self.any(|r| r.steal_bomb) };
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
        let action = self.legal[index];
        let mut out = self.reason(index);
        if let Some(leader) = self.skips_leader(action).filter(|_| self.features(action)[36] <= 0.5) {
            let leader = self.name(leader);
            out += &match self.gains(action) {
                Some(_) => format!(" It builds toward {} instead of policing {leader}.", self.goal()),
                None => format!(" {leader} leads, but policing the leader with every attack costs 2 to 4 points of win rate at bigger tables."),
            };
        }
        humanize(&out, &[])
    }

    /// Cards a Pass Go draws now. One that settles a debt never was in the hand.
    fn pass_go_draw(&self) -> usize {
        let played = !matches!(self.state.decision, PendingDecision::DebtCardPlay { .. }) as usize;
        match self.no_mercy() {
            true => (7 + played).saturating_sub(self.mine().hand.len()),
            false => 2,
        }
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
            Action::EndTurn => self.end_turn_note(self.delta(index)),
            Action::BankCard { hand_idx } => self.bank_note(kind(hand_idx)),
            Action::PlayProperty { hand_idx, color } => {
                let mut out = self.set_note(color, 1);
                if matches!(kind(hand_idx), Some(CardKind::DualWild(_, _))) && f[35] < 0.5 {
                    out += " Flipping a wild is free on your turn, so the side you pick mainly sets which color sits exposed between turns.";
                }
                if self.no_mercy() && kind(hand_idx) == Some(CardKind::RainbowWild) && f[35] < 0.5 {
                    out += " Careful: Super Sly Deal sweeps every Rainbow Wild, whatever color is called.";
                }
                if f[35] < 0.5 {
                    let steal = self.any(|r| r.steal_bomb);
                    if steal >= 0.25 {
                        let hold_wp = self.legal.iter().position(|&a| a == Action::EndTurn)
                            .map(|end| self.rating.move_wp[self.rating.twin[end]]);
                        match hold_wp {
                            Some(hw) if self.rating.move_wp[index] > hw + 0.01 => {
                                let edge = (self.rating.move_wp[index] - hw) * 100.0;
                                out += &format!(
                                    " Rivals have a {} steal threat, but laying it still beats holding by +{edge:.1}%.",
                                    pct(steal)
                                );
                            }
                            Some(hw) if hw >= self.rating.move_wp[index] - 0.01 => {
                                out += &format!(
                                    " Rivals have a {} steal threat here, so holding it in hand is safer.",
                                    pct(steal)
                                );
                            }
                            _ => {}
                        }
                    }
                }
                out
            }
            Action::FlipWild { from_color, .. } if self.hides_set(index) => {
                format!("Splitting your {} set keeps Deal Breaker from taking it between turns. You can flip the wild back for free next turn.", color_name(from_color))
            }
            Action::FlipWild { from_color, .. } if self.loses_buildings(action) => {
                let buildings = if self.mine().buildings[from_color.idx()].len() > 1 { "House and Hotel" } else { "House" };
                format!("Splitting {} discards your {buildings}. Flipping the wild back later cannot restore the buildings.", color_name(from_color))
            }
            Action::FlipWild { from_color, to_color, .. } => {
                format!("Moving a wild is free. {} It leaves {}.", self.set_note(to_color, 1), color_name(from_color))
            }
            Action::PlayPassGo { .. } => {
                let drawn = self.pass_go_draw();
                if matches!(self.state.decision, PendingDecision::DebtCardPlay { .. }) {
                    return format!("Draws {} without using a play.", count(drawn, "card"));
                }
                let mut out = format!("Draws {drawn} card{} for one play.", if drawn == 1 { "" } else { "s" });
                if self.state.plays_left > 1 {
                    let left = if self.state.plays_left == 2 { "last play" } else { "other 2 plays" };
                    out += &format!(" Drawing first opens better combos before you commit your {left}.");
                }
                out
            }
            Action::PlayGoAgain { .. } => {
                if self.state.plays_left <= 1 {
                    "Your last play becomes a whole new turn: 2 more cards and 3 more plays.".into()
                } else {
                    format!("Starts a new turn now, but throws away the {} you have left.", count(self.state.plays_left as usize - 1, "play"))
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
            Action::PayBank { .. } | Action::PayProp { .. } | Action::PayBuilding { .. } => self.payment_note(action),
            Action::PickMarketCrashProp { color, .. } => match self.state.decision {
                PendingDecision::ChooseMarketCrashPick { victim, .. } => self.theft_note(victim, color),
                _ => String::new(),
            },
            Action::PickHeistCard { .. }
            | Action::KeepTaxBank { .. }
            | Action::KeepRepossessionProp { .. }
            | Action::AssignToPlayer { .. }
            | Action::AssignWithoutShack { .. } => self.pick_facts(action).map_or_else(String::new, |facts| format!("This {facts}.")),
            Action::DiscardCard { hand_idx } => match kind(hand_idx) {
                Some(k) if index == self.rating.best => {
                    format!("The card you miss least: {}. Keep shields, steals and set finishers.", self.use_of(k).replacen("still adds", "only adds", 1))
                }
                Some(k) => format!("Gives up a better card: {}.", self.use_of(k)),
                None => String::new(),
            },
        };
        match lethal {
            Some((_, p)) if p >= 0.2 => format!("Starts a line that wins this turn about {} of the time. {body}", pct(p)),
            _ => body,
        }
    }

    fn end_turn_note(&self, delta_wp: f64) -> String {
        let hand = self.mine().hand.len();
        let plays = self.state.plays_left as usize;
        let mut note = if plays == 0 {
            let shield = if self.holds(CardKind::JustSayNo) > 0 { ", with a Just Say No ready" } else { "" };
            format!(
                "No plays left. You pass with {}, ${}M in the Bank and {}{shield}.",
                self.full_sets(self.sets_of(self.me)), self.bank(self.me),
                if hand == 0 { "an empty hand".into() } else { count(hand.min(7), "card") + " in hand" }
            )
        } else if delta_wp < -0.02 {
            let best = self.aim(self.legal[self.rating.best]);
            format!("Ending now wastes {} and costs you tempo. You can still {best} before your rivals act.", count(plays, "play"))
        } else if self.holds(CardKind::JustSayNo) > 0 && self.sets_of(self.me) > 0 {
            "Keeps your Just Say No behind the sets you have down.".into()
        } else if hand == 0 {
            "With an empty hand you draw five cards next turn.".into()
        } else if !self.no_mercy() && self.state.num_players > 2 {
            "Holding back keeps your properties safe until you can lay several together.".into()
        } else if self.no_mercy() {
            "Cards in hand stay out of reach of sweeps and Repossession, which only hit the table.".into()
        } else {
            "Saving your cards for next turn costs little here.".into()
        };
        if hand > 7 {
            note += &format!(" You would have to discard {} first.", count(hand - 7, "card"));
        }
        if self.no_mercy() && matches!(self.state.num_players, 3 | 4) && hand >= 4 && self.any(|r| r.tempo_bomb) >= 0.25 {
            note += " Watch for Tough Luck. A rival could take every card of one type from your hand.";
        }
        note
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
        let cards = count(self.state.players[target].hand.len(), "card");
        match category {
            CardCategory::Action => format!(
                "Call Action: it takes every Just Say No, steal and rent out of {}'s {cards}. Champions call it 97% of the time.",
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

    fn set_theft_odds(&self) -> f64 {
        if self.no_mercy() { self.steal_odds() } else { self.any(|r| r.deal_breaker) }
    }

    fn loses_buildings(&self, a: Action) -> bool {
        let Action::FlipWild { from_color, card_idx, .. } = a else { return false };
        !self.no_mercy() && !self.mine().buildings[from_color.idx()].is_empty() && self.breaks_set(from_color, card_idx)
    }

    fn hides_set(&self, i: usize) -> bool {
        let a = self.legal[i];
        self.rating.move_wp[i] >= self.rating.win_prob - 0.01
            && self.flip_breaks_set(a)
            && !self.loses_buildings(a)
            && self.set_theft_odds() >= 0.15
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
            let end = if index == self.rating.best { "Every other settlement costs you more." } else { "Settle with something duller." };
            return format!("{who} must play {card} at once, and it can hurt you. {end}");
        }
        match kind {
            _ if gift.finishes_set && index == self.rating.best => format!("{card} would finish a set for {who}, but every other settlement costs you more."),
            _ if gift.finishes_set => format!("{card} would finish a set for {who}. Settle with something duller."),
            CardKind::Property(c) => format!(
                "{who} has to play {card} at once. It puts them at {} of {} {}, so it finishes nothing.",
                self.held_in(creditor, c) + 1, c.set_size(), color_name(c)
            ),
            k if k.is_property_like() => format!("Settles the chip with {card}, which finishes no set for {who}."),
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
            let end = match self.steal_looms() {
                true => format!(": someone holds a property steal {} of the time", pct(self.steal_odds())),
                false => " for a later attack".into(),
            };
            return format!("Lets the block on {what} stand and keeps your own Just Say No{end}.");
        }
        if defender != self.me {
            return format!("Not your fight: {what} hits {}, so save the shield.", self.name(defender));
        }
        if self.state.is_catastrophic_bomb(defender, effect) {
            return format!("Letting {what} land hurts: {}.", self.damage(attacker, effect));
        }
        let damage = sentence(&self.damage(attacker, effect));
        let steal = pct(self.steal_odds());
        if self.holds(CardKind::JustSayNo) == 0 {
            return format!("{damage}.");
        }
        if !self.steal_looms() {
            return format!("{damage}. The hit is small enough to take, and the shield stays in hand.");
        }
        if self.sets_of(self.me) >= 2 {
            return format!("{damage}. Letting a small hit through saves your shield for a set steal, and someone holds one {steal} of the time.");
        }
        format!("{damage}. Save the shield for a bigger steal: someone holds one {steal} of the time.")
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
        let damage = self.damage(attacker, effect);
        if self.sets_of(self.me) >= 2 {
            return format!("Stops {what}. With two sets on the board, blocking keeps your winning window open. Unblocked, {damage}.{counter}");
        }
        let stakes = if self.state.is_catastrophic_bomb(defender, effect) {
            "This is the attack you were saving it for."
        } else if matches!(effect, PendingEffect::ToughLuck { category: CardCategory::Action }) {
            "It would take this Just Say No anyway, along with every other Action card."
        } else if Phase::of(self.state, self.me).behind {
            "When you are behind, block more freely: a shield you die holding is worth nothing."
        } else {
            "Saving shields only for the biggest steals loses in every format, so a costly hit is worth a block."
        };
        format!("Stops {what}. Unblocked, {damage}. {stakes}{counter}")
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

// ---------------------------------------------------------------------------
// Board facts behind a choice
// ---------------------------------------------------------------------------

fn count(n: usize, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}

fn sentence(clause: &str) -> String {
    let mut chars = clause.chars();
    chars.next().map_or(String::new(), |c| c.to_uppercase().chain(chars).collect())
}

/// What one payment does to the payer.
struct Payment {
    worth: u32,
    due: u32,
    /// Costs a full set or a building, or finishes a set for the creditor.
    hurts: bool,
    /// The payer's only card of a color with no set in sight.
    lone: Option<Color>,
    /// A clause that follows "that" or a card name.
    cost: String,
}

impl Payment {
    fn covers(&self) -> bool {
        self.worth >= self.due
    }

    fn left(&self) -> u32 {
        self.due.saturating_sub(self.worth)
    }

    fn over(&self) -> u32 {
        self.worth.saturating_sub(self.due)
    }
}

impl Coach<'_> {
    fn bank(&self, seat: usize) -> u32 {
        self.state.players[seat].bank_value(&self.state.catalog)
    }

    fn held_in(&self, seat: usize, color: Color) -> usize {
        self.state.players[seat].sets[color.idx()].len()
    }

    fn card_of(&self, a: Action) -> Option<CardKind> {
        describe_action(self.state, a).card_id.map(|id| self.state.catalog[id as usize].kind)
    }

    fn title(&self, a: Action) -> String {
        self.card_of(a).map_or("that card".into(), card_display_name)
    }

    /// Odds that some rival holds a card that steals properties.
    fn steal_odds(&self) -> f64 {
        self.any(|r| r.steal_bomb.max(r.deal_breaker))
    }

    /// Whether a property steal is likely enough to keep a shield for.
    fn steal_looms(&self) -> bool {
        self.steal_odds() >= 0.15
    }

    fn full_sets(&self, n: u8) -> String {
        if n == 0 { "no full set".into() } else { count(n as usize, "full set") }
    }

    /// What one more card of `color` does for the player, as a clause that follows "this".
    fn reach(&self, color: Color) -> String {
        let (have, size) = (self.held_in(self.me, color), color.set_size());
        match () {
            _ if self.mine().is_complete_set(color, &self.state.catalog) => format!("only adds a spare {}", color_name(color)),
            _ if have + 1 >= size && self.mine().has_non_rainbow_in(color, &self.state.catalog) => format!("completes your {}", color_name(color)),
            _ if have + 1 >= size => format!("fills your {} group", color_name(color)),
            _ => format!("takes your {} to {} of {size}", color_name(color), have + 1),
        }
    }

    fn payment(&self, a: Action) -> Option<Payment> {
        let PendingDecision::PayDebt { payer, creditor, amount, paid } = &self.state.decision else { return None };
        let (payer, creditor) = (*payer, *creditor);
        let cat = &self.state.catalog;
        let mut after = self.state.clone();
        let worth = after.hand_over(payer, creditor, a);
        let (was, now) = (self.mine(), &after.players[payer]);
        let (mut hurts, mut lone) = (false, None);
        let mut cost = match a {
            Action::PayBank { .. } => format!("takes your Bank from ${}M to ${}M", was.bank_value(cat), now.bank_value(cat)),
            Action::PayProp { color, prop_idx } => {
                let (name, had, size) = (color_name(color), was.sets[color.idx()].len(), color.set_size());
                let building = was.buildings[color.idx()].len() > now.buildings[color.idx()].len();
                let mut out = if self.breaks_set(color, prop_idx) {
                    hurts = true;
                    format!("breaks your full {name} set and leaves you with {}", self.full_sets(now.complete_sets_count(cat)))
                } else if was.is_complete_set(color, cat) {
                    format!("uses a spare {name} and the set stays full")
                } else if had == 1 {
                    lone = Some(color).filter(|_| !building);
                    format!("gives up your only {name}, {} short of a set", count(size - 1, "card"))
                } else {
                    format!("drops {name} from {had} to {} of {size}", had - 1)
                };
                if building {
                    hurts = true;
                    out += " along with the building on it";
                }
                out
            }
            Action::PayBuilding { color, .. } => {
                hurts = true;
                let rent = |ps: &PlayerState| ps.rent_for_color(color, self.state.ruleset, cat);
                let (name, card) = (color_name(color), self.title(a));
                format!("takes the {card} off {name} and cuts its rent from ${}M to ${}M", rent(was), rent(now))
            }
            _ => return None,
        };
        if after.players[creditor].complete_sets_count(cat) > self.sets_of(creditor) {
            hurts = true;
            cost += &format!(", and it finishes a set for {}", self.name(creditor));
        }
        Some(Payment { worth, due: amount.saturating_sub(*paid) as u32, hurts, lone, cost })
    }

    /// Whether `a` settles the whole bill with one Bank card while a smaller one stays behind.
    fn pays_in_one(&self, a: Action, p: &Payment) -> bool {
        let Action::PayBank { bank_idx } = a else { return false };
        let value = |id: u16| self.state.catalog[id as usize].bank_value as u32;
        let mut others = self.mine().bank.iter().enumerate().filter(|&(i, _)| i != bank_idx as usize);
        p.covers() && others.any(|(_, &id)| value(id) < p.due)
    }

    fn payment_note(&self, a: Action) -> String {
        let Some(p) = self.payment(a) else { return String::new() };
        let bank = self.bank(self.me);
        let over = match p.over() {
            0 => String::new(),
            extra => format!(" It overpays by ${extra}M, and there is no change."),
        };
        match a {
            Action::PayBank { .. } if self.pays_in_one(a, &p) => {
                let rest = match self.mine().bank.len() - 1 {
                    1 => "other bill".to_string(),
                    n => format!("remaining {n} bills"),
                };
                format!("Pays the whole ${}M bill in one card, preserving your {rest} (${}M) for future debts.{over}", p.due, bank - p.worth)
            }
            Action::PayBank { .. } if p.covers() => {
                let rest = if bank == p.worth { " and empties it".into() } else { format!(", which keeps ${}M", bank - p.worth) };
                format!("Settles the ${}M bill from the Bank{rest}. Your properties stay on the table.{over}", p.due)
            }
            Action::PayBank { .. } if bank < p.due && self.mine().total_payable_value(&self.state.catalog) > bank => {
                format!("Cash goes first: ${}M off the ${}M bill. Your Bank is ${}M short, so table cards follow.", p.worth, p.due, p.due - bank)
            }
            Action::PayBank { .. } => {
                format!("Takes ${}M off the ${}M bill and leaves ${}M to pay. Your properties stay on the table.", p.worth, p.due, p.left())
            }
            Action::PayProp { color, prop_idx } if self.breaks_set(color, prop_idx) => {
                format!("Breaks your full {} set. Only worth it if nothing else covers the bill.", color_name(color))
            }
            Action::PayProp { color, .. } if p.lone.is_some() && p.covers() && bank > 0 => {
                format!(
                    "Giving up a lone {}, still {} short of a set, settles the ${}M bill and keeps your ${bank}M Bank intact.{over}",
                    color_name(color), count(color.set_size() - 1, "card"), p.due
                )
            }
            _ if p.covers() => format!("Settles the ${}M bill, and it {}.{over}", p.due, p.cost),
            _ => format!("Takes ${}M off the ${}M bill, and it {}.", p.worth, p.due, p.cost),
        }
    }

    fn payment_reason(&self, a: Action, b: Action) -> Option<String> {
        let (pa, pb) = (self.payment(a)?, self.payment(b)?);
        let (card, due) = (self.title(a), pa.due);
        let bank = self.bank(self.me);
        let does = match () {
            _ if pa.covers() => format!("{card} settles the bill without that"),
            _ => format!("{card} takes ${}M off the bill first", pa.worth),
        };
        if pb.hurts && !pa.hurts {
            return Some(format!("that {}, while {does}", pb.cost));
        }
        if let (Action::PayProp { color, .. }, Action::PayBank { .. }) = (a, b) {
            if pa.lone.is_some() && pa.covers() {
                return Some(format!("a lone {} settles the ${due}M bill and keeps your ${bank}M Bank intact", color_name(color)));
            }
        }
        if self.pays_in_one(a, &pa) && !pb.covers() {
            return Some(format!("that leaves ${}M still due, while {card} pays the whole ${due}M at once", pb.left()));
        }
        if pb.over() > pa.over() && pa.worth < pb.worth {
            let end = match () {
                _ if pa.covers() && pa.over() == 0 => format!("{card} settles it exactly"),
                _ if pa.covers() => format!("{card} overpays by only ${}M", pa.over()),
                _ => format!("{card} leaves just ${}M to find", pa.left()),
            };
            return Some(format!("that overpays by ${}M and you get no change, while {end}", pb.over()));
        }
        match (a, b) {
            (Action::PayBank { .. }, Action::PayBank { .. }) if pa.worth > pb.worth => {
                Some(format!("that leaves ${}M still due, against ${}M after {card}", pb.left(), pa.left()))
            }
            (Action::PayBank { .. }, Action::PayBank { .. }) if pa.worth < pb.worth => {
                Some(format!("that takes your Bank down to ${}M, against ${}M after {card}", bank - pb.worth, bank - pa.worth))
            }
            (Action::PayBank { .. }, _) => Some(format!("that {}, while cash leaves the table alone", pb.cost)),
            _ if pa.cost != pb.cost => Some(format!("that {}, while {card} {}", pb.cost, pa.cost)),
            _ => None,
        }
    }

    /// What a card in hand could still do, as a clause that starts with its name.
    fn use_of(&self, kind: CardKind) -> String {
        let name = card_display_name(kind);
        let cat = &self.state.catalog;
        let mine = self.mine();
        let rent = |c: Color| mine.rent_for_color(c, self.state.ruleset, cat) as u32;
        let doubles = matches!(kind, CardKind::DualDoubleRent(..) | CardKind::WildDoubleRent) as u32;
        let charge = |best: u32| match best {
            0 => format!("{name} charges nothing until you own a matching color"),
            r => format!("{name} can still charge ${}M", r << doubles),
        };
        if kind.is_property_like() {
            let open = |&c: &Color| kind.can_sit_on_color(c) && !mine.is_complete_set(c, cat);
            let gap = |c: &Color| (c.set_size().saturating_sub(mine.sets[c.idx()].len()), c.set_size());
            return match Color::ALL.into_iter().filter(open).min_by_key(gap) {
                Some(c) if mine.sets[c.idx()].is_empty() => format!("{name} can still start {}", color_name(c)),
                Some(c) => format!("{name} {}", self.reach(c).replacen("takes", "can take", 1).replacen("completes", "can complete", 1).replacen("fills", "can fill", 1)),
                None => format!("{name} is a spare that can pay a bill"),
            };
        }
        match kind {
            CardKind::Money(v) => format!("{name} still adds ${v}M to your ${}M Bank", self.bank(self.me)),
            CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b) => charge(rent(a).max(rent(b))),
            CardKind::WildRent | CardKind::WildDoubleRent => charge(Color::ALL.into_iter().map(rent).max().unwrap_or(0)),
            CardKind::DoubleTheRent => format!("{name} still doubles a rent"),
            CardKind::PassGo => format!("{name} still draws 2 cards for one play"),
            CardKind::PassGoGoGo => format!("{name} still refills your hand for one play"),
            CardKind::GoAgain => format!("{name} is a whole extra turn"),
            CardKind::JustSayNo => format!("{name} still cancels the next attack on your {}", count(mine.total_properties(), "table card")),
            CardKind::DealBreaker => match self.opponents().into_iter().find(|&seat| self.sets_of(seat) > 0) {
                Some(seat) => format!("{name} can take a full set from {}", self.name(seat)),
                None => format!("{name} takes the next full set a rival lays down"),
            },
            CardKind::DebtCollector => format!("{name} still collects $5M"),
            CardKind::Yoink => format!("{name} still charges $10M"),
            CardKind::ItsMyBirthday => format!("{name} still collects $2M from each rival"),
            CardKind::SlyDeal | CardKind::ForcedDeal => format!("{name} can still take a loose property"),
            CardKind::House | CardKind::Hotel if self.sets_of(self.me) == 0 => format!("{name} needs a full set and you have none"),
            CardKind::House => format!("{name} adds $3M rent to a full set"),
            CardKind::Hotel => format!("{name} adds $4M rent on top of a House"),
            CardKind::Shack => format!("{name} adds $5M rent to any color"),
            CardKind::ForcedDebt => format!("{name} still costs a rival a card"),
            CardKind::Heist => format!("{name} takes a card from every rival Bank"),
            CardKind::UnfairTrade => format!("{name} can still swap your ${}M Bank for a bigger one", self.bank(self.me)),
            CardKind::TaxCollector => format!("{name} strips a rival Bank down to one card"),
            CardKind::MarketCrash => format!("{name} takes a property from every rival"),
            CardKind::SuperSlyDeal => format!("{name} sweeps a whole color off every rival table"),
            CardKind::Repossession => format!("{name} cuts a rival to one property"),
            CardKind::ToughLuck => format!("{name} strips a rival's hand of one kind of card"),
            _ => format!("{name} is worth ${}M as cash", self.bank_value_of(kind)),
        }
    }

    fn settle_reason(&self, a: Action, b: Action) -> Option<String> {
        let creditor = |x: Action| match x {
            Action::SettleDebt { debt_idx, .. } => Some(self.name(self.mine().debt_owed_to[debt_idx as usize] as usize)),
            _ => None,
        };
        let (wa, wb) = (creditor(a)?, creditor(b)?);
        let (ga, gb) = (self.gift(a)?, self.gift(b)?);
        let (ka, kb) = (self.card_of(a)?, self.card_of(b)?);
        let (na, nb) = (card_display_name(ka), card_display_name(kb));
        let (va, vb) = (self.bank_value_of(ka), self.bank_value_of(kb));
        let calm = match () {
            _ if ga.must_bank => format!("{wa} can only bank {na} for ${va}M"),
            _ if !ga.hits_you && !ga.finishes_set => format!("{na} neither attacks you nor finishes a set"),
            _ if !ga.hits_you => format!("{na} cannot attack you"),
            _ => format!("{na} finishes nothing for {wa}"),
        };
        Some(match () {
            _ if gb.hits_you && !ga.hits_you => format!("{wb} must play {nb} at once and can aim it at you, while {calm}"),
            _ if gb.finishes_set && !ga.finishes_set => format!("{nb} finishes a set for {wb}, while {calm}"),
            _ if gb.must_bank && ga.must_bank && vb > va => {
                format!("{wb} banks ${vb}M from it against ${va}M from {na}, and {}", self.use_of(kb))
            }
            _ if ka == kb => return None,
            _ => format!("{}, while {}", self.use_of(kb), self.use_of(ka)),
        })
    }

    /// What an attack on the player costs if it lands, as a clause.
    fn damage(&self, attacker: usize, effect: &PendingEffect) -> String {
        let cat = &self.state.catalog;
        let (ps, bank) = (self.mine(), self.bank(self.me));
        let all = ps.total_payable_value(cat);
        let chip = self.no_mercy() && ps.debt_chips_available > 0;
        let sets = self.sets_of(self.me);
        match *effect {
            PendingEffect::ChargeRent { amount }
            | PendingEffect::DebtCollector { amount }
            | PendingEffect::Birthday { amount }
            | PendingEffect::Yoink { amount } => {
                let bill = amount as u32;
                match () {
                    _ if bank >= bill => format!("your ${bank}M Bank covers the ${bill}M bill"),
                    _ if all == 0 && chip => format!("you have nothing to pay ${bill}M with, so it costs a Debt Chip"),
                    _ if all == 0 => "you have nothing on the table to lose".into(),
                    _ if all < bill && chip => format!("a ${bill}M bill takes your whole ${all}M table and a Debt Chip"),
                    _ if all <= bill => format!("a ${bill}M bill takes your whole ${all}M table"),
                    _ => format!("your ${bank}M Bank is ${}M short of the ${bill}M bill, so properties have to move", bill - bank),
                }
            }
            PendingEffect::SlyDeal { color, .. } => self.loses_one(color),
            PendingEffect::ForcedDeal { my_color, target_color, .. } => {
                format!("{} and leaves you one {} card", self.loses_one(target_color), color_name(my_color))
            }
            PendingEffect::DealBreaker { color } => {
                format!("it takes your {} set and leaves you with {}", color_name(color), self.full_sets(sets.saturating_sub(1)))
            }
            PendingEffect::ForcedDebt => "it puts you in debt, and you hand over a card at the start of your next turn".into(),
            PendingEffect::Heist => {
                let top = ps.bank.iter().map(|&id| cat[id as usize].bank_value).max().unwrap_or(0);
                format!("it takes one card, up to ${top}M, from your ${bank}M Bank")
            }
            PendingEffect::UnfairTrade => format!("it swaps your ${bank}M Bank for ${}M", self.bank(attacker)),
            PendingEffect::TaxCollector => format!("it cuts your ${bank}M Bank down to one card"),
            PendingEffect::MarketCrash if sets > 0 => format!("it takes one of your {} and can reach into a full set", count(ps.total_properties(), "table card")),
            PendingEffect::MarketCrash => format!("it takes one of your {}", count(ps.total_properties(), "table card")),
            PendingEffect::SuperSlyDeal { color } => {
                let hits = |c: &Color| ps.sets[c.idx()].iter().filter(|&&id| cat[id as usize].kind.can_sit_on_color(color)).count();
                let cards: usize = Color::ALL.iter().map(hits).sum();
                let full = Color::ALL.iter().any(|c| hits(c) > 0 && ps.is_complete_set(*c, cat));
                format!("it sweeps {} off your table{}", count(cards, "card"), if full { ", some from a full set" } else { "" })
            }
            PendingEffect::Repossession => {
                format!("it cuts your {} to one", count(ps.total_properties(), "table card"))
            }
            PendingEffect::ToughLuck { category } => {
                let lost = ps.hand.iter().filter(|&&id| cat[id as usize].kind.category() == category).count();
                format!("it takes {} from your hand", count(lost, "card"))
            }
        }
    }

    fn loses_one(&self, color: Color) -> String {
        let (had, size) = (self.held_in(self.me, color), color.set_size());
        match () {
            _ if had > size => format!("it only takes a spare {}", color_name(color)),
            _ if had == 1 => format!("it takes your only {}", color_name(color)),
            _ => format!("it drops your {} from {had} to {} of {size}", color_name(color), had.saturating_sub(1)),
        }
    }

    fn shield_reason(&self, b: Action) -> Option<String> {
        let (attacker, defender, stack, effect) = self.pending()?;
        let two_sets = self.sets_of(self.me) >= 2;
        let (steal, looms) = (pct(self.steal_odds()), self.steal_looms());
        let name = self.effect_name(effect);
        let what = name.split(" (").next().unwrap_or(&name);
        let spare = self.holds(CardKind::JustSayNo);
        match b {
            Action::PlayJsn { .. } if stack % 2 == 1 => {
                let left = if spare <= 1 { "no shield".into() } else { count(spare - 1, "shield") };
                let end = if looms { format!(", and someone holds a property steal {steal} of the time") } else { " for a later attack".into() };
                Some(format!("winning back {what} leaves you {left}{end}"))
            }
            Action::PlayJsn { .. } if defender != self.me => {
                Some(format!("{what} hits {}, and your own {} need the shield", self.name(defender), count(self.mine().total_properties(), "table card")))
            }
            Action::PlayJsn { .. } if !looms => Some(format!("{}, which is not worth a shield", self.damage(attacker, effect))),
            Action::PlayJsn { .. } if two_sets => {
                Some(format!("{}, and your two sets need the shield more: someone holds a property steal {steal} of the time", self.damage(attacker, effect)))
            }
            Action::PlayJsn { .. } => {
                Some(format!("{}, and someone holds a property steal {steal} of the time", self.damage(attacker, effect)))
            }
            Action::AcceptEffect if stack % 2 == 0 && defender == self.me && two_sets => {
                Some(format!("{}, and with two sets down a block keeps your winning window open", self.damage(attacker, effect)))
            }
            Action::AcceptEffect if stack % 2 == 0 && defender == self.me => Some(self.damage(attacker, effect)),
            _ => None,
        }
    }

    /// Where a wild goes and what it leaves, as a clause that follows "that".
    fn flip_cost(&self, from: Color, to: Color) -> String {
        let (had, size) = (self.held_in(self.me, from), from.set_size());
        let gain = match self.held_in(self.me, to) + 1 {
            n if n > to.set_size() => format!("to add a spare {}", color_name(to)),
            n => format!("to put {} at {n} of {}", color_name(to), to.set_size()),
        };
        match () {
            _ if had > size => format!("moves a spare wild off {} {gain}", color_name(from)),
            _ if had == 1 => format!("takes your only {} {gain}", color_name(from)),
            _ => format!("takes {} from {had} to {} of {size} {gain}", color_name(from), had.saturating_sub(1)),
        }
    }

    fn goal(&self) -> &'static str {
        if self.sets_of(self.me) == 2 { "your own third set" } else { "your own sets" }
    }

    /// The color a move adds to for the player who makes it.
    fn gains(&self, a: Action) -> Option<Color> {
        match a {
            Action::PlayProperty { color, .. }
            | Action::FlipWild { to_color: color, .. }
            | Action::PlaySlyDeal { color, .. }
            | Action::PlayDealBreaker { color, .. }
            | Action::PlaySuperSlyDeal { color, .. }
            | Action::PlayForcedDeal { target_color: color, .. } => Some(color),
            _ => None,
        }
    }

    fn sole_target(&self, a: Action) -> Option<usize> {
        let hits = attack_targets(self.state, a);
        let mut seats = (0..self.state.num_players).filter(|&seat| hits[seat]);
        seats.next().filter(|_| seats.next().is_none())
    }

    /// The most a charge can bring in from the players it hits.
    fn takes_in(&self, a: Action) -> Option<u32> {
        let bill = self.bill(a)?;
        let hits = attack_targets(self.state, a);
        let worth = |s: usize| self.state.players[s].total_payable_value(&self.state.catalog).min(bill);
        Some((0..self.state.num_players).filter(|&s| hits[s]).map(worth).sum())
    }

    /// Whether two attacks leave no other reason on the table: the same target, or none singled out.
    fn steady(&self, a: Action, b: Action) -> bool {
        self.sole_target(a) == self.sole_target(b) || self.sole_target(a).is_none() || self.sole_target(b).is_none()
    }

    /// Whether `a` hits one player while someone else at a bigger table has more full sets.
    fn skips_leader(&self, a: Action) -> Option<usize> {
        let target = self.sole_target(a).filter(|_| self.state.num_players > 2)?;
        let (leader, sets) = self.leader();
        (sets > self.sets_of(target)).then_some(leader)
    }

    fn main_turn_reason(&self, a: Action, b: Action) -> Option<String> {
        let cat = &self.state.catalog;
        let bank = self.bank(self.me);
        let classic_table = !self.no_mercy() && self.state.num_players > 2;
        let completes = |x: Action| self.features(x)[35] >= 1.0;
        if let Action::FlipWild { from_color, to_color, .. } = b {
            if self.flip_breaks_set(b) && !self.flip_breaks_set(a) {
                return Some(format!("that breaks your full {} set to put {} at {} of {}", color_name(from_color),
                    color_name(to_color), self.held_in(self.me, to_color) + 1, to_color.set_size()));
            }
        }
        if let Some(color) = self.gains(a).filter(|_| completes(a) && !completes(b)) {
            let n = (self.sets_of(self.me) + 1).min(3);
            let rent = color.base_rent(color.set_size());
            return Some(format!("a full {} set gives you {n} of the 3 you need and charges ${rent}M", color_name(color)));
        }
        if let Action::FlipWild { from_color, to_color, .. } = b {
            let steal = self.steal_odds();
            let cost = self.flip_cost(from_color, to_color);
            return Some(match a {
                Action::EndTurn if completes(b) && steal >= 0.25 => {
                    format!("a finished {} set is a target, and someone holds a property steal {} of the time", color_name(to_color), pct(steal))
                }
                Action::EndTurn => format!("that {cost}"),
                Action::FlipWild { to_color: x, .. } => format!("that {cost}, while this {}", self.reach(x)),
                Action::PlayGoAgain { .. } => format!("that {cost}, while a new turn brings 2 cards and 3 more plays"),
                _ => format!("that {cost}, and flips stay free after this play"),
            });
        }
        if let Action::FlipWild { to_color, .. } = a {
            return Some(format!("moving the wild first is free and {}", self.reach(to_color)));
        }
        if b == Action::EndTurn {
            return match a {
                Action::PlayProperty { color, .. } => Some(format!("that wastes a play, and this one {}", self.reach(color))),
                Action::BankCard { .. } => {
                    let after = bank + self.bank_value_of(self.card_of(a)?);
                    Some(format!("that wastes a play, and this one takes your Bank from ${bank}M to ${after}M"))
                }
                _ => None,
            };
        }
        if a == Action::EndTurn {
            let kind = self.card_of(b)?;
            return match b {
                Action::PlayProperty { .. } if self.steal_odds() >= 0.25 => None,
                Action::PlayProperty { .. } if classic_table => {
                    Some("at Classic tables of three or more, laying everything down costs about 2 points of win rate".into())
                }
                Action::BankCard { .. } if matches!(kind, CardKind::Money(_)) => None,
                Action::BankCard { .. } => Some(self.use_of(kind)),
                _ => Some(format!("{} on a later turn", self.use_of(kind))),
            };
        }
        if matches!(a, Action::PlayPassGo { .. }) && self.state.plays_left > 1 {
            let left = if self.state.plays_left == 2 { "last play" } else { "other 2 plays" };
            let drawn = self.pass_go_draw();
            return Some(format!("drawing {} first opens better combos before you commit your {left}", count(drawn, "card")));
        }
        if matches!((a, b), (Action::BankCard { .. }, Action::PlayProperty { .. })) && bank < 5 && Phase::of(self.state, self.me).opening {
            return Some(format!("your Bank is only ${bank}M, and banking early builds a cash buffer against doubled rent"));
        }
        let (card, other) = (describe_action(self.state, a).card_id, describe_action(self.state, b).card_id);
        if let (Some(x), Some(y), true) = (self.takes_in(a), self.takes_in(b), self.steady(a, b)) {
            if x > y {
                return Some(format!("this can collect ${x}M against ${y}M"));
            }
            if card != other {
                return Some(format!("this can collect ${x}M now, and {}", self.use_of(self.card_of(b)?)));
            }
        }
        if card != other {
            return None;
        }
        let (ta, tb) = (self.sole_target(a)?, self.sole_target(b)?);
        let (na, nb) = (self.name(ta), self.name(tb));
        if ta == tb {
            let (x, y) = (self.gains(a)?, self.gains(b)?);
            return (x != y).then(|| format!("that {}, while this {}", self.reach(y), self.reach(x)));
        }
        if self.sets_of(ta) >= self.sets_of(tb) {
            return None;
        }
        if let Some(color) = self.gains(a) {
            return Some(format!("this {}, which builds toward {} faster than policing {nb}", self.reach(color), self.goal()));
        }
        let pays = |seat: usize| self.bill(a).map(|bill| self.state.players[seat].total_payable_value(cat).min(bill));
        match (pays(ta)?, pays(tb)?) {
            (x, y) if x > y => Some(format!("{na} can pay ${x}M of it and {nb} only ${y}M")),
            _ => Some(format!("{nb} leading is not enough: aiming every attack at the leader costs 2 to 4 points of win rate")),
        }
    }

    /// What a pick or a hand-off gets, as a clause that follows "that".
    fn pick_facts(&self, a: Action) -> Option<String> {
        let cat = &self.state.catalog;
        let value = |id: u16| cat[id as usize].bank_value;
        match (&self.state.decision, a) {
            (PendingDecision::ChooseMarketCrashPick { victim, .. }, Action::PickMarketCrashProp { color, prop_idx }) => {
                let mut after = self.state.clone();
                after.step(a);
                let (was, now) = (self.mine(), &after.players[self.me]);
                let grew = Color::ALL.into_iter().find(|c| now.sets[c.idx()].len() > was.sets[c.idx()].len())?;
                let mut out = self.reach(grew);
                if self.state.players[*victim].breaks_set(color, prop_idx as usize, cat) {
                    out += &format!(" and breaks {}'s full {} set", self.name(*victim), color_name(color));
                }
                Some(out)
            }
            (PendingDecision::ChooseHeistPick { victim, .. }, Action::PickHeistCard { bank_idx }) => {
                let worth = value(self.state.players[*victim].bank[bank_idx as usize]) as u32;
                Some(format!("takes ${worth}M and leaves {} with ${}M", self.name(*victim), self.bank(*victim) - worth))
            }
            (PendingDecision::ChooseTaxKeep { .. }, Action::KeepTaxBank { bank_idx }) => {
                let kept = value(self.mine().bank[bank_idx as usize]);
                Some(format!("keeps ${kept}M of your ${}M Bank", self.bank(self.me)))
            }
            (PendingDecision::ChooseRepossessionKeep { .. }, Action::KeepRepossessionProp { color, .. }) => {
                let more = count(color.set_size() - 1, "card");
                Some(format!("leaves you {}, {more} short of a set and worth ${}M", color_name(color), color.prop_value()))
            }
            (PendingDecision::AssignTaxCard { card_id, .. }, Action::AssignToPlayer { target }) => {
                let t = target as usize;
                Some(format!("lifts {} from ${}M to ${}M with {}", self.name(t), self.bank(t), self.bank(t) + value(*card_id) as u32, self.full_sets(self.sets_of(t))))
            }
            (PendingDecision::AssignRepossessionCard { card_id, .. }, Action::AssignToPlayer { target } | Action::AssignWithoutShack { target }) => {
                let t = target as usize;
                let best = match cat[*card_id as usize].kind {
                    CardKind::Property(c) => format!("puts {} at {} of {} {}", self.name(t), self.held_in(t, c) + 1, c.set_size(), color_name(c)),
                    _ => format!("gives {} a wild on top of {}", self.name(t), count(self.state.players[t].total_properties(), "table card")),
                };
                Some(format!("{best} with {} down", self.full_sets(self.sets_of(t))))
            }
            _ => None,
        }
    }

    /// The runner-up's cost in board terms, or `None` where the plain comparison already names one.
    fn sharp_reason(&self, a: Action, b: Action) -> Option<String> {
        if let Some(reason) = self.wild_trade_off(a, b) {
            return Some(reason);
        }
        match &self.state.decision {
            PendingDecision::PayDebt { .. } => self.payment_reason(a, b),
            PendingDecision::RespondJsn { .. } => self.shield_reason(b),
            PendingDecision::Discard { .. } => {
                let (ka, kb) = (self.card_of(a)?, self.card_of(b)?);
                (ka != kb).then(|| format!("{}, while {}", self.use_of(kb), self.use_of(ka)))
            }
            PendingDecision::MainTurn => match (a, b) {
                (Action::SettleDebt { .. }, Action::SettleDebt { .. }) => self.settle_reason(a, b),
                _ => self.main_turn_reason(a, b),
            },
            PendingDecision::DebtCardPlay { .. } => None,
            _ => {
                let (x, y) = (self.pick_facts(a)?, self.pick_facts(b)?);
                let (na, nb) = (self.title(a), self.title(b));
                let cash = matches!(a, Action::PickHeistCard { .. } | Action::KeepTaxBank { .. });
                match (self.card_of(a), self.card_of(b)) {
                    (Some(ka), Some(kb)) if cash && self.bank_value_of(ka) != self.bank_value_of(kb) => {
                        Some(format!("it is worth ${}M against ${}M for {na}", self.bank_value_of(kb), self.bank_value_of(ka)))
                    }
                    (Some(CardKind::DualWild(p, q)), Some(CardKind::Property(_))) if x == y => {
                        Some(format!("{na} can move between {} and {}, and {nb} cannot", color_name(p), color_name(q)))
                    }
                    _ => (x != y).then(|| format!("that {y}, while this {x}")),
                }
            }
        }
    }

    /// The contrast with its reason sharpened, unless the best move is about winning this turn.
    fn why_not(&self, moves: &[MoveLine]) -> Option<String> {
        let plain = self.contrast(moves)?;
        let [best, next, ..] = moves else { return Some(plain) };
        let i = best.action_idx;
        let winning = best.tag == "Win Now" || self.rating.lethal.is_some_and(|(j, p)| j == self.rating.twin[i] && p >= 0.2);
        let sharp = self.sharp_reason(self.legal[i], self.legal[next.action_idx]).filter(|_| !winning);
        match (sharp, plain.split_once(", but ")) {
            (Some(reason), Some((opening, _))) => Some(humanize(&format!("{opening}, but {reason}."), &[])),
            _ => {
                let hits = attack_targets(self.state, self.legal[i]);
                let shield = 1.0 - self.radar.iter().filter(|r| hits[r.seat]).map(|r| 1.0 - r.jsn).product::<f64>();
                let bait = format!("can draw out the Just Say No someone holds {} of the time", pct(shield));
                Some(plain.replacen("can draw out a Just Say No", &bait, 1))
            }
        }
    }

    fn sharp_tag(&self, a: Action) -> Option<&'static str> {
        let p = self.payment(a)?;
        match a {
            Action::PayBank { .. } if self.pays_in_one(a, &p) => Some("One Card"),
            Action::PayProp { .. } if p.lone.is_some() && p.covers() && !p.hurts && self.bank(self.me) > 0 => Some("Lone Property"),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Notes on a rival's move
// ---------------------------------------------------------------------------

/// `None` for routine steps. Reads only the played card and the public table.
pub fn bot_note(state: &GameState, action: Action, names: &[String]) -> Option<BotNote> {
    let mut note = notes::bot_note(state, action, names)?;
    if let Some(why) = note_facts(state, action, names, &note.why) {
        note.why = humanize(&why, names);
    }
    Some(note)
}

fn note_facts(state: &GameState, action: Action, names: &[String], plain: &str) -> Option<String> {
    let cat = &state.catalog;
    let seat = state.decision_player();
    let ps = &state.players[seat];
    let sets = |s: usize| state.players[s].complete_sets_count(cat);
    let who = |s: usize| if s == 0 { "you" } else { names[s].as_str() };
    let whose = |s: usize| if s == 0 { "your".to_string() } else { format!("{}'s", names[s]) };
    let rivals = || (0..state.num_players).filter(move |&s| s != seat);
    if let PendingDecision::DebtCardPlay { debtor, .. } = &state.decision {
        let start = format!("This card paid off {} Debt Chip and had to be played at once", whose(*debtor));
        return Some(match action {
            Action::BankCard { hand_idx } => {
                let value = cat[card_for_hand_slot(state, seat, hand_idx)? as usize].bank_value;
                format!("{start}, so it adds ${value}M to the Bank.")
            }
            Action::PlayProperty { color, .. } => {
                format!("{start}. It takes {} to {} of {}.", color_name(color), ps.sets[color.idx()].len() + 1, color.set_size())
            }
            _ => match advice::bill(state, action) {
                Some(bill) => format!("{start}, so it charges ${bill}M."),
                None => format!("{start}."),
            },
        });
    }
    Some(match action {
        Action::PlayProperty { color, .. } if ps.sets[color.idx()].is_empty() => {
            let (left, rent) = (color.set_size() - 1, color.base_rent(color.set_size()));
            format!("Starts {}: {left} more to a full set that charges ${rent}M.", color_name(color))
        }
        Action::PlayPassGo { .. } => {
            let held = ps.hand.len().saturating_sub(1);
            let drawn = if state.ruleset == Ruleset::NoMercy { 7usize.saturating_sub(held) } else { 2 };
            match state.plays_left {
                0 | 1 => format!("Uses the last play to go from {} to {} for next turn.", count(held, "card"), held + drawn),
                n => format!("Draws {} first, with {} left to use them.", count(drawn, "card"), count(n as usize - 1, "play")),
            }
        }
        Action::SettleDebt { hand_idx, debt_idx } => {
            let creditor = *ps.debt_owed_to.get(debt_idx as usize)? as usize;
            let card = &cat[card_for_hand_slot(state, seat, hand_idx)? as usize];
            let gift = Gift::of(state, action)?;
            let end = match () {
                _ if gift.must_bank => format!("can only be banked for ${}M", card.bank_value),
                _ if gift.hits_you => format!("can be aimed straight back at {}", who(seat)),
                _ if gift.finishes_set => "finishes a set".to_string(),
                _ => "has to be played at once but attacks nobody".to_string(),
            };
            format!("Clears the Debt Chip owed to {}. {} {end}.", who(creditor), card_display_name(card.kind))
        }
        Action::PlayMarketCrash { .. } => {
            let hit = rivals().filter(|&s| state.players[s].total_properties() > 0).count();
            let full: usize = rivals().map(|s| sets(s) as usize).sum();
            let reach = if full > 0 { format!(", with {} in reach", count(full, "full set")) } else { String::new() };
            format!("Takes one property from {}{reach}.", count(hit, "rival table"))
        }
        Action::PlayHeist { .. } => {
            let banks: Vec<u32> = rivals().map(|s| state.players[s].bank_value(cat)).filter(|&v| v > 0).collect();
            format!("Takes a card from {} holding ${}M, so the next charge is harder to cover.", count(banks.len(), "rival Bank"), banks.iter().sum::<u32>())
        }
        Action::PlayJsn { .. } if sets(seat) >= 2 => {
            format!("{plain} With two sets on the board, blocking keeps the winning window open.")
        }
        Action::PlaySlyDeal { target, .. } | Action::PlayForcedDeal { target, .. } | Action::PlayDealBreaker { target, .. } => {
            let leader = rivals().max_by_key(|&s| sets(s)).filter(|&s| sets(s) > sets(target as usize))?;
            format!("{plain} Growing its own sets comes before policing {} {}.", whose(leader), count(sets(leader) as usize, "full set"))
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::puzzles::Board;
    use crate::rng::Rng;
    use crate::suphx_net::{tests::synthetic_model, DealFishBot, Quant, SuphxNet};
    use std::sync::Arc;

    fn table(players: usize) -> Vec<String> {
        ["You", "Juniper", "Clover", "Poppy"][..players].iter().map(|s| s.to_string()).collect()
    }

    /// Runs `check` with the coach at `state` and a finder for legal moves by label.
    fn coached(state: &GameState, check: impl Fn(&Coach, &dyn Fn(&str) -> usize)) {
        let (legal, names) = (state.legal_actions(), table(state.num_players));
        let rating = DealFishBot::new("coach", None, ApexBot::new("planner", 0)).rate(state, &legal, &[]);
        let me = state.decision_player();
        let radar = opponent_radar(state, me, None);
        let coach = Coach { state, me, names: &names, radar: &radar, rating: &rating, legal: &legal };
        let find = |label: &str| {
            let at = legal.iter().position(|&a| action_label(state, a, &names).contains(label));
            at.unwrap_or_else(|| panic!("no {label}"))
        };
        check(&coach, &find);
    }

    fn owes(board: Board, amount: u8) -> GameState {
        let mut state = board.hidden(1, 5).done();
        state.active_player = 1;
        state.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount, paid: 0 };
        state
    }

    fn attacked(board: Board, effect: PendingEffect) -> GameState {
        let mut state = board.hidden(1, 5).done();
        state.active_player = 1;
        state.decision = PendingDecision::RespondJsn { attacker: 1, defender: 0, whose_turn: 0, jsn_count: 0, passed: 0, effect };
        state
    }

    fn has(text: &str, parts: &[&str]) {
        assert!(parts.iter().all(|part| text.contains(part)), "{text:?} lacks one of {parts:?}");
    }

    #[test]
    fn ending_early_and_banking_defenses_have_costs_even_outside_the_shortlist() {
        use CardKind::*;
        use Color::*;
        let hand = [JustSayNo, DealBreaker, RainbowWild, Property(DarkBlue), Property(Green), Money(10), PassGo];
        // Five winning plays leave End Turn outside the top five. A rival can also finish next turn.
        let state = Board::new(Ruleset::Classic, 3).props(0, Brown, 2).props(0, Utility, 2)
            .props(0, DarkBlue, 1).props(0, Green, 2).props(0, Red, 2)
            .props(1, Pink, 3).props(1, Orange, 3).props(1, Yellow, 2).props(1, LightBlue, 2)
            .hand(0, &hand).hidden(1, 5).hidden(2, 5).turn(10, 1).done();
        coached(&state, |coach, find| {
            let r = coach.rating;
            let end = find("End Turn");
            assert!(!r.deep[end]);
            let report = CoachReport::new(&state, coach.legal, r, coach.names);
            assert!(report.top_moves.iter().all(|m| m.action_idx != end));
            for (i, delta) in report.move_deltas.iter().enumerate() {
                assert_eq!(*delta, Some((r.move_wp[i] - r.win_prob).min(0.0)));
            }
            for i in [find("Bank Just Say No"), find("Bank Deal Breaker")] {
                assert!(report.move_deltas[i].unwrap() < 0.0);
            }
            let hold = report.hold.unwrap();
            assert_eq!(hold.action_idx, end);
            assert_eq!(Some(hold.delta_wp), report.move_deltas[end]);
            assert_eq!(hold.win_prob, r.move_wp[end]);
            assert!(hold.delta_wp < -0.02, "hold delta was {}", hold.delta_wp);
            has(&hold.why, &["1 play", "tempo"]);
        });
    }

    #[test]
    fn holding_in_no_mercy_warns_about_tough_luck_even_when_close() {
        let state = crate::puzzles::Puzzle::find("nomercy-4p-lay-loose").unwrap().state();
        coached(&state, |coach, _| {
            let mut radar = coach.radar.to_vec();
            for r in &mut radar {
                r.tempo_bomb = 0.0;
            }
            radar[0].tempo_bomb = 0.25;
            let c = Coach { radar: &radar, ..*coach };
            has(&c.end_turn_note(-0.03), &["1 play", "tempo", "Tough Luck"]);
            has(&c.end_turn_note(-0.01), &["Tough Luck"]);
            assert!(!c.end_turn_note(-0.01).contains("wastes"));
        });
    }

    #[test]
    fn dual_wild_property_explains_free_flip_and_steal_vs_hold_tradeoff() {
        use CardKind::*;
        let state = Board::new(Ruleset::NoMercy, 2)
            .hand(0, &[DualWild(Color::Green, Color::DarkBlue), Money(5)])
            .hidden(1, 5)
            .turn(2, 2)
            .done();
        coached(&state, |coach, find| {
            let play = coach.legal.iter().position(|&a| a == Action::PlayProperty { hand_idx: 0, color: Color::DarkBlue }).unwrap();
            let end = find("End Turn");
            let mut radar = coach.radar.to_vec();
            radar[0].steal_bomb = 0.40;
            let mut r_play = coach.rating.clone();
            r_play.win_prob = 0.52;
            r_play.move_wp[play] = 0.52;
            r_play.move_wp[r_play.twin[end]] = 0.46;
            let c_play = Coach { radar: &radar, rating: &r_play, ..*coach };
            has(&c_play.reason(play), &["free on your turn", "40%", "beats holding", "+6.0%"]);

            let mut r_hold = coach.rating.clone();
            r_hold.win_prob = 0.50;
            r_hold.move_wp[play] = 0.48;
            r_hold.move_wp[r_hold.twin[end]] = 0.50;
            let c_hold = Coach { radar: &radar, rating: &r_hold, ..*coach };
            has(&c_hold.reason(play), &["free on your turn", "40%", "holding it in hand is safer"]);
        });
    }

    #[test]
    fn discard_risk_accounts_for_both_the_card_and_the_loss() {
        use CardKind::*;
        let hand = [JustSayNo, DealBreaker, SuperSlyDeal, Money(1), Money(2), Money(3), Money(4), Money(5)];
        let mut state = Board::new(Ruleset::NoMercy, 2).hand(0, &hand).hidden(1, 4).done();
        state.decision = PendingDecision::Discard { player: 0 };
        coached(&state, |coach, _| {
            let mut r = coach.rating.clone();
            r.win_prob = 0.6;
            r.move_wp.fill(0.6);
            let i = |hand_idx| coach.legal.iter().position(|&a| a == Action::DiscardCard { hand_idx }).unwrap();
            r.move_wp[i(4)] = 0.56;
            r.move_wp[i(5)] = 0.5;
            let c = Coach { rating: &r, ..*coach };
            for h in [0, 1, 2, 5] {
                assert_eq!(c.risks(i(h)).0, "high");
            }
            assert_eq!(c.risks(i(3)).0, "low");
            assert_eq!(c.risks(i(4)).0, "medium");
        });
    }

    #[test]
    fn a_close_defensive_flip_hides_a_set_but_a_costly_split_does_not() {
        use CardKind::*;
        use Color::*;
        for rules in [Ruleset::Classic, Ruleset::NoMercy] {
            let state = Board::new(rules, 2).group(0, Brown, &[Property(Brown), DualWild(LightBlue, Brown)])
                .props(0, Utility, 1).hand(0, &[Property(Utility)]).hidden(1, 5).done();
            coached(&state, |coach, _| {
                let flip = coach.legal.iter().position(|a| matches!(a, Action::FlipWild { .. })).unwrap();
                let lay = coach.legal.iter().position(|a| matches!(a, Action::PlayProperty { .. })).unwrap();
                let mut radar = coach.radar.to_vec();
                radar[0].deal_breaker = if rules == Ruleset::Classic { 0.30 } else { 0.0 };
                radar[0].steal_bomb = 0.30;
                let mut rating = coach.rating.clone();
                rating.move_wp[flip] = rating.win_prob - 0.005;
                let c = Coach { radar: &radar, rating: &rating, ..*coach };
                assert_eq!(c.tag(flip), "Hides Set");
                assert_eq!(c.risks(flip), ("low", vec!["Hides Set"], None));
                has(&c.why(flip), &["Brown", "Deal Breaker", "free next turn"]);
                assert!(c.risks(lay).1.contains(&"Steal Risk"));
                rating.move_wp[flip] = rating.win_prob - 0.05;
                assert_eq!(Coach { radar: &radar, rating: &rating, ..*coach }.risks(flip).0, "high");
            });
        }
    }

    #[test]
    fn a_replacement_set_or_lost_buildings_make_a_flip_unsafe_to_hide() {
        use CardKind::*;
        use Color::*;
        let board = || Board::new(Ruleset::Classic, 2).group(0, Brown, &[Property(Brown), DualWild(LightBlue, Brown)])
            .hidden(1, 5).turn(10, 3);
        let check = |state: &GameState, tag: &str| {
            coached(state, |coach, _| {
                let flip = coach.legal.iter().position(|a| matches!(a, Action::FlipWild { .. })).unwrap();
                let mut radar = coach.radar.to_vec();
                radar[0].deal_breaker = 0.4;
                radar[0].steal_bomb = 0.0;
                let mut rating = coach.rating.clone();
                rating.best = flip;
                rating.move_wp[flip] = rating.win_prob;
                let c = Coach { radar: &radar, rating: &rating, ..*coach };
                assert_ne!(c.tag(flip), "Hides Set");
                let (level, tags, _) = c.risks(flip);
                assert_ne!(level, "low");
                assert!(tags.contains(&tag) && !tags.contains(&"Hides Set"));
                assert!(!c.why(flip).contains("free next turn"));
            });
        };
        check(&board().props(0, LightBlue, 2).done(), "Steal Risk");
        let mut state = board().hand(0, &[House, Hotel, Money(1)]).done();
        state.step(Action::PlayHouse { hand_idx: 0, color: Brown });
        check(&state, "Loses Buildings");
        state.step(Action::PlayHotel { hand_idx: 0, color: Brown });
        check(&state, "Loses Buildings");
    }

    #[test]
    fn wild_contrasts_distinguish_parking_from_risking_a_flexible_card() {
        use CardKind::*;
        use Color::*;
        let state = Board::new(Ruleset::Classic, 2).hand(0, &[DualWild(LightBlue, Brown), Property(Red)]).hidden(1, 5).done();
        coached(&state, |coach, _| {
            let play = |hand_idx, color| Action::PlayProperty { hand_idx, color };
            let (a, b) = (play(0, Brown), play(1, Red));
            let mut radar = coach.radar.to_vec();
            radar[0].steal_bomb = 0.4;
            let mut rating = coach.rating.clone();
            rating.move_wp.fill(rating.win_prob - 0.014);
            let c = Coach { radar: &radar, rating: &rating, ..*coach };
            has(&c.sharp_reason(a, b).unwrap(), &["shorter Brown", "plain Red", "safer against a steal"]);
            has(&c.sharp_reason(a, play(0, LightBlue)).unwrap(), &["free on your turn", "while rivals act"]);
        });
    }

    #[test]
    fn one_big_bill_beats_a_pile_of_small_ones() {
        let cash = [CardKind::Money(5), CardKind::Money(2), CardKind::Money(1)];
        coached(&owes(Board::new(Ruleset::Classic, 2).bank(0, &cash), 5), |coach, find| {
            let (one, small) = (find("Pay $5M"), find("Pay $2M"));
            assert_eq!(coach.sharp_tag(coach.legal[one]), Some("One Card"));
            assert_eq!(coach.sharp_tag(coach.legal[small]), None);
            has(&coach.why(one), &["whole $5M bill in one card", "remaining 2 bills ($3M)", "future debts"]);
            has(&coach.sharp_reason(coach.legal[one], coach.legal[small]).unwrap(), &["leaves $3M still due", "whole $5M at once"]);
            let mut rating = coach.rating.clone();
            rating.best = one;
            rating.move_wp[small] = rating.win_prob - 0.014;
            has(&verdict(coach.state, coach.legal, &rating, small, coach.names), &["1.4%", "leaves $3M still due"]);
        });
    }

    #[test]
    fn a_lone_property_can_settle_a_bill_and_spare_the_bank() {
        let board = Board::new(Ruleset::Classic, 2).bank(0, &[CardKind::Money(3)]).props(0, Color::Railroad, 1);
        coached(&owes(board, 2), |coach, find| {
            let (lone, cash) = (find("Pay Railroad"), find("Pay $3M"));
            assert_eq!(coach.sharp_tag(coach.legal[lone]), Some("Lone Property"));
            has(&coach.why(lone), &["lone Railroad", "settles the $2M bill", "$3M Bank intact"]);
            has(&coach.sharp_reason(coach.legal[lone], coach.legal[cash]).unwrap(), &["lone Railroad", "keeps your $3M Bank intact"]);
        });
    }

    #[test]
    fn a_pass_go_that_settles_a_debt_was_never_in_the_hand() {
        for (held, drawn) in [(0, "7 cards"), (3, "4 cards"), (6, "1 card "), (7, "0 cards")] {
            let cards = [Color::Red, Color::Yellow, Color::Orange].map(|c| [CardKind::Property(c); 3]).concat();
            let mut state = Board::new(Ruleset::NoMercy, 2).hand(0, &cards[..held]).hidden(1, 5).done();
            let at = state.draw_pile.iter().position(|&id| state.catalog[id as usize].kind == CardKind::PassGoGoGo).unwrap();
            let card_id = state.draw_pile.remove(at);
            state.active_player = 1;
            state.decision = PendingDecision::DebtCardPlay { creditor: 0, debtor: 1, card_id };
            coached(&state, |coach, _| {
                let i = coach.legal.iter().position(|a| matches!(a, Action::PlayPassGo { .. })).unwrap();
                has(&coach.reason(i), &["Draws", drawn, "without using a play"]);
                let mut after = state.clone();
                after.step(coach.legal[i]);
                assert_eq!(after.players[0].hand.len(), held + coach.pass_go_draw());
            });
        }
        let hand = [CardKind::PassGoGoGo, CardKind::Money(1)];
        coached(&Board::new(Ruleset::NoMercy, 2).hand(0, &hand).hidden(1, 5).done(), |coach, _| {
            let i = coach.legal.iter().position(|a| matches!(a, Action::PlayPassGo { .. })).unwrap();
            has(&coach.reason(i), &["Draws 6 cards for one play"]);
        });
    }

    #[test]
    fn a_payment_names_the_set_or_the_building_it_would_cost() {
        let board = Board::new(Ruleset::Classic, 2).bank(0, &[CardKind::Money(1)]).props(0, Color::Brown, 2);
        coached(&owes(board, 1), |coach, find| {
            let reason = coach.sharp_reason(coach.legal[find("Pay $1M")], coach.legal[find("Pay Brown")]).unwrap();
            has(&reason, &["breaks your full Brown set", "no full set", "$1M Cash settles the bill without that"]);
        });
        let board = Board::new(Ruleset::NoMercy, 2).bank(0, &[CardKind::Money(2)]).props(0, Color::Green, 2).shack(0, Color::Green);
        coached(&owes(board, 2), |coach, find| {
            let reason = coach.sharp_reason(coach.legal[find("Pay $2M")], coach.legal[find("Pay Shack")]).unwrap();
            has(&reason, &["takes the Shack off Green", "rent from $9M to $4M"]);
        });
        let board = Board::new(Ruleset::NoMercy, 2).bank(0, &[CardKind::Money(2)]).props(0, Color::Brown, 1).props(1, Color::Brown, 1);
        coached(&owes(board, 1), |coach, find| {
            let reason = coach.sharp_reason(coach.legal[find("Pay $2M")], coach.legal[find("Pay Brown")]).unwrap();
            has(&reason, &["finishes a set for Juniper"]);
        });
    }

    #[test]
    fn a_charge_never_says_an_empty_table_can_pay() {
        let board = Board::new(Ruleset::Classic, 3).hand(0, &[CardKind::ItsMyBirthday]).bank(2, &[CardKind::Money(5)]);
        coached(&board.hidden(1, 5).hidden(2, 5).turn(12, 3).done(), |coach, find| {
            let why = coach.why(find("$2M vs All"));
            has(&why, &["Juniper has nothing to pay with", "Clover has $5M banked", "about $3M"]);
        });
    }

    #[test]
    fn a_settlement_weighs_a_dead_card_against_one_that_comes_back() {
        let hand = [CardKind::Money(1), CardKind::Yoink, CardKind::Property(Color::Brown)];
        let board = Board::new(Ruleset::NoMercy, 2).hand(0, &hand).bank(0, &[CardKind::Money(3)]).props(1, Color::Brown, 1);
        coached(&board.hidden(1, 5).turn(12, 3).owing(1).done(), |coach, find| {
            let (cash, yoink, brown) = (find("Give $1M"), find("Give Yoink"), find("Give Brown"));
            let reason = |b: usize| coach.sharp_reason(coach.legal[cash], coach.legal[b]).unwrap();
            has(&reason(yoink), &["Juniper must play Yoink! at once and can aim it at you", "can only bank $1M Cash for $1M"]);
            has(&reason(brown), &["finishes a set for Juniper", "can only bank $1M Cash"]);
        });
    }

    #[test]
    fn two_sets_change_what_a_shield_is_for() {
        let board = || {
            let sets = Board::new(Ruleset::Classic, 2).props(0, Color::Brown, 2).props(0, Color::Utility, 2);
            sets.hand(0, &[CardKind::JustSayNo]).bank(0, &[CardKind::Money(5)])
        };
        coached(&attacked(board(), PendingEffect::DealBreaker { color: Color::Brown }), |coach, find| {
            let (block, accept) = (find("Just Say No"), find("Accept"));
            has(&coach.why(block), &["two sets on the board", "winning window open", "leaves you with 1 full set"]);
            has(&coach.sharp_reason(coach.legal[block], coach.legal[accept]).unwrap(), &["takes your Brown set", "two sets down"]);
        });
        coached(&attacked(board(), PendingEffect::Birthday { amount: 2 }), |coach, find| {
            let (block, accept) = (find("Just Say No"), find("Accept"));
            has(&coach.why(accept), &["$5M Bank covers the $2M bill", "saves your shield for a set steal", "%"]);
            has(&coach.sharp_reason(coach.legal[accept], coach.legal[block]).unwrap(), &["covers the $2M bill", "two sets need the shield"]);
        });
    }

    #[test]
    fn robbing_a_trailing_player_is_explained_against_the_leader() {
        let board = Board::new(Ruleset::Classic, 3)
            .hand(0, &[CardKind::SlyDeal])
            .props(0, Color::Red, 1)
            .props(1, Color::Red, 1)
            .props(2, Color::Brown, 2)
            .props(2, Color::Green, 1);
        coached(&board.hidden(1, 5).hidden(2, 5).turn(12, 3).done(), |coach, _| {
            let steal = |seat: u8| coach.legal.iter().position(|a| matches!(a, Action::PlaySlyDeal { target, .. } if *target == seat)).unwrap();
            let (trailing, leader) = (steal(1), steal(2));
            has(&coach.why(trailing), &["your own sets instead of policing Clover"]);
            has(&coach.sharp_reason(coach.legal[trailing], coach.legal[leader]).unwrap(), &["Red to 2 of 3", "faster than policing Clover"]);
        });
    }

    const TABLES: [(Ruleset, usize); 6] = [
        (Ruleset::Classic, 2), (Ruleset::Classic, 3), (Ruleset::Classic, 4),
        (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 3), (Ruleset::NoMercy, 4),
    ];

    /// Trades every card nobody at the table has seen with the draw pile, except the one being played.
    fn swap_hidden(state: &GameState, played: Option<u16>, rng: &mut Rng) -> GameState {
        let mut other = state.clone();
        for seat in 0..state.num_players {
            for slot in 0..state.players[seat].hand.len() {
                let id = state.players[seat].hand[slot];
                if Some(id) != played && !state.public_memory.known_hand[seat].contains(&id) && !other.draw_pile.is_empty() {
                    let at = rng.gen_range(other.draw_pile.len());
                    std::mem::swap(&mut other.draw_pile[at], &mut other.players[seat].hand[slot]);
                }
            }
        }
        other
    }

    #[test]
    fn no_explanation_depends_on_a_hidden_card_or_uses_engine_words() {
        let jargon = ["dealfish", "apex", "poison", "bomb", "strategist", "mcts", "\u{394}wp", "\u{2014}", "seat ", "darkblue", "lightblue", ".."];
        for (ruleset, players) in TABLES {
            let names = table(players);
            let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, Quant::F32, 5)).unwrap();
            let bot = DealFishBot::new("coach", Some(Arc::new(net)), ApexBot::new("planner", 0));
            let mut rng = Rng::from_seed(17);
            let (mut reports, mut notes, mut moved) = (0, 0, 0);
            for seed in 1..=4 {
                let mut state = GameState::new(ruleset, players, seed);
                for _ in 0..120 {
                    if state.is_terminal() {
                        break;
                    }
                    let (me, legal) = (state.decision_player(), state.legal_actions());
                    let rating = bot.rate(&state, &legal, &[]);
                    let action = legal[if rng.next_f64() < 0.2 { rng.gen_range(legal.len()) } else { rating.best }];
                    if legal.len() > 1 {
                        let blind = state.determinize(me, &mut rng);
                        moved += (0..players).any(|s| blind.players[s].hand != state.players[s].hand) as usize;
                        let [seen, unseen] = [&state, &blind].map(|s| CoachReport::new(s, &legal, &bot.rate(s, &legal, &[]), &names));
                        assert_eq!(format!("{seen:?}"), format!("{unseen:?}"));
                        let played = legal.iter().position(|&a| a == action).unwrap();
                        let review = verdict(&state, &legal, &rating, played, &names);
                        assert_eq!(review, verdict(&blind, &legal, &rating, played, &names));
                        let text = format!("{} {}", review, seen.hold.as_ref().map_or("", |h| &h.why)).to_lowercase();
                        assert!(!jargon.iter().any(|word| text.contains(word)), "{text}");
                        for m in &seen.top_moves {
                            let text = format!("{} {} {}", m.tag, m.why, m.contrast.as_deref().unwrap_or("")).to_lowercase();
                            assert!(!jargon.iter().any(|word| text.contains(word)), "{text}");
                        }
                        reports += 1;
                    }
                    let played = describe_action(&state, action).card_id;
                    let note = bot_note(&state, action, &names);
                    assert_eq!(note, bot_note(&swap_hidden(&state, played, &mut rng), action, &names), "{action:?}");
                    if let Some(note) = note {
                        let text = format!("{} {}", note.tag, note.why).to_lowercase();
                        assert!(!jargon.iter().any(|word| text.contains(word)), "{text}");
                        notes += 1;
                    }
                    state.step(action);
                }
            }
            assert!(reports > 100 && notes > 50 && moved > 100, "{ruleset:?} {players}: {reports} {notes} {moved}");
        }
    }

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
