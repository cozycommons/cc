//! JSON engine for the browser: games against five bot tiers, live coaching, game review, what-if
//! branches and puzzles.
//!
//! JavaScript writes a UTF-8 request into a buffer from `md_wasm_alloc` and passes it to `md_wasm_call`.
//! The reply is a new buffer, packed as `pointer << 32 | length` (a `BigInt` in JavaScript). The caller
//! frees both with `md_wasm_free`. Native code and tests call `handle_json` directly.
//!
//! The human always sits at seat 0. Replies hold only what that player may know. A game that is left for
//! a branch or a puzzle is parked: `review` and `branch_from` still refer to it and `resume` returns to it.

use crate::apex::{ApexBot, ApexProfile};
use crate::bots::{Bot, GenomeBot, GreedyBot, RandomBot, StrategyGenome};
use crate::cards::{CardDef, CardKind, Color, Ruleset};
use crate::coach::{accuracy_pct, action_label, color_name, humanize, radar_json, top_moves_json, verdict};
use crate::coach::{CoachReport, Grade, MoveLine, OpponentRead};
use crate::describe::{card_display_name, describe_action, describe_decision, describe_effect};
use crate::json::{json_f64, json_str, parse_json, JsonVal};
use crate::puzzles::{Puzzle, PUZZLES};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PlayerState};
use crate::suphx_net::{DealFishBot, Rating, SuphxNet};
use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::cell::RefCell;
use std::sync::Arc;

const NAMES: [&str; 4] = ["You", "Juniper", "Clover", "Poppy"];
/// Largest whole number a JavaScript `number` holds exactly.
const MAX_JS_INT: f64 = 9_007_199_254_740_991.0;

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

struct Tier {
    name: &'static str,
    elo: u32,
    about: &'static str,
}

const TIERS: [Tier; 5] = [
    Tier { name: "Casual", elo: 1000, about: "Plays the obvious card, and often a random one." },
    Tier { name: "Club", elo: 1250, about: "Builds sets and charges rent sensibly, with regular slips." },
    Tier { name: "Strategist", elo: 1450, about: "Plans whole turns, but falls for tempting moves." },
    Tier { name: "Apex Champion", elo: 1600, about: "The planner tuned separately for every ruleset and table size." },
    Tier { name: "DealFish Neural", elo: 1750, about: "The champion planner steered by a neural network, or with deeper search until one is loaded." },
];

/// Plays `other` instead of `main` for a share `slip` of its decisions.
struct Slips {
    main: Box<dyn Bot>,
    other: Box<dyn Bot>,
    slip: f64,
}

impl Bot for Slips {
    fn name(&self) -> &str {
        self.main.name()
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        let bot = if rng.next_f64() < self.slip { &self.other } else { &self.main };
        bot.choose_action(state, legal, rng)
    }
}

pub fn tier_bot(tier: usize, ruleset: Ruleset, players: usize, net: Option<Arc<SuphxNet>>) -> Box<dyn Bot> {
    match tier {
        0 => Box::new(Slips { main: Box::new(GreedyBot), other: Box::new(RandomBot), slip: 0.75 }),
        1 => {
            let main = Box::new(GenomeBot::new("club", StrategyGenome::balanced()));
            Box::new(Slips { main, other: Box::new(RandomBot), slip: 0.4 })
        }
        2 => {
            let profile = ApexProfile::untuned(ruleset, players);
            let main = Box::new(ApexBot::new("strategist", 0).with_profile(profile).with_plan_budget(120));
            Box::new(Slips { main, other: Box::new(GreedyBot), slip: 0.7 })
        }
        3 => Box::new(ApexBot::new("champion", 0)),
        _ => match net {
            Some(net) => Box::new(DealFishBot::new("dealfish", Some(net), ApexBot::new("planner", 0))),
            None => Box::new(ApexBot::new("dealfish", 128).with_plan_budget(720)),
        },
    }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Game,
    Puzzle,
    Branch,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Mode::Game => "game",
            Mode::Puzzle => "puzzle",
            Mode::Branch => "branch",
        }
    }
}

/// One human decision, with everything needed to review it or play on from it.
struct Decision {
    state: GameState,
    rngs: Vec<Rng>,
    /// There was only one legal move, so it says nothing about skill.
    forced: bool,
    played_label: String,
    best_label: String,
    played_wp: f64,
    best_wp: f64,
    grade: Grade,
    why: String,
    top_moves: Vec<MoveLine>,
    radar: Vec<OpponentRead>,
}

impl Decision {
    fn delta_wp(&self) -> f64 {
        self.played_wp - self.best_wp
    }
}

/// The engine's look at the position the human is deciding.
struct View {
    legal: Vec<Action>,
    rating: Rating,
    report: CoachReport,
}

struct Session {
    mode: Mode,
    tier: usize,
    seed: u64,
    rated: bool,
    coach: bool,
    state: GameState,
    /// One stream per seat, so a branch replays bots exactly.
    rngs: Vec<Rng>,
    names: Vec<String>,
    events: Vec<String>,
    /// Human decisions before this position.
    ply: usize,
    decisions: Vec<Decision>,
    view: Option<View>,
    puzzle: Option<&'static Puzzle>,
}

impl Session {
    fn new(mode: Mode, tier: usize, seed: u64, state: GameState) -> Self {
        let players = state.num_players;
        Self {
            mode,
            tier,
            seed,
            rated: false,
            coach: false,
            state,
            rngs: (0..players as u64).map(|p| Rng::from_seed(seed ^ (p + 1).wrapping_mul(0xA076_1D64_78BD_642F))).collect(),
            names: seat_names(players),
            events: Vec::new(),
            ply: 0,
            decisions: Vec::new(),
            view: None,
            puzzle: None,
        }
    }

    fn my_move(&self) -> bool {
        !self.state.is_terminal() && self.state.decision_player() == 0
    }

    fn rate(&self, models: &Models, legal: &[Action], focus: &[Action]) -> Rating {
        let net = models.get(self.state.ruleset, self.state.num_players);
        DealFishBot::new("coach", net, ApexBot::new("planner", 0)).rate(&self.state, legal, focus)
    }

    fn look(&mut self, models: &Models) -> &View {
        if self.view.is_none() {
            let legal = self.state.legal_actions();
            let rating = self.rate(models, &legal, &[]);
            let report = CoachReport::new(&self.state, &legal, &rating, &self.names);
            self.view = Some(View { legal, rating, report });
        }
        self.view.as_ref().expect("just filled")
    }

