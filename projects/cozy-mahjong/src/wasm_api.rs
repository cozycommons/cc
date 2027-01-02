//! The browser bridge: JSON requests in, JSON replies out. ARCHITECTURE.md holds the contract.

use crate::bots::{self, RATINGS, TIERS};
use crate::coach::{self, action_text, Advice, Grade, NAMES};
use crate::game::Match;
use crate::json::{json_f64, json_str, parse_json, JsonVal};
use crate::puzzles::{self, Puzzle};
use crate::rng::Rng;
use crate::score::*;
use crate::state::*;
use crate::tiles::*;
use std::fmt::Display;

type Reply = Result<String, String>;

fn list<T: Display>(items: impl IntoIterator<Item = T>) -> String {
    let items: Vec<String> = items.into_iter().map(|i| i.to_string()).collect();
    format!("[{}]", items.join(","))
}

fn or_null<T: Display>(value: Option<T>) -> String {
    value.map_or("null".into(), |v| v.to_string())
}

fn code(t: u8) -> Option<u8> {
    (t != NONE).then_some(t)
}

fn tiles_of(hand: &Counts) -> Vec<u8> {
    (0..KINDS as u8).flat_map(|t| std::iter::repeat(t).take(hand[t as usize] as usize)).collect()
}

fn flowers(bits: u8) -> String {
    list((0..8).filter(|b| bits >> b & 1 == 1).map(|b| FIRST_BONUS + b))
}

fn meld_kind(kind: MeldKind) -> (&'static str, &'static str, &'static str) {
    match kind {
        MeldKind::Chow => ("chow", "chow", "上"),
        MeldKind::Pong => ("pong", "pong", "碰"),
        MeldKind::Kong => ("kong", "kong", "槓"),
        MeldKind::AddedKong => ("kong_added", "add a fourth tile to", "加槓"),
        MeldKind::ConcealedKong => ("kong_concealed", "declare a concealed kong", "暗槓"),
    }
}

/// An opponent's concealed kong lies face down until the hand is over.
fn face_down(h: &Hand, seat: usize, m: &Meld) -> bool {
    seat != 0 && m.kind == MeldKind::ConcealedKong && !h.is_over()
}

fn melds_json(h: &Hand, seat: usize) -> String {
    list(h.melds(seat).iter().map(|m| {
        let tiles = if face_down(h, seat, m) { Vec::new() } else { m.tiles() };
        format!(
            r#"{{"kind":"{}","tiles":{},"from":{},"claimed":{}}}"#,
            meld_kind(m.kind).0,
            list(tiles),
            or_null(code(m.from)),
            or_null(code(m.claimed))
        )
    }))
}

