//! Advice for one decision: what each move does to the hand, what it risks, and what playouts say it earns.

use crate::bots;
use crate::plan::*;
use crate::rng::Rng;
use crate::rollout;
use crate::score::*;
use crate::shape::{Shape, Style, FAR};
use crate::state::*;
use crate::tiles::*;

pub const NAMES: [&str; 4] = ["You", "Ah Fai", "Auntie Mei", "Uncle Keung"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Grade {
    Best,
    Good,
    Inaccuracy,
    Mistake,
    Blunder,
}

impl Grade {
    pub const ALL: [Grade; 5] = [Grade::Best, Grade::Good, Grade::Inaccuracy, Grade::Mistake, Grade::Blunder];

    /// Grades a loss measured in standard wins of the mode.
    fn of(loss: f64) -> Grade {
        match loss {
            l if l < 0.02 => Grade::Best,
            l if l < 0.06 => Grade::Good,
            l if l < 0.14 => Grade::Inaccuracy,
            l if l < 0.30 => Grade::Mistake,
            _ => Grade::Blunder,
        }
    }

    /// Share of full marks, for the accuracy figure.
    pub fn marks(self) -> f64 {
        [1.0, 0.85, 0.5, 0.2, 0.0][self as usize]
    }
}

#[derive(Clone, Debug)]
pub struct Wait {
    pub tile: u8,
    pub left: u8,
    pub faan: u8,
    /// Worth enough only when you draw it yourself.
    pub self_draw_only: bool,
}

#[derive(Clone, Debug)]
pub struct Danger {
    pub level: &'static str,
    pub pct: f64,
    pub reasons: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Move {
    pub action: Action,
    pub grade: Grade,
    pub ev: f64,
    pub win_pct: f64,
    pub deal_in_pct: f64,
    /// Tiles to the legal win the move aims for, or `None` when none is in reach.
    pub before: Option<u8>,
    pub after: Option<u8>,
    /// The goal those steps lead to, unless it is simply the closest win.
    pub goal: Option<Plan>,
    pub improves: Vec<(u8, u8)>,
    pub waits: Vec<Wait>,
    pub danger: Option<Danger>,
    pub chips: Vec<(&'static str, String)>,
    pub why: String,
}

#[derive(Clone, Debug)]
pub struct Plan {
    pub en: String,
    pub zh: String,
    pub faan: u8,
    pub legal: bool,
}

#[derive(Clone, Debug)]
pub struct Threat {
    pub seat: usize,
    pub ready_pct: f64,
    pub level: &'static str,
    pub suit: Option<usize>,
    pub cues: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Advice {
    pub distance: Option<u8>,
    pub summary: String,
    pub plan: Plan,
    /// Best first.
    pub moves: Vec<Move>,
    pub opponents: Vec<Threat>,
}

impl Advice {
    pub fn find(&self, action: Action) -> Option<&Move> {
        self.moves.iter().find(|m| m.action == action)
    }
}

pub fn action_text(h: &Hand, action: Action) -> (String, String) {
    let both = |en: &str, zh: &str, t: u8| (format!("{en} {}", name_en(t)), format!("{zh}{}", name_zh(t)));
    match action {
        0..=33 => both("Discard", "打", action),
        34..=67 => both("Concealed kong of", "暗槓", action - CONCEALED_KONG),
        68..=101 => both("Add to the kong of", "加槓", action - ADDED_KONG),
        SELF_DRAW => ("Win by self-draw".into(), "自摸".into()),
        WIN => ("Win".into(), "食糊".into()),
        PASS => ("Pass".into(), "過".into()),
        PONG => both("Pong", "碰", h.offer),
        KONG => both("Kong", "槓", h.offer),
        FLOWER_WIN => ("Win with the flowers".into(), "花糊".into()),
        _ => {
            let low = h.offer - (action - CHOW_LOW);
            let suit_en = SUIT_EN[suit(low)];
            let r = rank(low) + 1;
            (format!("Chow {r}-{}-{} {suit_en}", r + 1, r + 2), format!("上{}", name_zh(h.offer)))
        }
    }
}

pub fn name_plan(r: &Route, rules: &Rules) -> Plan {
    let suit = (r.suits.count_ones() == 1).then(|| r.suits.trailing_zeros() as usize);
    let (mut en, mut zh) = match r.kind {
        Kind::SevenPairs => ("Seven Pairs".into(), "七對子".into()),
        Kind::Orphans => ("Thirteen Orphans".into(), "十三么".into()),
        Kind::Melds => match (suit, r.honors, r.style) {
            _ if r.suits == 0 => ("All Honors".into(), "字一色".into()),
            (Some(s), true, _) => (format!("Mixed One Suit in {}", SUIT_EN[s]), "混一色".to_string()),
            (Some(s), false, _) => (format!("All One Suit in {}", SUIT_EN[s]), "清一色".into()),
            (_, _, Style::Pungs) => ("All Pongs".into(), "對對糊".into()),
            (_, _, Style::Chows) => ("All Chows".into(), "平糊".into()),
            _ if r.forced != 0 => ("Value pongs".into(), "番牌".into()),
            _ => ("The fastest hand".into(), "雞糊".into()),
        },
    };
    if suit.is_some() && r.style != Style::Any {
        let pungs = r.style == Style::Pungs;
        en += if pungs { ", all pongs" } else { ", all chows" };
        zh += if pungs { "對對糊" } else { "平糊" };
    }
    if r.forced != 0 {
        let names: Vec<String> = (0..7).filter(|i| r.forced >> i & 1 == 1).map(|i| name_en(EAST + i)).collect();
        en += &format!(" with {}", names.join(" and "));
    }
    Plan { en, zh, faan: r.faan.min(rules.max_faan), legal: r.faan >= rules.min_faan }
}

/// The hand, melds and discard that an action leads to. Claims continue with the planner's best discard.
fn outcome(h: &Hand, seat: usize, action: Action) -> Option<(Counts, Vec<Meld>)> {
    let mut hand = h.hands[seat];
    let mut melds = h.melds(seat).to_vec();
    match action {
        0..=33 => hand[action as usize] -= 1,
        34..=67 => {
            hand[(action - CONCEALED_KONG) as usize] = 0;
            melds.push(Meld { kind: MeldKind::ConcealedKong, tile: action - CONCEALED_KONG, claimed: NONE, from: NONE });
        }
        68..=101 => hand[(action - ADDED_KONG) as usize] -= 1,
        PASS => {}
        PONG..=CHOW_HIGH => {
            let (after, meld) = bots::after_claim(h, seat, action);
            hand = after;
            melds.push(meld);
            if action != KONG {
                let best = bots::best_discard(h, seat, &hand, &melds, &bots::style(3));
                hand[best.action as usize] -= 1;
            }
        }
        _ => return None,
    }
    Some((hand, melds))
}

/// Every unseen tile that wins, with what the win would be worth.
pub fn waits(h: &Hand, seat: usize, hand: &Counts, melds: &[Meld], unseen: &Counts) -> Vec<Wait> {
    let mut out = Vec::new();
    for t in 0..KINDS as u8 {
        if unseen[t as usize] == 0 || hand[t as usize] == 4 {
            continue;
        }
        let mut full = *hand;
        full[t as usize] += 1;
        let worth = |self_draw| {
            let ctx = WinContext {
                self_draw,
                seat_wind: h.seat_wind(seat),
                round_wind: h.round_wind,
                flowers: h.flowers[seat],
                ..Default::default()
            };
            score(&full, melds, t, &ctx, &h.rules).filter(|s| s.raw >= h.rules.min_faan).map(|s| s.faan)
        };
        let left = unseen[t as usize];
        if let Some(faan) = worth(false) {
            out.push(Wait { tile: t, left, faan, self_draw_only: false });
        } else if let Some(faan) = worth(true) {
            out.push(Wait { tile: t, left, faan, self_draw_only: true });
        }
    }
    out
}

/// A hand and the goal the planner sees in it, so that the steps and helpful tiles belong to the goal the coach names.
struct Aim {
    hand: Counts,
    melds: Vec<Meld>,
    outlook: Outlook,
    route: Route,
    /// Steps to the closest legal win, whichever it is.
    fastest: Option<u8>,
    /// Whether to count steps toward `route`. A ready hand counts as ready even when it could grow.
    follows: bool,
}

/// Routes worth teaching. The planner gives Thirteen Orphans a little credit in any hand, players only from nine kinds.
fn goals(o: &Outlook, hand: &Counts, shape: &Shape) -> Vec<Route> {
    let mut routes = o.routes(hand);
    routes.retain(|r| r.kind != Kind::Orphans || o.distance(r, shape, hand) <= 5);
    routes
}

/// Like `legal_distance`, over the routes worth teaching.
fn steps_to_win(o: &Outlook, hand: &Counts, shape: &Shape) -> u8 {
    let goals = goals(o, hand, shape);
    goals.iter().filter(|r| r.faan + 1 >= o.rules.min_faan).map(|r| o.distance(r, shape, hand)).min().unwrap_or(FAR)
}

impl Aim {
    fn new(h: &Hand, seat: usize, hand: Counts, melds: Vec<Meld>) -> Aim {
        let outlook = Outlook::with(h, seat, &melds, h.unseen(seat), brain(&h.rules));
        let shape = Shape::new(&hand);
        let fastest = Some(steps_to_win(&outlook, &hand, &shape)).filter(|&d| d < FAR);
        let mut routes = goals(&outlook, &hand, &shape);
        // Nor is a goal far beyond the closest one worth teaching.
        if let Some(near) = fastest {
            routes.retain(|r| outlook.distance(r, &shape, &hand) <= near + 2);
        }
        let Reading { route, distance, .. } = read_closely(&outlook, &routes, &hand, &shape);
        let follows = fastest.is_some_and(|d| d > 1) && distance < FAR && route.faan + 1 >= h.rules.min_faan;
        let mut aim = Aim { hand, melds, outlook, route, fastest, follows };
        if !follows {
            aim.take_closest(h.rules.min_faan);
        }
        aim
    }

    /// Aims for the best of the closest legal wins instead.
    fn take_closest(&mut self, min_faan: u8) {
        self.follows = false;
        let routes = goals(&self.outlook, &self.hand, &Shape::new(&self.hand));
        let closest = routes.iter().filter(|r| r.faan + 1 >= min_faan && self.toward(r) == self.fastest);
        self.route = closest.max_by_key(|r| r.faan).copied().unwrap_or(self.route);
    }

    fn toward(&self, route: &Route) -> Option<u8> {
        Some(self.outlook.distance(route, &Shape::new(&self.hand), &self.hand)).filter(|&d| d < FAR)
    }

    fn away(&self) -> Option<u8> {
        if self.follows { self.toward(&self.route) } else { self.fastest }
    }

    /// Unseen tiles that bring the hand one step closer: each kind and how many are left.
    fn improves(&self) -> Vec<(u8, u8)> {
        let shape = Shape::new(&self.hand);
        if self.follows {
            return improving(&self.outlook, &self.route, &self.hand, &shape);
        }
        let now = self.fastest.unwrap_or(FAR);
        let mut hand = self.hand;
        let mut out = Vec::new();
        for t in 0..KINDS as u8 {
            if self.outlook.unseen[t as usize] == 0 || hand[t as usize] == 4 {
                continue;
            }
            hand[t as usize] += 1;
            let mut next = shape;
            next.update(&hand, t);
            if steps_to_win(&self.outlook, &hand, &next) < now {
                out.push((t, self.outlook.unseen[t as usize]));
            }
            hand[t as usize] -= 1;
        }
        out
    }
}

fn level(pct: f64) -> &'static str {
    match pct {
        p if p < 0.5 => "safe",
        p if p < 3.0 => "low",
        p if p < 7.0 => "medium",
        _ => "high",
    }
}

fn judge_danger(reads: &[Read], unseen: &Counts, t: u8) -> Danger {
    let chance: Vec<f32> = reads.iter().map(|r| danger(r, unseen, t)).collect();
    let pct = 100.0 * (1.0 - chance.iter().map(|c| 1.0 - *c as f64).product::<f64>());
    let mut reasons = Vec::new();
    let worst = (0..3).max_by(|&a, &b| chance[a].total_cmp(&chance[b])).unwrap();
    let r = &reads[worst];
    if let Some(s) = r.suit.filter(|&s| t < EAST && suit(t) == s && chance[worst] > 0.01) {
        reasons.push(format!("{} is collecting {}", NAMES[r.seat], SUIT_EN[s]));
    }
    if reads.iter().all(|r| r.let_go >> t & 1 == 1) {
        reasons.push("Everyone has just let this tile go".into());
    } else {
        for r in reads {
            if r.river >> t & 1 == 1 {
                reasons.push(format!("Already in {}'s river", NAMES[r.seat]));
            }
        }
    }
    if t >= EAST && unseen[t as usize] == 0 {
        reasons.push("Every other copy is on the table".into());
    } else if t >= EAST && unseen[t as usize] == 3 && r.ready > 0.3 {
        reasons.push("Nobody has shown this honor yet".into());
    }
    if reasons.is_empty() {
        reasons.push(if r.ready < 0.15 { "Nobody looks ready yet".into() } else { format!("{} may be ready", NAMES[r.seat]) });
    }
    Danger { level: level(pct), pct, reasons }
}

fn threat(h: &Hand, r: &Read) -> Threat {
    const WORDS: [&str; 5] = ["No", "One", "Two", "Three", "Four"];
    let open: Vec<&Meld> = h.melds(r.seat).iter().filter(|m| m.is_open()).collect();
    let mut cues = Vec::new();
    if let Some(s) = r.suit {
        cues.push(format!("Every suited meld is {}", SUIT_EN[s]));
    }
    if !open.is_empty() {
        cues.push(format!("{} exposed meld{}", WORDS[open.len()], if open.len() == 1 { "" } else { "s" }));
    }
    for m in &open {
        if m.tile >= RED {
            cues.push(format!("Holds a pong of {}", name_en(m.tile)));
        }
    }
    let turns = h.discards().iter().filter(|d| d.seat as usize == r.seat).count();
    if turns >= 12 {
        cues.push("Late in the hand".into());
    }
    if h.liability(r.seat) == Some(0) {
        cues.push("You would pay for this player's self-draw 包".into());
    }
    if cues.is_empty() {
        cues.push("Nothing exposed yet".into());
    }
    let ready_pct = 100.0 * r.ready as f64;
    let level = match ready_pct {
        p if p < 8.0 => "safe",
        p if p < 25.0 => "low",
        p if p < 50.0 => "medium",
        _ => "high",
    };
    Threat { seat: r.seat, ready_pct, level, suit: r.suit, cues }
}

fn steps(distance: Option<u8>) -> String {
    match distance {
        None => "No legal win is in reach.".into(),
        Some(0) => "The hand is complete.".into(),
        Some(1) => "You are ready 叫糊.".into(),
        Some(2) => "1 step from ready.".into(),
        Some(d) => format!("{} steps from ready.", d - 1),
    }
}

/// Playouts per decision grow with `effort`. 1 suits live play.
pub fn advise(h: &Hand, effort: usize, seed: u64) -> Advice {
    let seat = h.to_move();
    let legal = h.legal();
    let unseen = h.unseen(seat);
    let reads: Vec<Read> = (0..4).filter(|&s| s != seat).map(|s| read_opponent(h, s)).collect();
    let mut after: Vec<Option<Aim>> = legal.iter().map(|&a| outcome(h, seat, a).map(|(hand, melds)| Aim::new(h, seat, hand, melds))).collect();
    let now = Aim::new(h, seat, h.hands[seat], h.melds(seat).to_vec());
    let wins = legal.iter().any(|&a| bots::is_win(a));
    // Steps from a win before the move, counted toward what the move aims for.
    let before = |action: Action, aim: Option<&Aim>| match aim {
        _ if wins => Some(0),
        Some(aim) if aim.follows && now.fastest != Some(1) => {
            let claimed = matches!(action, PONG | KONG) && h.offer >= EAST;
            now.toward(&Route { forced: aim.route.forced | if claimed { 1 << (h.offer - EAST) } else { 0 }, ..aim.route })
        }
        _ => now.fastest,
    };

    // A move can step away from the goal the planner likes and still serve the closest win. Then it aims for that one.
    for (i, &action) in legal.iter().enumerate() {
        let back = after[i].as_ref().is_some_and(|a| a.follows && a.away() > before(action, Some(a)) && a.fastest <= now.fastest);
        if let Some(aim) = after[i].as_mut().filter(|_| back) {
            aim.take_closest(h.rules.min_faan);
        }
    }

    let mut rng = Rng::from_seed(seed);
    let estimates = rollout::search(h, &legal, 12 * effort, &mut rng);
    // Moves that dropped out early have few playouts behind them, so their odds lean on the average of all.
    let played = |n: fn(&rollout::Estimate) -> u32| estimates.iter().map(n).sum::<u32>() as f64;
    let (worlds, wins_seen, deal_ins_seen) = (played(|e| e.worlds), played(|e| e.wins), played(|e| e.deal_ins));
    let odds = |seen: u32, all: f64, n: u32| 100.0 * (seen as f64 + 24.0 * all / worlds) / (n as f64 + 24.0);
    let unit = standard_win(&h.rules);
    let best = estimates[0].value;

    let mut moves: Vec<Move> = Vec::with_capacity(legal.len());
    // Best first, as the playouts ranked them.
    for e in &estimates {
        let action = e.action;
        let aim = after[legal.iter().position(|&a| a == action).expect("only legal moves are played")].as_ref();
        moves.push(Move {
            action,
            grade: Grade::of((best - e.value) / unit),
            ev: e.value,
            win_pct: odds(e.wins, wins_seen, e.worlds),
            deal_in_pct: odds(e.deal_ins, deal_ins_seen, e.worlds),
            before: before(action, aim),
            goal: aim.filter(|a| a.follows).map(|a| name_plan(&a.route, &h.rules)),
            after: aim.map_or(Some(0), Aim::away),
            // Drawing the tile back would only undo the discard.
            improves: aim.map(Aim::improves).unwrap_or_default().into_iter().filter(|&(t, _)| t != action).collect(),
            waits: aim.filter(|a| a.fastest == Some(1)).map(|a| waits(h, seat, &a.hand, &a.melds, &unseen)).unwrap_or_default(),
            danger: (action < CONCEALED_KONG).then(|| judge_danger(&reads, &unseen, action)),
            chips: Vec::new(),
            why: String::new(),
        });
    }
    // Between moves that earn the same and were played to the end, teach the one that does not step back.
    let back = |m: &Move| m.after.unwrap_or(FAR) > m.before.unwrap_or(FAR);
    if back(&moves[0]) {
        let fair = |(m, e): (&Move, &rollout::Estimate)| e.worlds == estimates[0].worlds && m.grade == Grade::Best && !back(m);
        if let Some(i) = moves.iter().zip(&estimates).position(fair) {
            moves[..=i].rotate_right(1);
        }
    }
    moves[0].grade = Grade::Best;
    let plan = plan_after(h, seat, &legal, &after, moves[0].action);
    let distance = moves[0].before;
    let others_ready = reads.iter().any(|r| r.ready > 0.3);
    for i in 0..moves.len() {
        let (chips, why) = explain(h, &moves[i], &moves[0], &plan, others_ready);
        moves[i].chips = chips;
        moves[i].why = why;
    }
    Advice { distance, summary: steps(distance), plan, moves, opponents: reads.iter().map(|r| threat(h, r)).collect() }
}

/// Chips for a plain win in this mode, the yardstick for grades.
pub fn standard_win(rules: &Rules) -> f64 {
    if rules.casual {
        16.0
    } else {
        [2.0, 2.0, 4.0, 8.0, 16.0][rules.min_faan.min(4) as usize]
    }
}

fn plan_after(h: &Hand, seat: usize, legal: &[Action], after: &[Option<Aim>], action: Action) -> Plan {
    let i = legal.iter().position(|&a| a == action).unwrap();
    let Some(aim) = &after[i] else {
        let (en, zh) = action_text(h, action);
        let score = if action == FLOWER_WIN { flower_win(h.flowers[seat], &h.rules) } else { h.score_now(seat, action == SELF_DRAW).unwrap() };
        return Plan { en, zh, faan: score.faan, legal: true };
    };
    name_plan(&aim.route, &h.rules)
}

fn explain(h: &Hand, m: &Move, best: &Move, plan: &Plan, others_ready: bool) -> (Vec<(&'static str, String)>, String) {
    let mut chips: Vec<(&'static str, String)> = Vec::new();
    let mut why: Vec<String> = Vec::new();
    let is_best = m.action == best.action;
    let tiles = total(&m.improves);
    let min = h.rules.min_faan;
    match m.action {
        SELF_DRAW | WIN | FLOWER_WIN => {
            chips.push(("good", "Ends the hand with a win".into()));
            why.push("This wins now.".into());
            if !is_best {
                why.push("Playouts like waiting for a bigger hand a little more.".into());
            }
        }
        _ => {
            match (m.before, m.after) {
                (_, None) => {
                    chips.push(("bad", format!("No {min} faan hand in reach")));
                    why.push(format!("After this, no hand worth {min} faan is in reach."));
                }
                (_, Some(1)) => {
                    let left: u8 = m.waits.iter().map(|w| w.left).sum();
                    let names: Vec<String> = m.waits.iter().take(4).map(|w| name_en(w.tile)).collect();
                    chips.push(("good", format!("Ready on {left} tile{}", if left == 1 { "" } else { "s" })));
                    why.push(format!("You are ready 叫糊, waiting for {}.", or_list(&names)));
                    if !m.waits.is_empty() && m.waits.iter().all(|w| w.self_draw_only) {
                        chips.push(("warn", "Self-draw only".into()));
                        why.push(format!("The hand reaches {min} faan only if you draw the tile yourself."));
                    }
                }
                (Some(b), Some(a)) if a > b => {
                    let text = format!("{} step{} {}", a - b, if a - b == 1 { "" } else { "s" }, if is_best { "back" } else { "further away" });
                    chips.push((if is_best { "warn" } else { "bad" }, text));
                    why.push(if !is_best {
                        "This breaks up part of the hand you need.".into()
                    } else if m.danger.as_ref().is_some_and(|d| d.pct < 3.0) && others_ready {
                        "It gives up a step for a safer tile.".into()
                    } else {
                        "It gives up a step, yet earns the most in playouts.".into()
                    });
                }
                (Some(b), Some(a)) => {
                    if a < b {
                        chips.push(("good", "One step closer".into()));
                    }
                    let tone = if tiles as f64 >= 0.9 * total(&best.improves) as f64 { "good" } else { "info" };
                    chips.push((tone, format!("{tiles} tiles improve you")));
                    let toward = m.goal.as_ref().map_or(String::new(), |g| format!(" toward {}", lower_first(&g.en)));
                    why.push(format!("{}. {tiles} unseen tiles help.", steps(m.after).trim_end_matches('.').to_string() + &toward));
                }
                _ => {}
            }
            if is_best && m.after.is_some_and(|d| d > 1) {
                let worth = if plan.legal { format!("worth at least {} faan", plan.faan) } else { format!("worth {} faan, one more if you draw the last tile", plan.faan) };
                chips.push(("info", plan.en.clone()));
                why.push(if m.goal.is_some() {
                    format!("That hand ({}) is {worth}.", plan.zh)
                } else {
                    format!("It aims for {} ({}), {worth}.", lower_first(&plan.en), plan.zh)
                });
            }
        }
    }
    if let Some(d) = &m.danger {
        match d.level {
            "high" => chips.push(("bad", "High danger".into())),
            "medium" => chips.push(("warn", "Some danger".into())),
            "safe" if others_ready => chips.push(("good", "Safe tile".into())),
            _ => {}
        }
        if matches!(d.level, "high" | "medium") || d.level == "safe" && others_ready {
            why.push(format!("{}.", d.reasons[0]));
        }
    }
    if !is_best && matches!(m.grade, Grade::Inaccuracy | Grade::Mistake | Grade::Blunder) {
        let (label, _) = action_text(h, best.action);
        let gap = m.ev - best.ev;
        let reason = if m.deal_in_pct > best.deal_in_pct + 4.0 {
            "and deals in less often"
        } else if m.win_pct + 3.0 < best.win_pct {
            "and wins more often"
        } else {
            "for the same risk"
        };
        why.push(format!("{label} earns {:.1} more chips on average {reason}.", -gap));
    }
    why.truncate(3);
    (chips, why.join(" "))
}

fn or_list(names: &[String]) -> String {
    match names {
        [] => "a tile nobody can give you".into(),
        [one] => one.clone(),
        [first @ .., last] => format!("{} or {last}", first.join(", ")),
    }
}

/// Keeps proper names of hands but lets "The fastest hand" sit inside a sentence.
fn lower_first(text: &str) -> String {
    text.replacen("The fastest", "the fastest", 1).replacen("Value pongs", "value pongs", 1)
}