    /// Grades and records the human's choice, plays it, then lets the bots answer.
    fn play(&mut self, models: &Models, index: usize) {
        self.look(models);
        let View { legal, mut rating, mut report } = self.view.take().expect("just filled");
        let action = legal[index];
        if !rating.deep[index] {
            rating = self.rate(models, &legal, &[action]);
            report = CoachReport::new(&self.state, &legal, &rating, &self.names);
        }
        let label = |i: usize| action_label(&self.state, legal[i], &self.names);
        // Identical cards are the same move.
        let best = if rating.twin[index] == rating.twin[rating.best] { index } else { rating.best };
        self.decisions.push(Decision {
            state: self.state.clone(),
            rngs: self.rngs.clone(),
            forced: legal.len() == 1,
            played_label: label(index),
            best_label: label(best),
            played_wp: rating.move_wp[index],
            best_wp: rating.win_prob,
            grade: Grade::of(rating.move_wp[index] - rating.win_prob),
            why: verdict(&self.state, &legal, &rating, index, &self.names),
            top_moves: report.top_moves,
            radar: report.opponent_radar,
        });
        self.ply += 1;
        self.events.clear();
        self.apply(action);
        self.run_bots(models);
    }

    fn run_bots(&mut self, models: &Models) {
        let net = models.get(self.state.ruleset, self.state.num_players);
        let bot = tier_bot(self.tier, self.state.ruleset, self.state.num_players, net);
        while !self.state.is_terminal() && !self.my_move() {
            let seat = self.state.decision_player();
            let legal = self.state.legal_actions();
            if legal.is_empty() {
                break;
            }
            let action = bot.choose_action(&self.state, &legal, &mut self.rngs[seat]);
            self.apply(action);
        }
    }

    fn apply(&mut self, action: Action) {
        let seat = self.state.decision_player();
        // Letting something happen is not announced for bots: only a player who holds a Just Say No is asked.
        if seat == 0 || action != Action::AcceptEffect {
            self.events.push(format!("{}: {}", self.names[seat], action_label(&self.state, action, &self.names)));
        }
        let table = |s: &GameState| -> Vec<([bool; 10], usize)> {
            let full = |p: &PlayerState| Color::ALL.map(|c| p.is_complete_set(c, &s.catalog));
            s.players.iter().map(|p| (full(p), p.debt_owed_to.len())).collect()
        };
        let before = table(&self.state);
        self.state.step(action);
        for (seat, (old, new)) in before.iter().zip(table(&self.state)).enumerate() {
            let (who, you) = (&self.names[seat], seat == 0);
            for c in Color::ALL {
                match (old.0[c.idx()], new.0[c.idx()]) {
                    (false, true) => {
                        self.events.push(format!("{who} complete{} {}", if you { "" } else { "s" }, color_name(c)))
                    }
                    (true, false) => self.events.push(format!(
                        "{who} no longer {} a full {} set",
                        if you { "have" } else { "has" },
                        color_name(c)
                    )),
                    _ => {}
                }
            }
            if new.1 > old.1 {
                self.events.push(format!("{who} now owe{} a Debt Chip", if you { "" } else { "s" }));
            }
        }
        if let Some(w) = self.state.winner {
            self.events.push(format!("{} win{} the game", self.names[w], if w == 0 { "" } else { "s" }));
        } else if self.state.is_draw {
            self.events.push("The turn limit ends the game in a draw".into());
        }
    }
}