fn river_json(h: &Hand, seat: usize) -> String {
    let mine = h.discards().iter().filter(|d| d.seat as usize == seat);
    list(mine.map(|d| format!(r#"{{"tile":{},"claimed_by":{}}}"#, d.tile, or_null(code(d.claimed)))))
}

fn table_json(h: &Hand, base: &[i32; 4]) -> String {
    let seats = (0..4).map(|s| {
        format!(
            r#"{{"hand_count":{},"melds":{},"flowers":{},"river":{}}}"#,
            h.hand_len(s),
            melds_json(h, s),
            flowers(h.flowers[s]),
            river_json(h, s)
        )
    });
    let scores = (0..4).map(|s| base[s] + h.chips[s]);
    format!(r#"{{"wall_left":{},"turn":{},"scores":{},"seats":{}}}"#, h.wall_left(), h.turn, list(scores), list(seats))
}

/// Turns engine events into what the page plays back.
struct Beats {
    base: [i32; 4],
    list: Vec<String>,
}

struct Beat<'a> {
    kind: &'a str,
    seat: Option<usize>,
    tile: Option<u8>,
    tiles: Vec<u8>,
    from: Option<u8>,
    text: String,
    zh: String,
    amounts: Option<[i32; 4]>,
}

impl Beats {
    fn push(&mut self, h: &Hand, b: Beat) {
        self.list.push(format!(
            r#"{{"kind":"{}","seat":{},"tile":{},"tiles":{},"from":{},"text":{},"zh":{},"amounts":{},"table":{}}}"#,
            b.kind,
            or_null(b.seat),
            or_null(b.tile),
            list(b.tiles),
            or_null(b.from),
            json_str(&b.text),
            json_str(&b.zh),
            or_null(b.amounts.map(list)),
            table_json(h, &self.base)
        ));
    }

    fn deal(&mut self, rules: &Rules, dealer: u8) {
        // Flowers are exposed while dealing, so the opening table is written by hand.
        let seats = (0..4).map(|s| {
            format!(r#"{{"hand_count":{},"melds":[],"flowers":[],"river":[]}}"#, if s == dealer { 14 } else { 13 })
        });
        let who = if dealer == 0 { "You deal".into() } else { format!("{} deals", NAMES[dealer as usize]) };
        self.list.push(format!(
            r#"{{"kind":"deal","seat":{dealer},"tile":null,"tiles":[],"from":null,"text":{},"zh":"開局","amounts":null,"table":{{"wall_left":{},"turn":{dealer},"scores":{},"seats":{}}}}}"#,
            json_str(&who),
            rules.wall_len() - 53,
            list(self.base),
            list(seats)
        ));
    }
}

/// "You discard" or "Ah Fai discards".
fn says(seat: usize, verb: &str, rest: &str) -> String {
    let verb = match (seat, verb.split_once(' ')) {
        (0, _) => verb.to_string(),
        (_, Some((first, tail))) => format!("{first}s {tail}"),
        _ => format!("{verb}s"),
    };
    format!("{} {verb}{}{rest}", NAMES[seat], if rest.is_empty() { "" } else { " " })
}

impl Sink for Beats {
    fn event(&mut self, h: &Hand, event: Event) {
        let blank = Beat { kind: "", seat: None, tile: None, tiles: vec![], from: None, text: String::new(), zh: String::new(), amounts: None };
        let beat = match event {
            Event::Draw { seat, tile } => {
                let s = seat as usize;
                let seen = (s == 0).then_some(tile);
                let name = seen.map_or(String::new(), name_en);
                Beat { kind: "draw", tile: seen, text: says(s, "draw", &name), zh: "摸牌".into(), seat: Some(s), ..blank }
            }
            Event::Flower { seat, tile } => {
                let s = seat as usize;
                Beat { kind: "flower", seat: Some(s), tile: Some(tile), text: says(s, "show", &name_en(tile)), zh: format!("補花{}", name_zh(tile)), ..blank }
            }
            Event::Bonus { seat, amounts } => {
                let s = seat as usize;
                Beat { kind: "bonus", seat: Some(s), text: says(s, "collect", &format!("{} chips", amounts[s])), zh: "收錢".into(), amounts: Some(amounts), ..blank }
            }
            Event::Discard { seat, tile } => {
                let s = seat as usize;
                Beat { kind: "discard", seat: Some(s), tile: Some(tile), text: says(s, "discard", &name_en(tile)), zh: name_zh(tile), ..blank }
            }
            Event::Meld { seat, meld } => {
                let s = seat as usize;
                let (kind, verb, zh) = meld_kind(meld.kind);
                let hidden = face_down(h, s, &meld);
                let tile = if meld.claimed != NONE && meld.kind != MeldKind::AddedKong { meld.claimed } else { meld.tile };
                let rest = match meld.kind {
                    MeldKind::ConcealedKong if hidden => String::new(),
                    MeldKind::ConcealedKong => format!("of {}", name_en(tile)),
                    _ => name_en(tile),
                };
                Beat {
                    kind,
                    seat: Some(s),
                    tile: (!hidden).then_some(tile),
                    tiles: if hidden { vec![] } else { meld.tiles() },
                    from: code(meld.from),
                    text: says(s, verb, &rest),
                    zh: zh.into(),
                    ..blank
                }
            }
            Event::Robbed { seat, tile } => Beat {
                kind: "rob_kong",
                tile: Some(tile),
                text: if seat == 0 { "Your kong is robbed".into() } else { format!("{}'s kong is robbed", NAMES[seat as usize]) },
                zh: "搶槓".into(),
                seat: Some(seat as usize),
                ..blank
            },
            Event::Win(w) => {
                let s = w.seat as usize;
                let flower = w.score.has(Item::SevenFlowers) || w.score.has(Item::EightFlowers);
                let (kind, verb, zh) = match w.from {
                    _ if flower => ("flower_win", "win with flowers", "花糊"),
                    NONE => ("self_draw", "win by self-draw", "自摸"),
                    _ => ("win", "win", "食糊"),
                };
                let rest = code(w.from).map_or(String::new(), |f| format!("on {} from {}", name_en(w.tile), if f == 0 { "you" } else { NAMES[f as usize] }));
                Beat { kind, seat: Some(s), tile: code(w.tile), from: code(w.from), text: says(s, verb, &rest), zh: zh.into(), amounts: Some(w.pays), ..blank }
            }
            Event::Drawn => Beat { kind: "draw_game", text: "The wall is empty. Nobody wins".into(), zh: "流局".into(), ..blank },
        };
        self.push(h, beat);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Play,
    Watch,
    Branch,
    Puzzle,
}

/// One decision of seat 0, kept for review and branching.
#[derive(Clone)]
struct Record {
    ply: u32,
    before: Match,
    action: Action,
    advice: Option<Advice>,
}

#[derive(Clone)]
struct Session {
    mode: Mode,
    preset: &'static str,
    game: Match,
    tier: usize,
    seed: u64,
    rated: bool,
    coach: bool,
    resigned: bool,
    ply: u32,
    bots: Rng,
    history: Vec<Record>,
    /// Advice for the decision on the table.
    advice: Option<Advice>,
    last_move: Option<String>,
    puzzle: Option<(&'static Puzzle, bool)>,
}

impl Session {
    fn match_over(&self) -> bool {
        self.resigned || self.game.is_over()
    }

    fn my_turn(&self) -> bool {
        self.mode != Mode::Watch && !self.match_over() && !self.game.hand.is_over() && self.game.hand.to_move() == 0
    }

    fn secret(&self) -> bool {
        self.rated && !self.match_over()
    }

    fn advice_seed(&self) -> u64 {
        self.seed ^ (self.ply as u64 + 1).wrapping_mul(0x9E37_79B9)
    }

    fn bot_action(&mut self) -> Action {
        bots::play(&self.game.hand, self.tier, &mut self.bots)
    }

    /// Lets the bots act until seat 0 must choose or the hand is over.
    fn advance(&mut self, sink: &mut Beats) {
        while !self.game.hand.is_over() && self.game.hand.to_move() != 0 {
            let action = self.bot_action();
            self.game.hand.apply(action, sink);
        }
    }

    fn advise(&mut self) {
        if self.my_turn() && self.advice.is_none() {
            self.advice = Some(coach::advise(&self.game.hand, 1, self.advice_seed()));
        }
    }

    fn snapshot(&self, beats: Vec<String>) -> String {
        let (m, h) = (&self.game, &self.game.hand);
        let mode = ["play", "watch", "branch", "puzzle"][self.mode as usize];
        let r = &m.rules;
        let phase = match h.phase {
            _ if self.match_over() => "match_over",
            Phase::Over => "hand_over",
            Phase::Turn => "turn",
            Phase::Claim => "claim",
            Phase::Rob => "rob",
        };
        let decision = self.my_turn().then(|| {
            let (tile, from) = if h.phase == Phase::Turn { (code(h.drawn), None) } else { (Some(h.offer), Some(h.turn)) };
            format!(r#"{{"kind":"{phase}","tile":{},"from":{}}}"#, or_null(tile), or_null(from))
        });
        let legal = if self.my_turn() { h.legal().to_vec() } else { Vec::new() };
        let places = self.match_over().then(|| {
            let mut places = m.places();
            if self.resigned {
                let scores = m.scores();
                places = std::array::from_fn(|s| 1 + (1..4).filter(|&o| scores[o] > scores[s]).count() as u8);
                places[0] = 4;
            }
            list(places)
        });
        let last = h.discards().last().map(|d| format!(r#"{{"seat":{},"tile":{}}}"#, d.seat, d.tile));
        let scores = m.scores();
        let drawn = (h.phase == Phase::Turn && h.turn == 0).then(|| code(h.drawn)).flatten();
        let mut mine = h.hands[0];
        if let Some(t) = drawn {
            mine[t as usize] -= 1;
        }
        let player = |s: usize| {
            format!(
                r#""seat":{s},"name":{},"wind":{},"score":{},"hand_count":{},"melds":{},"flowers":{},"river":{},"liable":{}"#,
                json_str(NAMES[s]),
                h.seat_wind(s),
                scores[s],
                h.hand_len(s),
                melds_json(h, s),
                flowers(h.flowers[s]),
                river_json(h, s),
                or_null(h.liability(s))
            )
        };
        let opponents = (1..4).map(|s| {
            let hand = h.is_over().then(|| list(tiles_of(&shown_hand(h, s))));
            format!(r#"{{{},"hand":{}}}"#, player(s), or_null(hand))
        });
        let coach = self.advice.as_ref().filter(|_| !self.secret() && self.my_turn());
        format!(
            concat!(
                r#"{{"ok":true,"mode":"{}","rated":{},"coach_enabled":{},"resigned":{},"bot_tier":{},"seed":{},"ply":{},"#,
                r#""rules":{{"preset":"{}","flowers":{},"min_faan":{},"max_faan":{},"seven_pairs":{},"multi_win":{},"length":{}}},"#,
                r#""match":{{"round_wind":{},"dealer":{},"hand":{},"passes":{},"repeats":{},"scores":{},"over":{},"places":{}}},"#,
                r#""wall_left":{},"turn":{},"phase":"{}","decision":{},"#,
                r#""me":{{{},"hand":{},"drawn":{},"passed_win":{}}},"opponents":{},"last_discard":{},"#,
                r#""legal_actions":{},"beats":{},"result":{},"coach":{},"last_move":{},"puzzle":{}}}"#
            ),
            mode,
            self.rated,
            self.coach,
            self.resigned,
            self.tier,
            self.seed,
            self.ply,
            self.preset,
            r.flowers,
            r.min_faan,
            r.max_faan,
            r.seven_pairs,
            r.multi_win,
            r.length,
            h.round_wind,
            h.dealer,
            m.hand_no + 1,
            m.passes,
            m.repeats,
            list(scores),
            self.match_over(),
            or_null(places),
            h.wall_left(),
            h.turn,
            phase,
            or_null(decision),
            player(0),
            list(tiles_of(&mine)),
            or_null(drawn),
            h.passed[0],
            list(opponents),
            or_null(last),
            list(legal.iter().map(|&a| action_json(h, a))),
            list(beats),
            or_null(h.is_over().then(|| result_json(h))),
            or_null(coach.map(|a| advice_json(h, a))),
            or_null(self.last_move.as_ref().filter(|_| !self.secret())),
            or_null(self.puzzle.map(|(p, solved)| puzzle_json(p, solved)))
        )
    }
}

fn action_json(h: &Hand, a: Action) -> String {
    let (label, zh) = action_text(h, a);
    let four = |t: u8| (t, vec![t; 4]);
    let (kind, (tile, tiles)) = match a {
        0..=33 => ("discard", (a, vec![])),
        34..=67 => ("kong_concealed", four(a - CONCEALED_KONG)),
        68..=101 => ("kong_added", four(a - ADDED_KONG)),
        SELF_DRAW => ("self_draw", (h.drawn, vec![])),
        WIN => ("win", (h.offer, vec![])),
        PASS => ("pass", (h.offer, vec![])),
        PONG => ("pong", (h.offer, vec![h.offer; 3])),
        KONG => ("kong", four(h.offer)),
        FLOWER_WIN => ("flower_win", (NONE, vec![])),
        _ => ("chow", (h.offer, bots::after_claim(h, 0, a).1.tiles())),
    };
    let faan = match a {
        SELF_DRAW | WIN => h.score_now(0, a == SELF_DRAW).map(|s| s.faan),
        FLOWER_WIN => Some(flower_win(h.flowers[0], &h.rules).faan),
        _ => None,
    };
    format!(
        r#"{{"action":{a},"kind":"{kind}","tile":{},"tiles":{},"label":{},"zh":{},"faan":{}}}"#,
        or_null(code(tile)),
        list(tiles),
        json_str(&label),
        json_str(&zh),
        or_null(faan)
    )
}

/// Concealed tiles at the end of the hand, without the winning tile.
fn shown_hand(h: &Hand, seat: usize) -> Counts {
    let mut hand = h.hands[seat];
    for w in h.wins().filter(|w| w.seat as usize == seat && w.from == NONE && w.tile < FIRST_BONUS) {
        hand[w.tile as usize] -= 1;
    }
    hand
}

fn result_json(h: &Hand) -> String {
    let wins = h.wins().map(|w| {
        let s = w.seat as usize;
        let items = w.score.items().iter().map(|&(item, faan)| {
            let (id, zh, jyut, en) = item.text();
            format!(r#"{{"id":"{id}","en":{},"zh":"{zh}","jyut":"{jyut}","faan":{faan}}}"#, json_str(en))
        });
        format!(
            concat!(
                r#"{{"seat":{},"from":{},"self_draw":{},"tile":{},"hand":{},"melds":{},"flowers":{},"#,
                r#""faan":{},"raw_faan":{},"limit":{},"pays":{},"liable":{},"items":{}}}"#
            ),
            s,
            or_null(code(w.from)),
            w.from == NONE,
            or_null(code(w.tile)),
            list(tiles_of(&shown_hand(h, s))),
            melds_json(h, s),
            flowers(h.flowers[s]),
            w.score.faan,
            w.score.raw,
            w.score.limit,
            list(w.pays),
            or_null(code(w.liable)),
            list(items)
        )
    });
    let wins: Vec<String> = wins.collect();
    format!(
        r#"{{"kind":"{}","wins":{},"deltas":{},"hands":{}}}"#,
        if wins.is_empty() { "draw" } else { "win" },
        list(wins),
        list(h.chips),
        list((0..4).map(|s| list(tiles_of(&shown_hand(h, s)))))
    )
}

fn move_json(h: &Hand, m: &coach::Move) -> String {
    let (label, zh) = action_text(h, m.action);
    let danger = m.danger.as_ref().map(|d| {
        let reasons = list(d.reasons.iter().map(|r| json_str(r)));
        format!(r#"{{"level":"{}","pct":{:.1},"reasons":{reasons}}}"#, d.level, d.pct)
    });
    let waits = m.waits.iter().map(|w| {
        format!(r#"{{"tile":{},"left":{},"faan":{},"self_draw_only":{}}}"#, w.tile, w.left, w.faan, w.self_draw_only)
    });
    format!(
        concat!(
            r#"{{"action":{},"label":{},"zh":{},"grade":"{:?}","ev":{},"win_pct":{:.1},"deal_in_pct":{:.1},"#,
            r#""distance_before":{},"distance_after":{},"ukeire":{},"improves":{},"waits":{},"danger":{},"chips":{},"why":{}}}"#
        ),
        m.action,
        json_str(&label),
        json_str(&zh),
        m.grade,
        json_f64((m.ev * 100.0).round() / 100.0),
        m.win_pct,
        m.deal_in_pct,
        or_null(m.before),
        or_null(m.after),
        crate::plan::total(&m.improves),
        list(m.improves.iter().map(|(t, n)| format!(r#"{{"tile":{t},"left":{n}}}"#))),
        list(waits),
        or_null(danger),
        list(m.chips.iter().map(|(tone, text)| format!(r#"{{"tone":"{tone}","text":{}}}"#, json_str(text)))),
        json_str(&m.why)
    )
}

fn advice_json(h: &Hand, a: &Advice) -> String {
    let opponents = a.opponents.iter().map(|t| {
        format!(
            r#"{{"seat":{},"ready_pct":{:.0},"threat":"{}","suit":{},"cues":{}}}"#,
            t.seat,
            t.ready_pct,
            t.level,
            or_null(t.suit.map(|s| json_str(&SUIT_EN[s].to_lowercase()))),
            list(t.cues.iter().map(|c| json_str(c)))
        )
    });
    format!(
        r#"{{"distance":{},"summary":{},"plan":{{"en":{},"zh":"{}","faan":{},"legal":{}}},"moves":{},"opponents":{}}}"#,
        or_null(a.distance),
        json_str(&a.summary),
        json_str(&a.plan.en),
        a.plan.zh,
        a.plan.faan,
        a.plan.legal,
        list(a.moves.iter().map(|m| move_json(h, m))),
        list(opponents)
    )
}

fn last_move_json(h: &Hand, a: &Advice, action: Action) -> Option<String> {
    let (played, best) = (a.find(action)?, &a.moves[0]);
    let loss = (best.ev - played.ev).max(0.0);
    let text = if played.action == best.action {
        format!("Best move. {}", played.why)
    } else if matches!(played.grade, Grade::Best | Grade::Good) {
        format!("{} is about as good as {}.", action_text(h, played.action).0, action_text(h, best.action).0)
    } else {
        played.why.clone()
    };
    Some(format!(
        r#"{{"played":{},"best":{},"grade":"{:?}","ev_loss":{:.2},"text":{}}}"#,
        move_json(h, played),
        move_json(h, best),
        played.grade,
        loss,
        json_str(&text)
    ))
}

fn puzzle_json(p: &Puzzle, solved: bool) -> String {
    format!(
        r#"{{"id":"{}","title":{},"category":"{}","level":{},"prompt":{},"hint":{},"solved":{solved}}}"#,
        p.id,
        json_str(p.title),
        p.category,
        p.level,
        json_str(p.prompt),
        json_str(p.hint)
    )
}

#[derive(Default)]
pub struct Engine {
    session: Option<Session>,
    /// The game left by a branch, puzzle or demo.
    parked: Option<Session>,
}

impl Engine {
    pub fn handle_json(&mut self, request: &str) -> String {
        let reply = parse_json(request).and_then(|req| self.handle(&req));
        reply.unwrap_or_else(|e| format!(r#"{{"ok":false,"error":{}}}"#, json_str(&e)))
    }

    fn handle(&mut self, req: &JsonVal) -> Reply {
        match req.get_str("cmd").ok_or("missing cmd")? {
            "info" => Ok(self.info()),
            "new_game" => self.new_game(req, Mode::Play),
            "watch_game" => self.new_game(req, Mode::Watch),
            "step" => self.step(req),
            "next_hand" => self.next_hand(),
            "analyze" => self.analyze(),
            "resign" => self.resign(),
            "review" => self.review(),
            "branch_from" => self.branch_from(req),
            "resume" => self.resume(),
            "watch_step" => self.watch_step(req),
            "take_over" => self.take_over(),
            "list_puzzles" => Ok(list_puzzles()),
            "start_puzzle" => self.start_puzzle(req),
            "solve_puzzle" => self.solve_puzzle(req),
            "reveal_puzzle" => self.reveal_puzzle(),
            other => Err(format!("unknown cmd {other}")),
        }
    }

    fn current(&mut self) -> Result<&mut Session, String> {
        self.session.as_mut().ok_or_else(|| "no game yet".into())
    }

    fn info(&self) -> String {
        let tiles = (0..ALL_KINDS as u8).map(|t| {
            format!(r#"{{"code":{t},"en":{},"zh":"{}","jyut":"{}"}}"#, json_str(&name_en(t)), name_zh(t), name_jyut(t))
        });
        let faan = Item::ALL.iter().map(|i| {
            let (id, zh, jyut, en) = i.text();
            format!(r#"{{"id":"{id}","en":{},"zh":"{zh}","jyut":"{jyut}","faan":{}}}"#, json_str(en), i.worth())
        });
        format!(
            r#"{{"ok":true,"version":"{}","tiers":{},"tiles":{},"faan":{},"model_loaded":{}}}"#,
            env!("CARGO_PKG_VERSION"),
            list((0..TIERS.len()).map(|t| {
                let [classic, casual] = RATINGS.map(|r| r[t]);
                format!(r#"{{"name":{},"ratings":{{"classic":{classic},"casual":{casual}}}}}"#, json_str(TIERS[t]))
            })),
            list(tiles),
            list(faan),
            bots::model_loaded()
        )
    }

    fn new_game(&mut self, req: &JsonVal, mode: Mode) -> Reply {
        let preset = match req.get_str("preset").unwrap_or("classic") {
            "classic" => "classic",
            "casual" => "casual",
            other => return Err(format!("unknown preset {other}")),
        };
        let mut rules = if preset == "classic" { Rules::CLASSIC } else { Rules::CASUAL };
        let flag = |key: &str| req.get(key).filter(|v| **v != JsonVal::Null).map(|v| v.as_bool().ok_or(format!("{key} must be true or false"))).transpose();
        let pick = |key: &str, allowed: &[u8]| -> Result<Option<u8>, String> {
            let Some(v) = req.get(key).filter(|v| **v != JsonVal::Null) else { return Ok(None) };
            let n = v.as_f64().ok_or(format!("{key} must be a number"))?;
            allowed.iter().copied().find(|&a| a as f64 == n).map(Some).ok_or(format!("{key} must be one of {allowed:?}"))
        };
        let rated = flag("rated")?.unwrap_or(false);
        rules.flowers = flag("flowers")?.unwrap_or(rules.flowers);
        rules.length = pick("length", &[1, 4, 16])?.unwrap_or(rules.length);
        let custom = Rules {
            min_faan: pick("min_faan", &[0, 1, 3])?.unwrap_or(rules.min_faan),
            max_faan: pick("max_faan", &[8, 10, 13])?.unwrap_or(rules.max_faan),
            seven_pairs: flag("seven_pairs")?.unwrap_or(rules.seven_pairs),
            multi_win: flag("multi_win")?.unwrap_or(rules.multi_win),
            ..rules
        };
        if rated && custom != rules {
            return Err("rated matches use the preset's rules".into());
        }
        if rated && mode == Mode::Watch {
            return Err("a watched game cannot be rated".into());
        }
        let seed = req.get("seed").map_or(Some(1.0), JsonVal::as_f64).ok_or("seed must be a number")?;
        if !(0.0..9_007_199_254_740_992.0).contains(&seed) || seed.fract() != 0.0 {
            return Err("seed must be a whole number below 2^53".into());
        }
        let seed = seed as u64;
        let tier = pick("bot_tier", &[0, 1, 2, 3, 4])?.unwrap_or(2) as usize;
        let coach = flag("coach")?.unwrap_or(true) && !rated;
        let first_dealer = (Rng::from_seed(seed ^ 0xDEA1).next_u64() % 4) as u8;
        let mut beats = Beats { base: [0; 4], list: Vec::new() };
        beats.deal(&custom, first_dealer);
        let game = Match::new(custom, seed, first_dealer, &mut beats);
        let mut s = Session {
            mode,
            preset,
            game,
            tier,
            seed,
            rated,
            coach,
            resigned: false,
            ply: 0,
            bots: Rng::from_seed(seed ^ 0xB075),
            history: Vec::new(),
            advice: None,
            last_move: None,
            puzzle: None,
        };
        if mode == Mode::Play {
            s.advance(&mut beats);
            self.parked = None;
        } else {
            self.park();
        }
        if s.coach {
            s.advise();
        }
        let reply = s.snapshot(beats.list);
        self.session = Some(s);
        Ok(reply)
    }

    /// Keeps the real game aside. Demos, branches and puzzles never replace it.
    fn park(&mut self) {
        if let Some(s) = self.session.take() {
            if s.mode == Mode::Play && s.puzzle.is_none() {
                self.parked = Some(s);
            }
        }
    }

    fn step(&mut self, req: &JsonVal) -> Reply {
        let action = action_field(req)?;
        let s = self.current()?;
        if s.mode == Mode::Puzzle {
            return Err("answer a puzzle with solve_puzzle".into());
        }
        if !s.my_turn() {
            return Err("it is not your turn".into());
        }
        if !s.game.hand.legal().contains(&action) {
            return Err(format!("action {action} is not legal now"));
        }
        let advice = s.advice.take();
        s.last_move = advice.as_ref().and_then(|a| last_move_json(&s.game.hand, a, action));
        s.history.push(Record { ply: s.ply, before: s.game, action, advice });
        s.ply += 1;
        let mut beats = Beats { base: s.game.base(), list: Vec::new() };
        s.game.hand.apply(action, &mut beats);
        s.advance(&mut beats);
        if s.coach {
            s.advise();
        }
        Ok(s.snapshot(beats.list))
    }

    fn next_hand(&mut self) -> Reply {
        let s = self.current()?;
        if !matches!(s.mode, Mode::Play | Mode::Watch) {
            return Err("go back to the match with resume".into());
        }
        if !s.game.hand.is_over() || s.match_over() {
            return Err(if s.match_over() { "the match is over" } else { "the hand is not over" }.into());
        }
        // The next dealer is known only after the deal passes, so deal once to find out.
        let mut peek = s.game;
        peek.next_hand(&mut ());
        let mut beats = Beats { base: peek.base(), list: Vec::new() };
        beats.deal(&s.game.rules, peek.hand.dealer);
        s.game.next_hand(&mut beats);
        s.last_move = None;
        s.advice = None;
        if s.mode == Mode::Play {
            s.advance(&mut beats);
        }
        if s.coach {
            s.advise();
        }
        Ok(s.snapshot(beats.list))
    }

    fn analyze(&mut self) -> Reply {
        let s = self.current()?;
        if s.secret() {
            return Err("the coach is off during a rated match".into());
        }
        if s.mode == Mode::Puzzle {
            return Err("use reveal_puzzle for a puzzle".into());
        }
        s.advise();
        Ok(s.snapshot(Vec::new()))
    }

    fn resign(&mut self) -> Reply {
        let s = self.current()?;
        if s.mode != Mode::Play || s.match_over() {
            return Err("there is no match to resign".into());
        }
        s.resigned = true;
        Ok(s.snapshot(Vec::new()))
    }

    /// Grades a few decisions per call, so the page stays responsive. `pending` says how many remain.
    fn review(&mut self) -> Reply {
        const AT_ONCE: usize = 4;
        let s = self.current()?;
        if s.secret() {
            return Err("review opens when the rated match ends".into());
        }
        let (hand_no, done) = (s.game.hand_no, s.game.hand.is_over() || s.resigned);
        let seed = s.seed;
        let mut budget = AT_ONCE;
        let mut pending = 0;
        let mut rows = Vec::new();
        let (mut marks, mut graded) = (0.0, 0);
        let mut counts = [0; 5];
        for r in s.history.iter_mut().filter(|r| done || r.before.hand_no < hand_no) {
            let h = &r.before.hand;
            let forced = h.legal().len() == 1;
            if !forced && r.advice.is_none() {
                if budget == 0 {
                    pending += 1;
                    continue;
                }
                budget -= 1;
                r.advice = Some(coach::advise(h, 1, seed ^ (r.ply as u64 + 1).wrapping_mul(0x9E37_79B9)));
            }
            let label = |a: Action| json_str(&action_text(h, a).0);
            let (best, grade, loss, why) = match &r.advice {
                Some(a) => {
                    let (played, best) = (a.find(r.action).unwrap(), &a.moves[0]);
                    (best.action, played.grade, (best.ev - played.ev).max(0.0), played.why.clone())
                }
                None => (r.action, Grade::Best, 0.0, "The only legal move.".into()),
            };
            if !forced {
                marks += grade.marks();
                graded += 1;
                counts[grade as usize] += 1;
            }
            rows.push(format!(
                r#"{{"ply":{},"hand":{},"forced":{forced},"played":{{"action":{},"label":{}}},"best":{{"action":{best},"label":{}}},"grade":"{grade:?}","ev_loss":{loss:.2},"why":{}}}"#,
                r.ply,
                r.before.hand_no + 1,
                r.action,
                label(r.action),
                label(best),
                json_str(&why)
            ));
        }
        let accuracy = (graded > 0).then(|| format!("{:.1}", 100.0 * marks / graded as f64));
        let counts = Grade::ALL.map(|g| format!(r#""{g:?}":{}"#, counts[g as usize])).join(",");
        Ok(format!(
            r#"{{"ok":true,"pending":{pending},"accuracy_pct":{},"counts":{{{counts}}},"decisions":{}}}"#,
            or_null(accuracy),
            list(rows)
        ))
    }

    fn branch_from(&mut self, req: &JsonVal) -> Reply {
        let ply = req.get("ply").and_then(JsonVal::as_f64).ok_or("missing ply")?;
        let s = self.session.as_ref().filter(|s| s.mode == Mode::Play).or(self.parked.as_ref()).ok_or("no game yet")?;
        if s.secret() {
            return Err("branches open when the rated match ends".into());
        }
        let r = s.history.iter().find(|r| r.ply as f64 == ply).ok_or("no such move")?;
        let ply = r.ply;
        if r.before.hand_no == s.game.hand_no && !s.game.hand.is_over() && !s.resigned {
            return Err("finish the hand before replaying it".into());
        }
        let mut branch = Session {
            mode: Mode::Branch,
            game: r.before,
            ply,
            coach: true,
            rated: false,
            resigned: false,
            // A new line of play, so the bots may choose differently.
            bots: Rng::from_seed(s.seed ^ 0xB4A2 ^ ply as u64),
            history: Vec::new(),
            advice: r.advice.clone(),
            last_move: None,
            ..s.clone()
        };
        branch.advise();
        self.park();
        let reply = branch.snapshot(Vec::new());
        self.session = Some(branch);
        Ok(reply)
    }

    fn resume(&mut self) -> Reply {
        if let Some(s) = self.parked.take() {
            self.session = Some(s);
        } else if self.session.as_ref().map_or(true, |s| s.mode != Mode::Play) {
            return Err("there is no game to go back to".into());
        }
        Ok(self.session.as_ref().unwrap().snapshot(Vec::new()))
    }

    fn watch_step(&mut self, req: &JsonVal) -> Reply {
        let until_fork = req.get("until_fork").and_then(JsonVal::as_bool).unwrap_or(false);
        let s = self.current()?;
        if s.mode != Mode::Watch {
            return Err("nobody is being watched".into());
        }
        if s.game.hand.is_over() {
            return Err("the hand is over".into());
        }
        let mut beats = Beats { base: s.game.base(), list: Vec::new() };
        loop {
            let action = s.bot_action();
            s.game.hand.apply(action, &mut beats);
            if !until_fork || s.game.hand.is_over() || is_fork(&s.game.hand) {
                break;
            }
        }
        Ok(s.snapshot(beats.list))
    }

    fn take_over(&mut self) -> Reply {
        let s = self.current()?;
        if s.mode != Mode::Watch {
            return Err("nobody is being watched".into());
        }
        s.mode = Mode::Play;
        let mut beats = Beats { base: s.game.base(), list: Vec::new() };
        s.advance(&mut beats);
        if s.coach {
            s.advise();
        }
        let reply = s.snapshot(beats.list);
        self.parked = None;
        Ok(reply)
    }

    fn start_puzzle(&mut self, req: &JsonVal) -> Reply {
        let id = req.get_str("id").ok_or("missing id")?;
        let p = puzzles::ALL.iter().find(|p| p.id == id).ok_or("no such puzzle")?;
        let hand = p.position();
        let s = Session {
            mode: Mode::Puzzle,
            preset: if hand.rules.casual { "casual" } else { "classic" },
            game: Match::single(hand),
            tier: 3,
            seed: 0,
            rated: false,
            coach: false,
            resigned: false,
            ply: 0,
            bots: Rng::from_seed(0),
            history: Vec::new(),
            advice: None,
            last_move: None,
            puzzle: Some((p, false)),
        };
        self.park();
        let reply = s.snapshot(Vec::new());
        self.session = Some(s);
        Ok(reply)
    }

    fn puzzle(&mut self) -> Result<(&mut Session, &'static Puzzle), String> {
        let s = self.current()?;
        let (p, _) = s.puzzle.ok_or("no puzzle is open")?;
        Ok((s, p))
    }

    fn solve_puzzle(&mut self, req: &JsonVal) -> Reply {
        let action = action_field(req)?;
        let (s, p) = self.puzzle()?;
        if !s.game.hand.legal().contains(&action) {
            return Err(format!("action {action} is not legal now"));
        }
        let correct = p.answers.contains(&action);
        if correct {
            s.puzzle = Some((p, true));
        }
        let message = if correct { p.explanation.to_string() } else { format!("Not this one. {}", p.hint) };
        Ok(format!(r#"{{"ok":true,"correct":{correct},"played":{action},"message":{}}}"#, json_str(&message)))
    }

    fn reveal_puzzle(&mut self) -> Reply {
        let (s, p) = self.puzzle()?;
        s.advise();
        let h = &s.game.hand;
        let moves = list(s.advice.as_ref().unwrap().moves.iter().map(|m| move_json(h, m)));
        Ok(format!(
            r#"{{"ok":true,"solution":{},"label":{},"explanation":{},"moves":{moves}}}"#,
            p.answers[0],
            json_str(&action_text(h, p.answers[0]).0),
            json_str(p.explanation)
        ))
    }
}

/// Whether seat 0 has an interesting choice: a claim, a kong, a win, or two discards that are nearly equal.
fn is_fork(h: &Hand) -> bool {
    if h.to_move() != 0 {
        return false;
    }
    if h.phase != Phase::Turn || h.legal().iter().any(|&a| a >= CONCEALED_KONG) {
        return true;
    }
    let ranked = bots::rank_discards(h, 0, &h.hands[0], h.melds(0), &bots::style(3));
    ranked.len() > 1 && ranked[1].value > 0.9 * ranked[0].value
}

fn action_field(req: &JsonVal) -> Result<Action, String> {
    let n = req.get("action").and_then(JsonVal::as_f64).ok_or("missing action")?;
    if n.fract() != 0.0 || !(0.0..ACTIONS as f64).contains(&n) {
        return Err("action must be a code from legal_actions".into());
    }
    Ok(n as Action)
}

fn list_puzzles() -> String {
    let rows = puzzles::ALL.iter().map(|p| {
        format!(r#"{{"id":"{}","title":{},"category":"{}","level":{}}}"#, p.id, json_str(p.title), p.category, p.level)
    });
    format!(r#"{{"ok":true,"puzzles":{}}}"#, list(rows))
}

#[cfg(target_arch = "wasm32")]
mod exports {
    use super::Engine;
    use std::alloc::{alloc_zeroed, dealloc, Layout};
    use std::cell::RefCell;

    thread_local! {
        static ENGINE: RefCell<Engine> = RefCell::new(Engine::default());
    }

    fn buffer(len: usize) -> Option<Layout> {
        Layout::array::<u8>(len).ok().filter(|l| l.size() > 0)
    }

    /// Room for a request or a model. Null if `len` is 0.
    #[no_mangle]
    pub extern "C" fn mj_wasm_alloc(len: usize) -> *mut u8 {
        // SAFETY: the layout is never empty.
        buffer(len).map_or(std::ptr::null_mut(), |l| unsafe { alloc_zeroed(l) })
    }

    /// Frees a buffer from `mj_wasm_alloc` or `mj_wasm_call`.
    ///
    /// # Safety
    /// `ptr` must come from one of those calls with this same `len`, and be freed only once.
    #[no_mangle]
    pub unsafe extern "C" fn mj_wasm_free(ptr: *mut u8, len: usize) {
        if let Some(layout) = buffer(len).filter(|_| !ptr.is_null()) {
            dealloc(ptr, layout);
        }
    }

    /// Loads the network for the top tier. Returns 0, or a negative number if the file is unusable.
    ///
    /// # Safety
    /// `ptr` must be readable for `len` bytes. The bytes are copied.
    #[no_mangle]
    pub unsafe extern "C" fn mj_wasm_load_model(ptr: *const u8, len: usize) -> i32 {
        if ptr.is_null() || len == 0 {
            return -1;
        }
        crate::bots::load_model(std::slice::from_raw_parts(ptr, len)).map_or(-2, |()| 0)
    }

    /// Answers the UTF-8 JSON request at `ptr` with a pointer (high 32 bits) and length.
    ///
    /// # Safety
    /// `ptr` must be readable for `len` bytes.
    #[no_mangle]
    pub unsafe extern "C" fn mj_wasm_call(ptr: *const u8, len: usize) -> u64 {
        let request = if ptr.is_null() { &[][..] } else { std::slice::from_raw_parts(ptr, len) };
        let request = String::from_utf8_lossy(request);
        let reply = ENGINE.with(|e| e.borrow_mut().handle_json(&request)).into_bytes().into_boxed_slice();
        let len = reply.len() as u64;
        (Box::into_raw(reply) as *mut u8 as u64) << 32 | len
    }
}