fn seat_names(players: usize) -> Vec<String> {
    NAMES[..players].iter().map(|n| n.to_string()).collect()
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/// Loaded networks, at most one per ruleset and table size.
#[derive(Default)]
struct Models(Vec<Arc<SuphxNet>>);

impl Models {
    fn get(&self, ruleset: Ruleset, players: usize) -> Option<Arc<SuphxNet>> {
        self.0.iter().find(|n| n.ruleset == ruleset && n.num_players == players).cloned()
    }

    fn insert(&mut self, net: SuphxNet) {
        self.0.retain(|n| (n.ruleset, n.num_players) != (net.ruleset, net.num_players));
        self.0.push(Arc::new(net));
    }
}

#[derive(Default)]
struct Engine {
    models: Models,
    session: Option<Session>,
    /// The real game while a branch or puzzle is on screen.
    parked: Option<Session>,
}

type Reply = Result<String, String>;

impl Engine {
    fn handle(&mut self, request: &str) -> Reply {
        let req = parse_json(request)?;
        match req.get_str("cmd").ok_or("cmd is missing")? {
            "info" => Ok(self.info()),
            "new_game" => self.new_game(&req),
            "step" => self.step(&req),
            "analyze" => self.analyze(),
            "review" => self.review(),
            "branch_from" => self.branch_from(&req),
            "resume" => self.resume(),
            "start_puzzle" => self.start_puzzle(&req),
            "solve_puzzle" => self.solve_puzzle(&req),
            other => Err(format!("unknown cmd {other}")),
        }
    }

    fn info(&self) -> String {
        let models = list(&self.models.0, |n| {
            format!(
                r#"{{"ruleset":{},"players":{},"quant":{},"hidden":{},"blocks":{}}}"#,
                json_str(n.ruleset.name()),
                n.num_players,
                json_str(n.quant.name()),
                n.hidden,
                n.blocks
            )
        });
        let tiers: Vec<String> = TIERS
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let (name, about) = (json_str(t.name), json_str(t.about));
                format!(r#"{{"tier":{i},"name":{name},"elo":{},"description":{about}}}"#, t.elo)
            })
            .collect();
        let puzzles = list(&PUZZLES, |p| {
            format!(
                r#"{{"id":{},"title":{},"category":{},"ruleset":{},"players":{},"prompt":{}}}"#,
                json_str(p.id),
                json_str(p.title),
                json_str(p.category),
                json_str(p.ruleset.name()),
                p.players,
                json_str(&humanize(p.prompt, &seat_names(p.players)))
            )
        });
        format!(r#"{{"ok":true,"loaded_models":{models},"bot_tiers":[{}],"puzzles":{puzzles}}}"#, tiers.join(","))
    }

    fn new_game(&mut self, req: &JsonVal) -> Reply {
        let ruleset = match req.get_str("ruleset") {
            Some("classic") => Ruleset::Classic,
            Some("no_mercy") => Ruleset::NoMercy,
            _ => return Err("ruleset must be classic or no_mercy".into()),
        };
        let players = whole(req, "players")?;
        if !(2..=4).contains(&players) {
            return Err("players must be 2, 3 or 4".into());
        }
        let tier = whole(req, "bot_tier")?;
        if tier >= TIERS.len() as u64 {
            return Err("bot_tier must be 0 to 4".into());
        }
        let seed = match req.get("seed") {
            Some(JsonVal::Str(s)) => s.parse().map_err(|_| "seed must be a whole number")?,
            _ => whole(req, "seed")?,
        };
        let (rated, coach) = (flag(req, "rated", false)?, flag(req, "coach", false)?);
        let mut game = Session::new(Mode::Game, tier as usize, seed, GameState::new(ruleset, players as usize, seed));
        (game.rated, game.coach) = (rated, coach);
        game.run_bots(&self.models);
        self.parked = None;
        self.session = Some(game);
        Ok(self.snapshot())
    }

    fn step(&mut self, req: &JsonVal) -> Reply {
        let session = self.session.as_mut().ok_or("no game in progress")?;
        if session.mode == Mode::Puzzle {
            return Err("this is a puzzle, answer it with solve_puzzle".into());
        }
        let index = legal_index(session, req)?;
        session.play(&self.models, index);
        Ok(self.snapshot())
    }

    fn analyze(&mut self) -> Reply {
        let session = self.session.as_mut().filter(|s| s.my_move()).ok_or("there is no decision to analyze")?;
        let names = session.names.clone();
        Ok(format!(r#"{{"ok":true,"coach":{}}}"#, session.look(&self.models).report.to_json(&names)))
    }

    /// The real game, whatever is on screen.
    fn game(&self) -> Result<&Session, String> {
        let on_screen = self.session.as_ref().filter(|s| s.mode == Mode::Game);
        on_screen.or(self.parked.as_ref()).ok_or_else(|| "no game to look back on".into())
    }

    fn review(&self) -> Reply {
        let game = self.game()?;
        let judged: Vec<&Decision> = game.decisions.iter().filter(|d| !d.forced).collect();
        let lost: f64 = judged.iter().map(|d| -d.delta_wp()).sum();
        let counts = Grade::ALL.map(|g| {
            let n = judged.iter().filter(|d| d.grade == g).count();
            format!(r#""{}":{n}"#, g.name().to_lowercase())
        });
        let rows = |row: &dyn Fn(usize, &Decision) -> String| {
            let rows: Vec<String> = game.decisions.iter().enumerate().map(|(ply, d)| row(ply, d)).collect();
            rows.join(",")
        };
        let timeline = rows(&|ply, d| {
            let (wp, grade) = (json_f64(d.played_wp), json_str(d.grade.name()));
            format!(r#"{{"ply":{ply},"turn":{},"wp":{wp},"grade":{grade}}}"#, d.state.turn_number)
        });
        let decisions = rows(&|ply, d| {
            format!(
                r#"{{"ply":{ply},"turn":{},"forced":{},"played_label":{},"best_label":{},"played_wp":{},"best_wp":{},"delta_wp":{},"grade":{},"why":{},"top_moves":{},"opponent_radar":{}}}"#,
                d.state.turn_number,
                d.forced,
                json_str(&d.played_label),
                json_str(&d.best_label),
                json_f64(d.played_wp),
                json_f64(d.best_wp),
                json_f64(d.delta_wp()),
                json_str(d.grade.name()),
                json_str(&d.why),
                top_moves_json(&d.top_moves),
                radar_json(&d.radar, &game.names)
            )
        });
        Ok(format!(
            r#"{{"ok":true,"review":{{"accuracy_pct":{},"counts":{{{}}},"wp_timeline":[{timeline}],"decisions":[{decisions}]}}}}"#,
            json_f64(accuracy_pct(lost / judged.len().max(1) as f64)),
            counts.join(",")
        ))
    }

    fn branch_from(&mut self, req: &JsonVal) -> Reply {
        let ply = whole(req, "ply")?;
        let game = self.game()?;
        let coach = flag(req, "coach", game.coach)?;
        let from = game.decisions.get(ply as usize).ok_or("the game has no decision at that ply")?;
        let mut branch = Session::new(Mode::Branch, game.tier, game.seed, from.state.clone());
        branch.rngs = from.rngs.clone();
        (branch.ply, branch.coach) = (ply as usize, coach);
        self.show(branch);
        Ok(self.snapshot())
    }

    /// Puts `side` on screen, parking the real game if it is there now.
    fn show(&mut self, side: Session) {
        if let Some(game) = self.session.replace(side).filter(|s| s.mode == Mode::Game) {
            self.parked = Some(game);
        }
    }

    fn resume(&mut self) -> Reply {
        if let Some(game) = self.parked.take() {
            self.session = Some(game);
        } else if !self.session.as_ref().is_some_and(|s| s.mode == Mode::Game) {
            return Err("no game to resume".into());
        }
        Ok(self.snapshot())
    }

    fn start_puzzle(&mut self, req: &JsonVal) -> Reply {
        let id = req.get_str("puzzle_id").ok_or("puzzle_id is missing")?;
        let puzzle = Puzzle::find(id).ok_or("unknown puzzle_id")?;
        let mut session = Session::new(Mode::Puzzle, 3, 0, puzzle.state());
        session.puzzle = Some(puzzle);
        self.show(session);
        Ok(self.snapshot())
    }

    /// Judges an answer. The position stays as it is, so a wrong answer can be tried again.
    fn solve_puzzle(&mut self, req: &JsonVal) -> Reply {
        let session = self.session.as_ref().ok_or("no puzzle in progress")?;
        let puzzle = session.puzzle.ok_or("no puzzle in progress")?;
        let index = legal_index(session, req)?;
        let state = &session.state;
        let legal = state.legal_actions();
        let correct = puzzle.is_solution(state, legal[index]);
        let solution = if correct {
            index
        } else {
            legal.iter().position(|&a| puzzle.is_solution(state, a)).ok_or("the puzzle has no answer")?
        };
        let label = |i: usize| json_str(&action_label(state, legal[i], &session.names));
        Ok(format!(
            r#"{{"ok":true,"puzzle_id":{},"correct":{correct},"played_label":{},"solution_idx":{solution},"solution_label":{},"explanation":{},"snapshot":{}}}"#,
            json_str(puzzle.id),
            label(index),
            label(solution),
            json_str(&humanize(puzzle.explanation, &session.names)),
            self.snapshot()
        ))
    }

    fn load_model(&mut self, ruleset: Ruleset, players: usize, data: &[u8]) -> Result<(), i32> {
        let net = SuphxNet::from_bytes(data).map_err(|_| BAD_MODEL)?;
        if (net.ruleset, net.num_players) != (ruleset, players) {
            return Err(WRONG_TABLE);
        }
        self.models.insert(net);
        for session in [&mut self.session, &mut self.parked].into_iter().flatten() {
            session.view = None;
        }
        Ok(())
    }
}

fn whole(req: &JsonVal, key: &str) -> Result<u64, String> {
    let n = req.get(key).and_then(JsonVal::as_f64).ok_or_else(|| format!("{key} is missing"))?;
    if n.fract() != 0.0 || !(0.0..=MAX_JS_INT).contains(&n) {
        return Err(format!("{key} must be a whole number a JavaScript number can hold"));
    }
    Ok(n as u64)
}

fn flag(req: &JsonVal, key: &str, default: bool) -> Result<bool, String> {
    match req.get(key) {
        None | Some(JsonVal::Null) => Ok(default),
        Some(v) => v.as_bool().ok_or_else(|| format!("{key} must be true or false")),
    }
}

fn legal_index(session: &Session, req: &JsonVal) -> Result<usize, String> {
    let index = whole(req, "action_idx")?;
    if !session.my_move() {
        return Err("the game is over".into());
    }
    let moves = session.state.legal_actions().len();
    if index >= moves as u64 {
        return Err(format!("action_idx must be below {moves}"));
    }
    Ok(index as usize)
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

fn list<T>(items: &[T], json: impl Fn(&T) -> String) -> String {
    let items: Vec<String> = items.iter().map(json).collect();
    format!("[{}]", items.join(","))
}

fn or_null(value: Option<String>) -> String {
    value.unwrap_or_else(|| "null".into())
}

/// The fields of a card, without braces.
fn card_fields(def: &CardDef) -> String {
    let colors = match def.kind {
        CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b) => [Some(a), Some(b)],
        kind => kind.valid_colors(),
    };
    let [color, color2] = colors.map(|c| or_null(c.map(|c| json_str(c.name()))));
    let kind = format!("{:?}", def.kind);
    format!(
        r#""id":{},"name":{},"kind":{},"category":"{:?}","value":{},"color":{color},"color2":{color2}"#,
        def.id,
        json_str(&humanize(&card_display_name(def.kind), &[])),
        json_str(kind.split('(').next().unwrap_or_default()),
        def.kind.category(),
        def.bank_value
    )
}

fn cards_json(state: &GameState, ids: &[u16]) -> String {
    list(ids, |&id| format!("{{{}}}", card_fields(&state.catalog[id as usize])))
}

fn sets_json(state: &GameState, ps: &PlayerState) -> String {
    let cat = &state.catalog;
    let held: Vec<Color> = Color::ALL.into_iter().filter(|c| !ps.sets[c.idx()].is_empty()).collect();
    list(&held, |&c| {
        format!(
            r#"{{"color":{},"size":{},"count":{},"complete":{},"rent":{},"cards":{},"buildings":{}}}"#,
            json_str(c.name()),
            c.set_size(),
            ps.sets[c.idx()].len(),
            ps.is_complete_set(c, cat),
            ps.rent_for_color(c, state.ruleset, cat),
            cards_json(state, &ps.sets[c.idx()]),
            cards_json(state, &ps.buildings[c.idx()])
        )
    })
}

/// What the whole table sees of `seat`, as JSON fields without braces.
fn public_fields(state: &GameState, seat: usize) -> String {
    let ps = &state.players[seat];
    format!(
        r#""sets_complete":{},"bank_total":{},"debt_chips_avail":{},"debt_owed_to":{:?},"bank":{},"sets":{}"#,
        ps.complete_sets_count(&state.catalog),
        ps.bank_value(&state.catalog),
        ps.debt_chips_available,
        ps.debt_owed_to,
        cards_json(state, &ps.bank),
        sets_json(state, ps)
    )
}

fn decision_json(session: &Session) -> String {
    let state = &session.state;
    let (kind, prompt) = describe_decision(state);
    let due = match state.decision {
        PendingDecision::PayDebt { amount, paid, .. } => Some(amount.saturating_sub(paid).to_string()),
        _ => None,
    };
    let effect = match &state.decision {
        PendingDecision::RespondJsn { effect, .. } => {
            Some(json_str(&humanize(&describe_effect(effect, &state.catalog), &session.names)))
        }
        _ => None,
    };
    format!(
        r#"{{"kind":{},"prompt":{},"due":{},"effect":{}}}"#,
        json_str(kind),
        json_str(&humanize(&prompt, &session.names)),
        or_null(due),
        or_null(effect)
    )
}

fn legal_json(session: &Session, legal: &[Action]) -> String {
    let rows: Vec<String> = legal
        .iter()
        .enumerate()
        .map(|(idx, &a)| {
            let meta = describe_action(&session.state, a);
            format!(
                r#"{{"idx":{idx},"label":{},"group":{},"hand_idx":{},"target":{},"color":{}}}"#,
                json_str(&humanize(&meta.label, &session.names)),
                json_str(meta.category),
                or_null(meta.hand_idx.map(|h| h.to_string())),
                or_null(meta.target.map(|t| t.to_string())),
                or_null(meta.color.map(|c| json_str(c.name())))
            )
        })
        .collect();
    format!("[{}]", rows.join(","))
}

impl Engine {
    fn snapshot(&mut self) -> String {
        let session = self.session.as_mut().expect("a session is on screen");
        let my_move = session.my_move();
        let coach = (session.coach && my_move).then(|| {
            let names = session.names.clone();
            session.look(&self.models).report.to_json(&names)
        });
        let session = &*session;
        let state = &session.state;
        let legal = if my_move { state.legal_actions() } else { Vec::new() };
        let hand: Vec<String> = state.players[0]
            .hand
            .iter()
            .enumerate()
            .map(|(idx, &id)| format!(r#"{{"idx":{idx},{}}}"#, card_fields(&state.catalog[id as usize])))
            .collect();
        let hand = hand.join(",");
        let opponents: Vec<String> = (1..state.num_players)
            .map(|seat| {
                format!(
                    r#"{{"seat":{seat},"name":{},"elo":{},"hand_count":{},{}}}"#,
                    json_str(&session.names[seat]),
                    TIERS[session.tier].elo,
                    state.players[seat].hand.len(),
                    public_fields(state, seat)
                )
            })
            .collect();
        let last_grade = session.decisions.last().map(|d| {
            format!(
                r#"{{"played_label":{},"best_label":{},"delta_wp":{},"grade":{},"why":{}}}"#,
                json_str(&d.played_label),
                json_str(&d.best_label),
                json_f64(d.delta_wp()),
                json_str(d.grade.name()),
                json_str(&d.why)
            )
        });
        let puzzle = session.puzzle.map(|p| {
            format!(
                r#"{{"id":{},"title":{},"category":{},"prompt":{},"hint":{}}}"#,
                json_str(p.id),
                json_str(p.title),
                json_str(p.category),
                json_str(&humanize(p.prompt, &session.names)),
                json_str(&humanize(p.hint, &session.names))
            )
        });
        let top_discard = state.discard_pile.last().map(|&id| format!("{{{}}}", card_fields(&state.catalog[id as usize])));
        [
            format!(r#"{{"ok":true,"mode":"{}""#, session.mode.name()),
            format!(r#""ruleset":"{}","players":{}"#, state.ruleset.name(), state.num_players),
            format!(r#""bot_tier":{},"rated":{}"#, session.tier, session.rated),
            format!(r#""coach_enabled":{},"seed":{}"#, session.coach, session.seed),
            format!(r#""turn":{},"ply":{}"#, state.turn_number, session.ply),
            format!(r#""plays_left":{},"flips_left":{}"#, state.plays_left, state.flips_left),
            format!(r#""draw_pile":{},"discard_pile":{}"#, state.draw_pile.len(), state.discard_pile.len()),
            format!(r#""top_discard":{},"game_over":{}"#, or_null(top_discard), state.is_terminal()),
            format!(r#""winner":{}"#, or_null(state.winner.map(|w| w.to_string()))),
            format!(r#""decision":{}"#, decision_json(session)),
            format!(r#""me":{{"seat":0,"hand":[{hand}],{}}}"#, public_fields(state, 0)),
            format!(r#""opponents":[{}]"#, opponents.join(",")),
            format!(r#""legal_actions":{}"#, legal_json(session, &legal)),
            format!(r#""recent_events":{}"#, list(&session.events, |e| json_str(e))),
            format!(r#""last_grade":{},"coach":{}"#, or_null(last_grade), or_null(coach)),
            format!(r#""puzzle":{}}}"#, or_null(puzzle)),
        ]
        .join(",")
    }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

const BAD_ARGS: i32 = -1;
const BAD_MODEL: i32 = -2;
const WRONG_TABLE: i32 = -3;

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::default();
}

/// Answers one JSON request. Failures come back as `{"ok":false,"error":"..."}` and change nothing.
pub fn handle_json(req: &str) -> String {
    let reply = ENGINE.with(|e| e.borrow_mut().handle(req));
    reply.unwrap_or_else(|e| format!(r#"{{"ok":false,"error":{}}}"#, json_str(&e)))
}

fn buffer(len: usize) -> Option<Layout> {
    Layout::array::<u8>(len).ok().filter(|l| l.size() > 0)
}

/// A zeroed buffer of `len` bytes, or null if `len` is 0 or memory is out.
#[no_mangle]
pub extern "C" fn md_wasm_alloc(len: usize) -> *mut u8 {
    // SAFETY: the layout is never empty.
    buffer(len).map_or(std::ptr::null_mut(), |l| unsafe { alloc_zeroed(l) })
}

/// Frees a buffer from `md_wasm_alloc` or `md_wasm_call`.
///
/// # Safety
/// `ptr` must come from one of those calls with this same `len`, and be freed only once.
#[no_mangle]
pub unsafe extern "C" fn md_wasm_free(ptr: *mut u8, len: usize) {
    if let Some(layout) = buffer(len).filter(|_| !ptr.is_null()) {
        dealloc(ptr, layout);
    }
}

/// Loads an MDSW1 network for one ruleset (0 Classic, 1 No Mercy) and table size, replacing any other.
/// Returns 0, or -1 for bad arguments, -2 for a file that does not parse and -3 for a network trained
/// for another table. The bytes are copied, so the caller can free them.
///
/// # Safety
/// `ptr` must be readable for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn md_wasm_load_model(ruleset: u32, players: u32, ptr: *const u8, len: usize) -> i32 {
    let ruleset = match ruleset {
        0 => Ruleset::Classic,
        1 => Ruleset::NoMercy,
        _ => return BAD_ARGS,
    };
    if ptr.is_null() || len == 0 || !(2..=4).contains(&players) {
        return BAD_ARGS;
    }
    let data = std::slice::from_raw_parts(ptr, len);
    ENGINE.with(|e| e.borrow_mut().load_model(ruleset, players as usize, data)).err().unwrap_or(0)
}

/// Answers the UTF-8 JSON request at `ptr`. Only exists for WASM, where a pointer fits in 32 bits.
///
/// # Safety
/// `ptr` must be readable for `len` bytes.
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn md_wasm_call(ptr: *const u8, len: usize) -> u64 {
    let request = if ptr.is_null() { &[][..] } else { std::slice::from_raw_parts(ptr, len) };
    let reply = handle_json(&String::from_utf8_lossy(request)).into_bytes().into_boxed_slice();
    let len = reply.len() as u64;
    (Box::into_raw(reply) as *mut u8 as u64) << 32 | len
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suphx_net::{tests::synthetic_model, Quant};

    fn ask(engine: &mut Engine, req: &str) -> JsonVal {
        let reply = engine.handle(req).unwrap_or_else(|e| panic!("{req}: {e}"));
        parse_json(&reply).unwrap_or_else(|e| panic!("{req}: {e}\n{reply}"))
    }

    fn new_game(engine: &mut Engine, ruleset: &str, players: usize, tier: usize, seed: u64, coach: bool) -> JsonVal {
        ask(engine, &format!(
            r#"{{"cmd":"new_game","ruleset":"{ruleset}","players":{players},"bot_tier":{tier},"seed":{seed},"rated":true,"coach":{coach}}}"#
        ))
    }

    fn step(engine: &mut Engine, idx: usize) -> JsonVal {
        ask(engine, &format!(r#"{{"cmd":"step","action_idx":{idx}}}"#))
    }

    fn num(v: &JsonVal, key: &str) -> f64 {
        v.get(key).and_then(JsonVal::as_f64).unwrap_or_else(|| panic!("{key} is not a number"))
    }

    fn rows<'a>(v: &'a JsonVal, key: &str) -> &'a [JsonVal] {
        v.get_array(key).unwrap_or_else(|| panic!("{key} is not a list"))
    }

    fn over(snap: &JsonVal) -> bool {
        snap.get("game_over").and_then(JsonVal::as_bool).expect("game_over")
    }

    /// The object must have exactly these fields.
    fn has_fields(v: &JsonVal, fields: &str) {
        let mut want: Vec<&str> = fields.split_whitespace().collect();
        let mut got: Vec<&str> = v.as_object().expect("an object").keys().map(String::as_str).collect();
        want.sort();
        got.sort();
        assert_eq!(got, want);
    }

    fn check_coach(c: &JsonVal, moves: usize) {
        has_fields(c, "source win_prob danger top_moves opponent_radar tip");
        assert!((0.0..=1.0).contains(&num(c, "win_prob")));
        assert!(["ahead", "even", "behind", "critical"].contains(&c.get_str("danger").unwrap()));
        let top = rows(c, "top_moves");
        assert!((1..=4).contains(&top.len()));
        assert_eq!(top[0].get_str("grade"), Some("Best"));
        for m in top {
            has_fields(m, "action_idx label win_prob delta_wp neural_prob grade why risk_level risk_tags if_blocked_wp drivers");
            assert!(["low", "medium", "high"].contains(&m.get_str("risk_level").unwrap()));
            assert!((1..=3).contains(&rows(m, "risk_tags").len()));
            if m.get("if_blocked_wp") != Some(&JsonVal::Null) {
                assert!((0.0..=1.0).contains(&num(m, "if_blocked_wp")));
            }
            let drivers = rows(m, "drivers");
            assert!((1..=3).contains(&drivers.len()));
            for d in drivers {
                has_fields(d, "factor impact_wp polarity");
                assert!(!d.get_str("factor").unwrap().is_empty());
                assert!((-1.0..=1.0).contains(&num(d, "impact_wp")));
                assert!(["pro", "risk"].contains(&d.get_str("polarity").unwrap()));
            }
            assert!((num(m, "action_idx") as usize) < moves);
            assert!(num(m, "delta_wp") <= 0.0);
            assert!(!m.get_str("why").unwrap().is_empty());
        }
        for o in rows(c, "opponent_radar") {
            has_fields(o, "seat name hand_count jsn jsn_counting two_plus_jsn deal_breaker steal_bomb tempo_bomb wild top_colors cues");
            for key in ["jsn", "jsn_counting", "two_plus_jsn", "deal_breaker", "steal_bomb", "tempo_bomb", "wild"] {
                assert!((0.0..=1.0).contains(&num(o, key)), "{key}");
            }
            assert_eq!(rows(o, "top_colors").len(), 3);
        }
    }

    fn check_snapshot(s: &JsonVal) {
        has_fields(s, "ok mode ruleset players bot_tier rated coach_enabled seed turn ply plays_left flips_left \
            draw_pile discard_pile top_discard game_over winner decision me opponents legal_actions recent_events \
            last_grade coach puzzle");
        has_fields(s.get("decision").unwrap(), "kind prompt due effect");
        let me = s.get("me").unwrap();
        has_fields(me, "seat sets_complete bank_total debt_chips_avail debt_owed_to hand bank sets");
        for (i, c) in rows(me, "hand").iter().enumerate() {
            has_fields(c, "idx id name kind category value color color2");
            assert_eq!(num(c, "idx") as usize, i);
        }
        assert_eq!(rows(s, "opponents").len() + 1, num(s, "players") as usize);
        for o in rows(s, "opponents") {
            has_fields(o, "seat name elo hand_count sets_complete bank_total debt_chips_avail debt_owed_to bank sets");
        }
        let legal = rows(s, "legal_actions");
        assert_eq!(legal.is_empty(), over(s));
        for (i, a) in legal.iter().enumerate() {
            has_fields(a, "idx label group hand_idx target color");
            assert_eq!(num(a, "idx") as usize, i);
        }
        let coached = s.get("coach_enabled").and_then(JsonVal::as_bool).unwrap() && !over(s);
        match s.get("coach").unwrap() {
            JsonVal::Null => assert!(!coached),
            c => check_coach(c, legal.len()),
        }
        if let g @ JsonVal::Object(_) = s.get("last_grade").unwrap() {
            has_fields(g, "played_label best_label delta_wp grade why");
        }
    }

    /// Plays to the end, mostly the coach's pick and sometimes anything, checking every reply.
    fn play_through(ruleset: &str, players: usize, tier: usize, seed: u64) -> (Engine, usize) {
        let mut engine = Engine::default();
        let mut rng = Rng::from_seed(seed);
        let mut snap = new_game(&mut engine, ruleset, players, tier, seed, true);
        let mut plies = 0;
        while !over(&snap) {
            check_snapshot(&snap);
            assert_eq!(num(&snap, "ply") as usize, plies);
            let best = num(&rows(snap.get("coach").unwrap(), "top_moves")[0], "action_idx") as usize;
            let random = rng.next_f64() < 0.3;
            let pick = if random { rng.gen_range(rows(&snap, "legal_actions").len()) } else { best };
            snap = step(&mut engine, pick);
            let grade = snap.get("last_grade").unwrap();
            if !random {
                assert_eq!(grade.get_str("grade"), Some("Best"));
                assert_eq!(grade.get_str("played_label"), grade.get_str("best_label"));
            }
            engine.session.as_ref().unwrap().state.verify_invariants().unwrap();
            plies += 1;
            assert!(plies < 2000);
        }
        check_snapshot(&snap);
        (engine, plies)
    }

    fn check_review(engine: &mut Engine, plies: usize) {
        let reply = ask(engine, r#"{"cmd":"review"}"#);
        let review = reply.get("review").unwrap();
        has_fields(review, "accuracy_pct counts wp_timeline decisions");
        assert!((0.0..=100.0).contains(&num(review, "accuracy_pct")));
        assert_eq!(rows(review, "wp_timeline").len(), plies);
        let decisions = rows(review, "decisions");
        let forced = decisions.iter().filter(|d| d.get("forced") == Some(&JsonVal::Bool(true))).count();
        let counts = review.get("counts").unwrap();
        let counted: f64 = ["best", "good", "inaccuracy", "mistake", "blunder"].iter().map(|k| num(counts, k)).sum();
        assert_eq!(counted as usize, plies - forced);
        for d in decisions {
            let gap = num(d, "played_wp") - num(d, "best_wp") - num(d, "delta_wp");
            assert!(gap.abs() < 3e-5);
            let clear = (num(d, "delta_wp") * 1e4).round() as i64 % 100 != 0;
            assert!(!clear || d.get_str("grade") == Some(Grade::of(num(d, "delta_wp")).name()));
        }
    }

    #[test]
    fn classic_games_play_through_with_review() {
        for (players, tier) in [(2, 0), (3, 2), (4, 1)] {
            let (mut engine, plies) = play_through("classic", players, tier, 40 + players as u64);
            check_review(&mut engine, plies);
        }
    }

    #[test]
    fn no_mercy_games_play_through_with_review() {
        for (players, tier) in [(2, 3), (3, 1), (4, 0)] {
            let (mut engine, plies) = play_through("no_mercy", players, tier, 50 + players as u64);
            check_review(&mut engine, plies);
        }
    }

    #[test]
    fn a_branch_replays_the_same_future_and_leaves_the_game_alone() {
        let mut engine = Engine::default();
        let mut snap = new_game(&mut engine, "no_mercy", 3, 2, 7, false);
        let mut seen = Vec::new();
        for _ in 0..12 {
            seen.push(snap);
            snap = step(&mut engine, 0);
        }
        let parts = ["me", "opponents", "legal_actions", "draw_pile", "turn", "ply"];
        let mut now = ask(&mut engine, r#"{"cmd":"branch_from","ply":3}"#);
        assert_eq!(now.get_str("mode"), Some("branch"));
        assert_eq!(now.get("rated"), Some(&JsonVal::Bool(false)));
        for before in &seen[3..] {
            for part in parts {
                assert_eq!(now.get(part), before.get(part), "{part}");
            }
            now = step(&mut engine, 0);
        }
        // Still about the real game.
        check_review(&mut engine, 12);
        let other = ask(&mut engine, r#"{"cmd":"branch_from","ply":11,"coach":true}"#);
        assert_eq!(other.get("me"), seen[11].get("me"));
        check_snapshot(&other);
        assert!(engine.handle(r#"{"cmd":"branch_from","ply":12}"#).is_err());
        ask(&mut engine, r#"{"cmd":"start_puzzle","puzzle_id":"debt-poison-gift"}"#);
        assert_eq!(ask(&mut engine, r#"{"cmd":"resume"}"#), snap);
    }

    #[test]
    fn replies_do_not_depend_on_hidden_cards() {
        for (ruleset, players) in [("classic", 3), ("no_mercy", 4)] {
            let mut engine = Engine::default();
            for r in [Ruleset::Classic, Ruleset::NoMercy] {
                engine.models.insert(SuphxNet::from_bytes(&synthetic_model(r, players, Quant::F32, 5)).unwrap());
            }
            let mut rng = Rng::from_seed(9);
            let mut snap = new_game(&mut engine, ruleset, players, 1, 9, true);
            for _ in 0..40 {
                if over(&snap) {
                    break;
                }
                let session = engine.session.as_mut().unwrap();
                let real = session.state.clone();
                session.state = real.determinize(0, &mut rng);
                session.view = None;
                let (shuffled, again) = (engine.snapshot(), ask(&mut engine, r#"{"cmd":"analyze"}"#));
                assert_eq!(parse_json(&shuffled).unwrap(), snap);
                assert_eq!(again.get("coach"), snap.get("coach"));
                engine.session.as_mut().unwrap().state = real;
                let pick = rng.gen_range(rows(&snap, "legal_actions").len());
                snap = step(&mut engine, pick);
            }
        }
    }

    #[test]
    fn live_drivers_and_blocked_odds_survive_hidden_hand_swaps() {
        let mut engine = Engine::default();
        let model = synthetic_model(Ruleset::NoMercy, 4, Quant::Int8PerRow, 41);
        engine.models.insert(SuphxNet::from_bytes(&model).unwrap());
        let mut blocked = false;
        let mut neural = false;
        for seed in 1..=30 {
            let snap = new_game(&mut engine, "no_mercy", 4, 3, seed, true);
            let moves = rows(snap.get("coach").unwrap(), "top_moves");
            let session = engine.session.as_mut().unwrap();
            session.state.players.swap(1, 2);
            session.state.draw_pile.reverse();
            session.view = None;
            let again = ask(&mut engine, r#"{"cmd":"analyze"}"#);
            assert_eq!(moves, rows(again.get("coach").unwrap(), "top_moves"));
            for m in moves {
                blocked |= m.get("if_blocked_wp") != Some(&JsonVal::Null);
                neural |= rows(m, "drivers").iter().any(|d| !d.get_str("factor").unwrap().starts_with("Planner"));
            }
        }
        assert!(blocked && neural);
    }

    #[test]
    fn events_never_say_that_a_bot_let_something_happen() {
        for seed in 0..12 {
            let mut engine = Engine::default();
            let mut snap = new_game(&mut engine, "no_mercy", 4, 0, seed, false);
            let mut rng = Rng::from_seed(seed);
            for _ in 0..60 {
                if over(&snap) {
                    break;
                }
                let pick = rng.gen_range(rows(&snap, "legal_actions").len());
                snap = step(&mut engine, pick);
                for e in rows(&snap, "recent_events") {
                    let e = e.as_str().unwrap();
                    assert!(e.starts_with("You") || !e.contains("Accept"), "{e}");
                }
            }
        }
    }

    #[test]
    fn throwing_away_the_win_is_a_blunder() {
        let mut engine = Engine::default();
        let puzzle = Puzzle::find("lethal-free-flip").unwrap();
        engine.session = Some(Session::new(Mode::Game, 3, 1, puzzle.state()));
        let legal = puzzle.state().legal_actions();
        let end = legal.iter().position(|&a| a == Action::EndTurn).unwrap();
        let snap = step(&mut engine, end);
        let grade = snap.get("last_grade").unwrap();
        assert_eq!(grade.get_str("grade"), Some("Blunder"));
        assert!(grade.get_str("best_label").unwrap().contains("Brown"));

        engine.session = Some(Session::new(Mode::Game, 3, 1, puzzle.state()));
        let win = legal.iter().position(|&a| puzzle.is_solution(&puzzle.state(), a)).unwrap();
        let snap = step(&mut engine, win);
        assert_eq!(num(&snap, "winner"), 0.0);
        assert_eq!(rows(&snap, "recent_events").last().unwrap().as_str(), Some("You win the game"));
        assert_eq!(ask(&mut engine, r#"{"cmd":"review"}"#).get("review").map(|r| num(r, "accuracy_pct")), Some(100.0));
    }

    #[test]
    fn every_puzzle_can_be_solved_through_the_api() {
        let mut engine = Engine::default();
        let info = ask(&mut engine, r#"{"cmd":"info"}"#);
        assert_eq!(rows(&info, "bot_tiers").len(), 5);
        assert_eq!(rows(&info, "puzzles").len(), 18);
        for p in rows(&info, "puzzles") {
            let start = format!(r#"{{"cmd":"start_puzzle","puzzle_id":"{}"}}"#, p.get_str("id").unwrap());
            let snap = ask(&mut engine, &start);
            check_snapshot(&snap);
            assert_eq!(snap.get_str("mode"), Some("puzzle"));
            assert!(!p.get_str("prompt").unwrap().to_lowercase().contains("seat 1"), "names, not seats");
            assert!(engine.handle(r#"{"cmd":"step","action_idx":0}"#).is_err());
            let mut right = 0;
            for i in 0..rows(&snap, "legal_actions").len() {
                let reply = ask(&mut engine, &format!(r#"{{"cmd":"solve_puzzle","action_idx":{i}}}"#));
                assert_eq!(reply.get("snapshot"), Some(&snap));
                assert!(reply.get_str("explanation").unwrap().len() > 80);
                right += (reply.get("correct") == Some(&JsonVal::Bool(true))) as usize;
            }
            assert!(right > 0 && right < rows(&snap, "legal_actions").len());
        }
    }

    #[test]
    fn models_load_through_the_c_api_and_steer_the_coach() {
        let load = |ruleset: u32, players: u32, bytes: &[u8]| unsafe {
            let ptr = md_wasm_alloc(bytes.len());
            if !bytes.is_empty() {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
            }
            let code = md_wasm_load_model(ruleset, players, ptr, bytes.len());
            md_wasm_free(ptr, bytes.len());
            code
        };
        let game = r#"{"cmd":"new_game","ruleset":"no_mercy","players":2,"bot_tier":4,"seed":3,"coach":true}"#;
        let source = |reply: &str| {
            let snap = parse_json(reply).unwrap();
            let coach = snap.get("coach").unwrap();
            check_snapshot(&snap);
            let shown = rows(coach, "top_moves")[0].get("neural_prob") != Some(&JsonVal::Null);
            (coach.get_str("source").unwrap().to_string(), shown)
        };
        assert_eq!(source(&handle_json(game)), ("apex".into(), false));
        let model = synthetic_model(Ruleset::NoMercy, 2, Quant::Int8PerRow, 4);
        assert_eq!(load(1, 2, &[]), BAD_ARGS);
        assert_eq!(load(2, 2, &model), BAD_ARGS);
        assert_eq!(load(1, 5, &model), BAD_ARGS);
        assert_eq!(load(1, 2, &model[..model.len() - 1]), BAD_MODEL);
        assert_eq!(load(0, 2, &model), WRONG_TABLE);
        assert_eq!(load(1, 3, &model), WRONG_TABLE);
        assert_eq!(load(1, 2, &model), 0);
        assert_eq!(load(1, 2, &model), 0);
        // A network that arrives mid-game is used from the next look on.
        let report = parse_json(&handle_json(r#"{"cmd":"analyze"}"#)).unwrap();
        assert_eq!(report.get("coach").unwrap().get_str("source"), Some("neural_hybrid"));
        assert_eq!(source(&handle_json(game)), ("neural_hybrid".into(), true));
        assert_eq!(source(&handle_json(r#"{"cmd":"step","action_idx":0}"#)).1, true);
        let info = parse_json(&handle_json(r#"{"cmd":"info"}"#)).unwrap();
        assert_eq!(rows(&info, "loaded_models").len(), 1);
    }

    #[test]
    fn bad_requests_are_refused_and_change_nothing() {
        let mut engine = Engine::default();
        for req in [r#"{"cmd":"step","action_idx":0}"#, r#"{"cmd":"analyze"}"#, r#"{"cmd":"review"}"#, r#"{"cmd":"resume"}"#] {
            assert!(engine.handle(req).is_err(), "{req}");
        }
        let snap = new_game(&mut engine, "classic", 2, 3, 1, false);
        for req in [
            "",
            "{",
            "[]",
            r#"{"cmd":"nope"}"#,
            r#"{"cmd":"step"}"#,
            r#"{"cmd":"step","action_idx":-1}"#,
            r#"{"cmd":"step","action_idx":0.5}"#,
            r#"{"cmd":"step","action_idx":9999}"#,
            r#"{"cmd":"solve_puzzle","action_idx":0}"#,
            r#"{"cmd":"start_puzzle","puzzle_id":"nope"}"#,
            r#"{"cmd":"branch_from","ply":0}"#,
            r#"{"cmd":"new_game","ruleset":"classic","players":5,"bot_tier":0,"seed":1}"#,
            r#"{"cmd":"new_game","ruleset":"classic","players":2,"bot_tier":5,"seed":1}"#,
            r#"{"cmd":"new_game","ruleset":"classic","players":2,"bot_tier":0}"#,
            r#"{"cmd":"new_game","ruleset":"classic","players":2,"bot_tier":0,"seed":18446744073709551615}"#,
            r#"{"cmd":"new_game","ruleset":"uno","players":2,"bot_tier":0,"seed":1}"#,
        ] {
            assert!(engine.handle(req).is_err(), "{req}");
            assert_eq!(parse_json(&engine.snapshot()).unwrap(), snap);
        }
        let error = parse_json(&handle_json("{")).unwrap();
        assert_eq!(error.get("ok"), Some(&JsonVal::Bool(false)));
        ask(&mut engine, r#"{"cmd":"new_game","ruleset":"classic","players":2,"bot_tier":0,"seed":"18446744073709551615"}"#);
        assert_eq!(engine.session.unwrap().seed, u64::MAX);
    }
}
