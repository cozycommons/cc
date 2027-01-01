//! JSON engine for the browser: games against five bot tiers, live coaching, game review, what-if
//! branches, puzzles and AI games to watch.
//!
//! JavaScript writes a UTF-8 request into a buffer from `md_wasm_alloc` and passes it to `md_wasm_call`.
//! The reply is a new buffer, packed as `pointer << 32 | length` (a `BigInt` in JavaScript). The caller
//! frees both with `md_wasm_free`. Native code and tests call `handle_json` directly.
//!
//! The human always sits at seat 0. Replies hold only what that player may know. A game that is left for
//! a branch or a puzzle is parked: `review` and `branch_from` still refer to it and `resume` returns to it.
//!
//! An unfinished rated game or an unsolved puzzle gives no advice of any kind. `resign` ends a rated game early.
//!
//! `watch_game` starts an unrated table where the AI also plays seat 0. `watch_step` plays its best move,
//! or with `until_fork` runs on to the next turning point, and `take_over` hands the seat to the human.

use crate::apex::{ApexBot, ApexProfile};
use crate::bots::{Bot, GenomeBot, GreedyBot, RandomBot, StrategyGenome};
use crate::cards::{CardDef, CardKind, Color, Ruleset};
use crate::coach::{accuracy_pct, action_label, color_name, humanize, radar_json, top_moves_json, verdict};
use crate::coach::{bot_note, BotNote, CoachReport, Gift, Grade, MoveLine, OpponentRead};
use crate::describe::{card_display_name, describe_action, describe_decision, describe_effect};
use crate::json::{json_f64, json_str, parse_json, JsonVal};
use crate::puzzles::{Puzzle, PUZZLES};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, PlayerState};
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
    Tier { name: "Beginner", elo: 1000, about: "Greedy picks with frequent random moves" },
    Tier { name: "Casual", elo: 1250, about: "Basic heuristics with regular slips" },
    Tier { name: "Intermediate", elo: 1450, about: "1-turn planner with frequent slips" },
    Tier { name: "Planner", elo: 1600, about: "Tuned 1-turn planner, no neural network" },
    Tier { name: "Neural AI", elo: 1675, about: "Neural network + 16-future opponent lookahead" },
];
const TOP_TIER: u64 = TIERS.len() as u64 - 1;

/// Bot moves explained at once.
const NOTES: usize = 6;
/// A runner-up this much worse than the best move makes the decision a turning point.
const FORK_WP: f64 = -0.07;
/// How far `watch_step` runs in search of one.
const FORK_PLIES: usize = 15;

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
    Watch,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Mode::Game => "game",
            Mode::Puzzle => "puzzle",
            Mode::Branch => "branch",
            Mode::Watch => "watch",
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

/// One announced action and the table it left behind, so the page can replay a rival's turn.
struct Beat {
    seat: usize,
    events: Vec<String>,
    card: Option<String>,
    table: String,
}

impl Beat {
    fn to_json(&self) -> String {
        format!(
            r#"{{"seat":{},"card":{},"events":{},{}}}"#,
            self.seat,
            or_null(self.card.clone()),
            list(&self.events, |e| json_str(e)),
            self.table
        )
    }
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
    beats: Vec<Beat>,
    /// Why the bots moved as they did since the last turn at seat 0. Only kept with the coach on.
    notes: Vec<BotNote>,
    /// Human decisions before this position.
    ply: usize,
    decisions: Vec<Decision>,
    view: Option<View>,
    puzzle: Option<&'static Puzzle>,
    solved: bool,
    resigned: bool,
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
            beats: Vec::new(),
            notes: Vec::new(),
            ply: 0,
            decisions: Vec::new(),
            view: None,
            puzzle: None,
            solved: false,
            resigned: false,
        }
    }

    /// Advice of any kind stays hidden: a rated game that is still on, or a puzzle nobody solved yet.
    fn locked(&self) -> bool {
        match self.mode {
            Mode::Puzzle => !self.solved,
            _ => self.rated && !self.resigned && !self.state.is_terminal(),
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

    fn at_fork(&mut self, models: &Models) -> bool {
        self.look(models).report.top_moves.get(1).is_some_and(|next| next.delta_wp <= FORK_WP)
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
        self.beats.clear();
        self.apply(action);
        self.run_bots(models);
    }

    fn run_bots(&mut self, models: &Models) {
        let net = models.get(self.state.ruleset, self.state.num_players);
        let bot = tier_bot(self.tier, self.state.ruleset, self.state.num_players, net);
        while !self.state.is_terminal() && !self.my_move() {
            let seat = self.state.decision_player();
            let mut legal = self.state.legal_actions();
            legal.retain(|&a| !self.state.retraces(a));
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
        let announced = seat == 0 || action != Action::AcceptEffect;
        let first_event = self.events.len();
        if announced {
            self.events.push(format!("{}: {}", self.names[seat], action_label(&self.state, action, &self.names)));
        }
        let card = describe_action(&self.state, action)
            .card_id
            .map(|id| format!("{{{}}}", card_fields(&self.state.catalog[id as usize])));
        let table = |s: &GameState| -> Vec<([bool; 10], usize)> {
            let full = |p: &PlayerState| Color::ALL.map(|c| p.is_complete_set(c, &s.catalog));
            s.players.iter().map(|p| (full(p), p.debt_owed_to.len())).collect()
        };
        let before = table(&self.state);
        let note = if self.coach && seat != 0 { bot_note(&self.state, action, &self.names) } else { None };
        let my_turn = self.state.active_player == 0;
        self.state.step(action);
        if my_turn && self.state.active_player != 0 {
            self.notes.clear();
        }
        self.notes.extend(note);
        self.notes.drain(..self.notes.len().saturating_sub(NOTES));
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
        let events = self.events[first_event..].to_vec();
        let table = table_json(&self.state, &self.names, self.tier);
        match self.beats.last_mut().filter(|_| !announced) {
            // A beat of its own would tell the player that this bot holds a Just Say No.
            Some(last) => {
                last.events.extend(events);
                last.table = table;
            }
            None => self.beats.push(Beat { seat, events, card, table }),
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
            "resign" => self.resign(),
            "watch_game" => self.watch_game(&req),
            "watch_step" => self.watch_step(&req),
            "take_over" => self.take_over(),
            "start_puzzle" => self.start_puzzle(&req),
            "solve_puzzle" => self.puzzle_answer(Some(&req)),
            "reveal_puzzle" => self.puzzle_answer(None),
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
        let mut catalog: Vec<_> = PUZZLES.iter().collect();
        catalog.sort_by_key(|p| p.rating);
        let puzzles = list(&catalog, |p| {
            format!(
                r#"{{"id":{},"title":{},"rating":{},"category":{},"ruleset":{},"players":{},"prompt":{}}}"#,
                json_str(p.id),
                json_str(p.title),
                p.rating,
                json_str(p.category),
                json_str(p.ruleset.name()),
                p.players,
                json_str(&humanize(p.prompt, &seat_names(p.players)))
            )
        });
        format!(r#"{{"ok":true,"loaded_models":{models},"bot_tiers":[{}],"puzzles":{puzzles}}}"#, tiers.join(","))
    }

    fn new_game(&mut self, req: &JsonVal) -> Reply {
        let mut game = deal(Mode::Game, req, whole(req, "bot_tier")?)?;
        let (rated, coach) = (flag(req, "rated", false)?, flag(req, "coach", false)?);
        // A rated game never has a coach, whatever the page asks for.
        (game.rated, game.coach) = (rated, coach && !rated);
        self.open(game)
    }

    fn watch_game(&mut self, req: &JsonVal) -> Reply {
        let tier = if req.get("bot_tier").is_some() { whole(req, "bot_tier")? } else { TOP_TIER };
        let mut game = deal(Mode::Watch, req, tier)?;
        game.coach = true;
        self.open(game)
    }

    /// Puts a fresh deal on screen. The game before it is gone, so a copy of a rated deal cannot advise on it.
    fn open(&mut self, mut game: Session) -> Reply {
        game.run_bots(&self.models);
        self.parked = None;
        self.session = Some(game);
        Ok(self.snapshot())
    }

    fn watching(&mut self) -> Result<&mut Session, String> {
        let session = self.session.as_mut().filter(|s| s.mode == Mode::Watch).ok_or("no AI game on screen")?;
        if session.state.is_terminal() { Err("the game is over".into()) } else { Ok(session) }
    }

    /// Plays the coach's best move for seat 0, once or until the next turning point.
    fn watch_step(&mut self, req: &JsonVal) -> Reply {
        let plies = if flag(req, "until_fork", false)? { FORK_PLIES } else { 1 };
        self.watching()?;
        let Self { models, session: Some(session), .. } = self else { return Err("no AI game on screen".into()) };
        let mut events = Vec::new();
        for _ in 0..plies {
            let best = session.look(models).rating.best;
            session.play(models, best);
            events.append(&mut session.events);
            if session.state.is_terminal() || session.at_fork(models) {
                break;
            }
        }
        session.events = events;
        if plies > 1 {
            session.beats.clear();
        }
        Ok(self.snapshot())
    }

    fn take_over(&mut self) -> Reply {
        let session = self.watching()?;
        session.mode = Mode::Branch;
        session.decisions.clear();
        Ok(self.snapshot())
    }

    fn step(&mut self, req: &JsonVal) -> Reply {
        let session = self.session.as_mut().ok_or("no game in progress")?;
        match session.mode {
            Mode::Puzzle => return Err("this is a puzzle, answer it with solve_puzzle".into()),
            Mode::Watch => return Err("the AI is playing, use watch_step or take_over".into()),
            _ => {}
        }
        if session.resigned {
            return Err("the game is over".into());
        }
        let index = legal_index(session, req)?;
        session.play(&self.models, index);
        Ok(self.snapshot())
    }

    fn analyze(&mut self) -> Reply {
        let session = self.session.as_mut().filter(|s| s.my_move()).ok_or("there is no decision to analyze")?;
        if session.locked() {
            return Err(LOCKED.into());
        }
        let names = session.names.clone();
        Ok(format!(r#"{{"ok":true,"coach":{}}}"#, session.look(&self.models).report.to_json(&names)))
    }

    /// The real game, whatever is on screen, once it may be looked back on.
    fn game(&self) -> Result<&Session, String> {
        let on_screen = self.session.as_ref().filter(|s| s.mode == Mode::Game);
        let game = on_screen.or(self.parked.as_ref()).ok_or("no game to look back on")?;
        if game.locked() { Err(LOCKED.into()) } else { Ok(game) }
    }

    /// Gives up the game on screen, which opens its review. It cannot be played on.
    fn resign(&mut self) -> Reply {
        let game = self.session.as_mut().filter(|s| s.mode == Mode::Game).ok_or("no game to resign")?;
        game.resigned = true;
        Ok(self.snapshot())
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
    /// A correct attempt reveals the chosen solution. An explicit reveal shows the first valid one.
    fn puzzle_answer(&mut self, attempt: Option<&JsonVal>) -> Reply {
        let session = self.session.as_mut().ok_or("no puzzle in progress")?;
        let puzzle = session.puzzle.ok_or("no puzzle in progress")?;
        let legal = session.state.legal_actions();
        let label = |i: usize| json_str(&action_label(&session.state, legal[i], &session.names));
        let (played, solution) = if let Some(req) = attempt {
            let i = legal_index(session, req)?;
            let correct = puzzle.is_solution(&session.state, legal[i]);
            (format!(r#""correct":{correct},"played_label":{},"#, label(i)), correct.then_some(i))
        } else {
            let i = legal.iter().position(|&a| puzzle.is_solution(&session.state, a)).ok_or("the puzzle has no answer")?;
            (String::new(), Some(i))
        };
        let answer = match solution {
            Some(i) => {
                let explanation = json_str(&humanize(puzzle.explanation, &session.names));
                format!(r#""solution_idx":{i},"solution_label":{},"explanation":{explanation}"#, label(i))
            }
            None => r#""solution_idx":null,"solution_label":null,"explanation":null"#.into(),
        };
        session.solved |= solution.is_some();
        Ok(format!(
            r#"{{"ok":true,"puzzle_id":{},{played}{answer},"snapshot":{}}}"#,
            json_str(puzzle.id),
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

fn deal(mode: Mode, req: &JsonVal, tier: u64) -> Result<Session, String> {
    let ruleset = match req.get_str("ruleset") {
        Some("classic") => Ruleset::Classic,
        Some("no_mercy") => Ruleset::NoMercy,
        _ => return Err("ruleset must be classic or no_mercy".into()),
    };
    let players = whole(req, "players")?;
    if !(2..=4).contains(&players) {
        return Err("players must be 2, 3 or 4".into());
    }
    if tier > TOP_TIER {
        return Err(format!("bot_tier must be 0 to {TOP_TIER}"));
    }
    let seed = match req.get("seed") {
        Some(JsonVal::Str(s)) => s.parse().map_err(|_| "seed must be a whole number")?,
        _ => whole(req, "seed")?,
    };
    Ok(Session::new(mode, tier as usize, seed, GameState::new(ruleset, players as usize, seed)))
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

/// The table as seat 0 sees it, as JSON fields without braces.
fn table_json(state: &GameState, names: &[String], tier: usize) -> String {
    let hand: Vec<String> = state.players[0]
        .hand
        .iter()
        .enumerate()
        .map(|(idx, &id)| format!(r#"{{"idx":{idx},{}}}"#, card_fields(&state.catalog[id as usize])))
        .collect();
    let opponents: Vec<String> = (1..state.num_players)
        .map(|seat| {
            format!(
                r#"{{"seat":{seat},"name":{},"elo":{},"hand_count":{},{}}}"#,
                json_str(&names[seat]),
                TIERS[tier].elo,
                state.players[seat].hand.len(),
                public_fields(state, seat)
            )
        })
        .collect();
    let top_discard = state.discard_pile.last().map(|&id| format!("{{{}}}", card_fields(&state.catalog[id as usize])));
    [
        format!(r#""active":{},"plays_left":{}"#, state.active_player, state.plays_left),
        format!(r#""draw_pile":{},"discard_pile":{}"#, state.draw_pile.len(), state.discard_pile.len()),
        format!(r#""top_discard":{}"#, or_null(top_discard)),
        format!(r#""me":{{"seat":0,"hand":[{}],{}}}"#, hand.join(","), public_fields(state, 0)),
        format!(r#""opponents":[{}]"#, opponents.join(",")),
    ]
    .join(",")
}

fn decision_json(session: &Session) -> String {
    let state = &session.state;
    let (kind, prompt) = describe_decision(state);
    let due = match state.decision {
        PendingDecision::PayDebt { amount, paid, .. } => Some(amount.saturating_sub(paid).to_string()),
        _ => None,
    };
    let settling = kind == "SettleDebt";
    let amount = match &state.decision {
        PendingDecision::PayDebt { amount, .. } => Some(amount.to_string()),
        PendingDecision::RespondJsn {
            effect:
                PendingEffect::ChargeRent { amount }
                | PendingEffect::DebtCollector { amount }
                | PendingEffect::Birthday { amount }
                | PendingEffect::Yoink { amount },
            ..
        } => Some(amount.to_string()),
        _ => None,
    };
    let creditor = match &state.decision {
        PendingDecision::PayDebt { creditor, .. } => Some(creditor.to_string()),
        PendingDecision::MainTurn if settling => {
            // With several creditors the choice is the player's, so there is no one name to show.
            let owed = &state.players[state.decision_player()].debt_owed_to;
            owed.first().filter(|&first| owed.iter().all(|c| c == first)).map(|c| c.to_string())
        }
        _ => None,
    };
    let gift = match &state.decision {
        PendingDecision::DebtCardPlay { card_id, .. }
        | PendingDecision::AssignTaxCard { card_id, .. }
        | PendingDecision::AssignRepossessionCard { card_id, .. } => {
            Some(format!("{{{}}}", card_fields(&state.catalog[*card_id as usize])))
        }
        _ => None,
    };
    let effect = match &state.decision {
        PendingDecision::RespondJsn { effect, .. } => {
            Some(json_str(&humanize(&describe_effect(effect, &state.catalog), &session.names)))
        }
        _ => None,
    };
    format!(
        r#"{{"kind":{},"prompt":{},"due":{},"amount":{},"creditor":{},"gift":{},"effect":{}}}"#,
        json_str(kind),
        json_str(&humanize(&prompt, &session.names)),
        or_null(due),
        or_null(amount),
        or_null(creditor),
        or_null(gift),
        or_null(effect)
    )
}

fn gift_json(g: Gift) -> String {
    format!(
        r#"{{"must_bank":{},"hits_you":{},"hits_rival":{},"finishes_set":{}}}"#,
        g.must_bank, g.hits_you, g.hits_rival, g.finishes_set
    )
}

fn legal_json(session: &Session, legal: &[Action]) -> String {
    let rows: Vec<String> = legal
        .iter()
        .enumerate()
        .map(|(idx, &a)| {
            let meta = describe_action(&session.state, a);
            format!(
                r#"{{"idx":{idx},"label":{},"group":{},"hand_idx":{},"target":{},"color":{},"card_id":{},"pay_value":{},"gift":{}}}"#,
                json_str(&humanize(&meta.label, &session.names)),
                json_str(meta.category),
                or_null(meta.hand_idx.map(|h| h.to_string())),
                or_null(meta.target.map(|t| t.to_string())),
                or_null(meta.color.map(|c| json_str(c.name()))),
                or_null(meta.card_id.map(|id| id.to_string())),
                or_null(meta.pay_value.map(|v| v.to_string())),
                or_null(Gift::of(&session.state, a).map(gift_json))
            )
        })
        .collect();
    format!("[{}]", rows.join(","))
}

impl Engine {
    fn snapshot(&mut self) -> String {
        let session = self.session.as_mut().expect("a session is on screen");
        let my_move = session.my_move();
        let coach = (session.coach && my_move && !session.locked()).then(|| {
            let names = session.names.clone();
            session.look(&self.models).report.to_json(&names)
        });
        let session = &*session;
        let state = &session.state;
        let legal = if my_move { state.legal_actions() } else { Vec::new() };
        let last_grade = session.decisions.last().filter(|_| !session.locked()).map(|d| {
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
        let notes = (session.coach && !session.locked())
            .then(|| format!(r#","bot_notes":{}"#, list(&session.notes, BotNote::to_json)))
            .unwrap_or_default();
        [
            format!(r#"{{"ok":true,"mode":"{}""#, session.mode.name()),
            format!(r#""ruleset":"{}","players":{}"#, state.ruleset.name(), state.num_players),
            format!(r#""bot_tier":{},"rated":{}"#, session.tier, session.rated),
            format!(r#""coach_enabled":{},"seed":{}"#, session.coach, session.seed),
            format!(r#""turn":{},"ply":{}"#, state.turn_number, session.ply),
            format!(r#""flips_left":{},"game_over":{}"#, state.flips_left, state.is_terminal()),
            format!(r#""winner":{}"#, or_null(state.winner.map(|w| w.to_string()))),
            format!(r#""decision":{}"#, decision_json(session)),
            table_json(state, &session.names, session.tier),
            format!(r#""legal_actions":{}"#, legal_json(session, &legal)),
            format!(r#""recent_events":{}{notes}"#, list(&session.events, |e| json_str(e))),
            format!(r#""beats":{}"#, list(&session.beats, Beat::to_json)),
            format!(r#""last_grade":{},"coach":{}"#, or_null(last_grade), or_null(coach)),
            format!(r#""puzzle":{}}}"#, or_null(puzzle)),
        ]
        .join(",")
    }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

const LOCKED: &str = "advice is locked until this rated game or puzzle is finished";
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
    use crate::apex::CERTAIN_WIN;
    use crate::puzzles::Board;
    use crate::suphx_net::{tests::synthetic_model, Quant};

    fn ask(engine: &mut Engine, req: &str) -> JsonVal {
        let reply = engine.handle(req).unwrap_or_else(|e| panic!("{req}: {e}"));
        parse_json(&reply).unwrap_or_else(|e| panic!("{req}: {e}\n{reply}"))
    }

    fn new_game(engine: &mut Engine, ruleset: &str, players: usize, tier: usize, seed: u64, coach: bool) -> JsonVal {
        ask(engine, &format!(
            r#"{{"cmd":"new_game","ruleset":"{ruleset}","players":{players},"bot_tier":{tier},"seed":{seed},"rated":false,"coach":{coach}}}"#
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
        has_fields(c, "source win_prob danger top_moves move_deltas hold opponent_radar tip");
        assert!((0.0..=1.0).contains(&num(c, "win_prob")));
        assert!(["ahead", "even", "behind", "critical"].contains(&c.get_str("danger").unwrap()));
        let top = rows(c, "top_moves");
        assert!((1..=4).contains(&top.len()));
        assert_eq!(top[0].get_str("grade"), Some("Best"));
        assert_eq!(rows(&top[0], "plan")[0].as_str(), top[0].get_str("label"));
        assert!(rows(&top[0], "plan").len() <= 3);
        assert_eq!(top[0].get_str("contrast").is_some(), top.len() > 1);
        let deltas = rows(c, "move_deltas");
        assert_eq!(deltas.len(), moves);
        assert!(deltas.iter().all(|d| d.as_f64().is_some_and(|v| (-1.0..=0.0).contains(&v))));
        if let Some(hold @ JsonVal::Object(_)) = c.get("hold") {
            has_fields(hold, "action_idx win_prob delta_wp why");
            assert_eq!(deltas[num(hold, "action_idx") as usize].as_f64(), Some(num(hold, "delta_wp")));
            assert!((num(hold, "win_prob") - num(c, "win_prob") - num(hold, "delta_wp")).abs() < 3e-5);
            assert!(!hold.get_str("why").unwrap().is_empty());
        }
        for (i, m) in top.iter().enumerate() {
            assert_eq!(deltas[num(m, "action_idx") as usize].as_f64(), Some(num(m, "delta_wp")));
            assert!(!m.get_str("tag").unwrap().is_empty());
            assert!(i == 0 || (rows(m, "plan").is_empty() && m.get("contrast") == Some(&JsonVal::Null)));
        }
        for m in top {
            has_fields(m, "action_idx label win_prob delta_wp neural_prob grade why risk_level risk_tags if_blocked_wp drivers tag plan contrast");
            assert!(["low", "medium", "high"].contains(&m.get_str("risk_level").unwrap()));
            assert!((1..=3).contains(&rows(m, "risk_tags").len()));
            if m.get("if_blocked_wp") != Some(&JsonVal::Null) {
                assert!((0.0..=1.0).contains(&num(m, "if_blocked_wp")));
            }
            let drivers = rows(m, "drivers");
            assert!((1..=3).contains(&drivers.len()));
            assert!(drivers.len() == 1 || drivers.iter().all(|d| num(d, "impact_wp").abs() >= 0.0099));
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
        let coached = s.get("coach_enabled").and_then(JsonVal::as_bool).unwrap();
        let fields = "ok mode ruleset players bot_tier rated coach_enabled seed turn ply plays_left flips_left \
            active draw_pile discard_pile top_discard game_over winner decision me opponents legal_actions recent_events beats \
            last_grade coach puzzle";
        has_fields(s, &format!("{fields}{}", if coached { " bot_notes" } else { "" }));
        for note in s.get_array("bot_notes").unwrap_or_default() {
            has_fields(note, "actor label tag why");
            assert!(NAMES[1..].contains(&note.get_str("actor").unwrap()));
            for text in ["label", "tag", "why"].map(|key| note.get_str(key).unwrap()) {
                assert!(!text.is_empty() && !text.contains("Seat") && !text.contains("DarkBlue"), "{note:?}");
            }
        }
        assert!(s.get_array("bot_notes").unwrap_or_default().len() <= NOTES);
        has_fields(s.get("decision").unwrap(), "kind prompt due amount creditor gift effect");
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
            has_fields(a, "idx label group hand_idx target color card_id pay_value gift");
            assert_eq!(num(a, "idx") as usize, i);
        }
        let coached = coached && !over(s);
        match s.get("coach").unwrap() {
            JsonVal::Null => assert!(!coached),
            c => {
                check_coach(c, legal.len());
                let end = legal.iter().position(|a| a.get_str("label") == Some("End Turn") && num(s, "plays_left") > 0.0);
                let hold = c.get("hold").unwrap();
                assert_eq!(hold.get("action_idx").and_then(JsonVal::as_f64), end.map(|i| i as f64));
                assert_eq!(hold == &JsonVal::Null, end.is_none());
            }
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

    const RATED: &str = r#"{"cmd":"new_game","ruleset":"classic","players":2,"bot_tier":0,"seed":7,"rated":true,"coach":true}"#;

    #[test]
    fn a_rated_game_gives_no_advice_until_it_ends() {
        let mut engine = Engine::default();
        let mut snap = ask(&mut engine, RATED);
        let mut plies = 0;
        while !over(&snap) {
            assert_eq!(snap.get("rated"), Some(&JsonVal::Bool(true)));
            assert_eq!(snap.get("coach_enabled"), Some(&JsonVal::Bool(false)));
            assert_eq!((snap.get("coach"), snap.get("last_grade")), (Some(&JsonVal::Null), Some(&JsonVal::Null)));
            assert_eq!(snap.get("bot_notes"), None);
            for req in [r#"{"cmd":"analyze"}"#, r#"{"cmd":"review"}"#, r#"{"cmd":"branch_from","ply":0,"coach":true}"#] {
                assert_eq!(engine.handle(req), Err(LOCKED.into()), "{req}");
            }
            let pick = plies % rows(&snap, "legal_actions").len();
            snap = step(&mut engine, pick);
            plies += 1;
        }
        assert_ne!(snap.get("last_grade"), Some(&JsonVal::Null));
        check_review(&mut engine, plies);
        let branch = ask(&mut engine, r#"{"cmd":"branch_from","ply":0,"coach":true}"#);
        assert_ne!(branch.get("coach"), Some(&JsonVal::Null));
        ask(&mut engine, r#"{"cmd":"analyze"}"#);
    }

    #[test]
    fn parking_a_rated_game_keeps_it_locked_and_resigning_ends_it() {
        let mut engine = Engine::default();
        ask(&mut engine, RATED);
        step(&mut engine, 0);
        ask(&mut engine, r#"{"cmd":"start_puzzle","puzzle_id":"debt-poison-gift"}"#);
        for req in [r#"{"cmd":"analyze"}"#, r#"{"cmd":"review"}"#, r#"{"cmd":"branch_from","ply":0}"#] {
            assert_eq!(engine.handle(req), Err(LOCKED.into()), "{req}");
        }
        ask(&mut engine, r#"{"cmd":"resume"}"#);
        ask(&mut engine, r#"{"cmd":"resign"}"#);
        assert!(engine.handle(r#"{"cmd":"step","action_idx":0}"#).is_err());
        check_review(&mut engine, 1);
        ask(&mut engine, r#"{"cmd":"branch_from","ply":0,"coach":true}"#);
    }

    #[test]
    fn a_puzzle_is_analyzed_only_once_it_is_solved() {
        let mut engine = Engine::default();
        let puzzle = Puzzle::find("lethal-free-flip").unwrap();
        let snap = ask(&mut engine, r#"{"cmd":"start_puzzle","puzzle_id":"lethal-free-flip"}"#);
        assert_eq!((snap.get("coach"), snap.get("bot_notes")), (Some(&JsonVal::Null), None));
        let legal = puzzle.state().legal_actions();
        let (right, wrong): (Vec<usize>, Vec<usize>) =
            (0..legal.len()).partition(|&i| puzzle.is_solution(&puzzle.state(), legal[i]));
        assert_eq!(engine.handle(r#"{"cmd":"analyze"}"#), Err(LOCKED.into()));
        let miss = ask(&mut engine, &format!(r#"{{"cmd":"solve_puzzle","action_idx":{}}}"#, wrong[0]));
        assert_eq!(miss.get("correct"), Some(&JsonVal::Bool(false)));
        assert_eq!(miss.get_str("played_label"), rows(&snap, "legal_actions")[wrong[0]].get_str("label"));
        for key in ["solution_idx", "solution_label", "explanation"] {
            assert_eq!(miss.get(key), Some(&JsonVal::Null));
        }
        assert_eq!(engine.handle(r#"{"cmd":"analyze"}"#), Err(LOCKED.into()));
        ask(&mut engine, &format!(r#"{{"cmd":"solve_puzzle","action_idx":{}}}"#, right[0]));
        ask(&mut engine, r#"{"cmd":"analyze"}"#);
        ask(&mut engine, r#"{"cmd":"start_puzzle","puzzle_id":"lethal-free-flip"}"#);
        assert_eq!(engine.handle(r#"{"cmd":"analyze"}"#), Err(LOCKED.into()));
    }

    #[test]
    fn revealing_requires_a_puzzle_and_unlocks_only_that_puzzle() {
        let mut engine = Engine::default();
        let reveal = r#"{"cmd":"reveal_puzzle"}"#;
        let analyze = r#"{"cmd":"analyze"}"#;
        let start = r#"{"cmd":"start_puzzle","puzzle_id":"lethal-free-flip"}"#;
        assert!(engine.handle(reveal).is_err());
        ask(&mut engine, RATED);
        assert!(engine.handle(reveal).is_err());
        let snap = ask(&mut engine, start);
        assert_eq!(engine.handle(analyze), Err(LOCKED.into()));
        let answer = ask(&mut engine, reveal);
        has_fields(&answer, "ok puzzle_id solution_idx solution_label explanation snapshot");
        assert_eq!(answer.get_str("puzzle_id"), Some("lethal-free-flip"));
        assert_eq!(answer.get("snapshot"), Some(&snap));
        let i = num(&answer, "solution_idx") as usize;
        assert_eq!(answer.get_str("solution_label"), rows(&snap, "legal_actions")[i].get_str("label"));
        let puzzle = Puzzle::find("lethal-free-flip").unwrap();
        assert!(puzzle.is_solution(&puzzle.state(), puzzle.state().legal_actions()[i]));
        assert!(answer.get_str("explanation").unwrap().len() > 80);
        ask(&mut engine, analyze);
        ask(&mut engine, start);
        assert_eq!(engine.handle(analyze), Err(LOCKED.into()));
        ask(&mut engine, r#"{"cmd":"resume"}"#);
        assert_eq!(engine.handle(analyze), Err(LOCKED.into()));
    }

    #[test]
    fn nobody_flips_wilds_in_circles() {
        let (mut flips, mut plans) = (0, 0);
        for (ruleset, r, players) in [("classic", Ruleset::Classic, 4), ("no_mercy", Ruleset::NoMercy, 2)] {
            for seed in 1..=3 {
                let mut engine = Engine::default();
                engine.models.insert(SuphxNet::from_bytes(&synthetic_model(r, players, Quant::F32, seed)).unwrap());
                let mut snap = new_game(&mut engine, ruleset, players, 4, seed, true);
                // The turn in which a wild moved back to win for certain.
                let mut winning = None;
                for _ in 0..80 {
                    if over(&snap) {
                        break;
                    }
                    let best = num(&rows(snap.get("coach").unwrap(), "top_moves")[0], "action_idx") as usize;
                    let session = engine.session.as_ref().unwrap();
                    let state = &session.state;
                    assert!(winning.is_none_or(|turn| turn == state.turn_number), "the certain win never came");
                    let action = state.legal_actions()[best];
                    let back = state.retraces(action);
                    if back {
                        let lethal = session.view.as_ref().unwrap().rating.lethal;
                        assert!(lethal.is_some_and(|(i, p)| i == best && p >= CERTAIN_WIN), "{action:?} {lethal:?}");
                        winning = Some(state.turn_number);
                    }
                    // Nothing after that first move may go back as well.
                    let plan = ApexBot::new("coach", 0).plan(state, action);
                    assert!(plan.iter().skip(back as usize).all(|(s, a)| !s.retraces(*a)), "{plan:?}");
                    plans += (plan.len() > 1) as usize;
                    flips += matches!(action, Action::FlipWild { .. }) as usize;
                    snap = step(&mut engine, best);
                }
                let state = &engine.session.as_ref().unwrap().state;
                assert!(winning.is_none() || state.winner == Some(0), "the certain win never came");
            }
        }
        assert!(flips > 0 && plans > 0, "{flips} {plans}");
    }

    #[test]
    fn a_gift_follows_the_rules_for_the_creditor() {
        use CardKind::*;
        let gift = |card: CardKind, set: &dyn Fn(Board) -> Board| {
            let board = Board::new(Ruleset::NoMercy, 2).hand(0, &[card, Money(1)]).hidden(1, 5).turn(12, 3).owing(1);
            let (_, snap) = at(set(board).done());
            let g = rows(&snap, "legal_actions")[0].get("gift").unwrap().clone();
            has_fields(&g, "must_bank hits_you hits_rival finishes_set");
            ["must_bank", "hits_you", "finishes_set"].map(|k| g.get(k).and_then(JsonVal::as_bool).unwrap())
        };
        let (bank, bomb) = ([true, false, false], [false, true, false]);
        assert_eq!(gift(TaxCollector, &|b| b.bank(0, &[Money(2)])), bank);
        assert_eq!(gift(TaxCollector, &|b| b.bank(0, &[Money(2), Money(3)])), bomb);
        assert_eq!(gift(Repossession, &|b| b.props(0, Color::Red, 1)), bank);
        assert_eq!(gift(Repossession, &|b| b.props(0, Color::Red, 2)), bomb);
        assert_eq!(gift(Heist, &|b| b), bank);
        assert_eq!(gift(Heist, &|b| b.bank(0, &[Money(2)])), bomb);
        assert_eq!(gift(MarketCrash, &|b| b), bank);
        assert_eq!(gift(MarketCrash, &|b| b.props(0, Color::Red, 1)), bomb);
        assert_eq!(gift(SuperSlyDeal, &|b| b), bank);
        assert_eq!(gift(SuperSlyDeal, &|b| b.props(0, Color::Red, 1)), bomb);
        assert_eq!(gift(UnfairTrade, &|b| b.bank(0, &[Money(2)])), bank);
        assert_eq!(gift(UnfairTrade, &|b| b.bank(1, &[Money(2)])), bomb);
        assert_eq!(gift(Yoink, &|b| b), bomb);
        assert_eq!(gift(ToughLuck, &|b| b), bomb);
        assert_eq!(gift(GoAgain, &|b| b), bank);
        assert_eq!(gift(JustSayNo, &|b| b), bank);
        assert_eq!(gift(Shack, &|b| b), bank);
        assert_eq!(gift(Shack, &|b| b.props(1, Color::Red, 1)), [false, false, false]);
        assert_eq!(gift(WildDoubleRent, &|b| b), bank);
        assert_eq!(gift(WildDoubleRent, &|b| b.props(1, Color::Red, 1)), bomb);
        assert_eq!(gift(Property(Color::Brown), &|b| b), [false, false, false]);
        assert_eq!(gift(Property(Color::Brown), &|b| b.props(1, Color::Brown, 1)), [false, false, true]);
    }

    #[test]
    fn a_gift_says_whether_it_attacks_you_and_whether_it_costs_you() {
        let tag = |card: CardKind, name: &str, bank: &[CardKind]| {
            let board = Board::new(Ruleset::NoMercy, 2).hand(0, &[card, CardKind::Money(2)]);
            let (_, snap) = at(board.bank(0, bank).hidden(1, 5).turn(12, 3).owing(1).done());
            let moves = rows(snap.get("coach").unwrap(), "top_moves");
            let gift = moves.iter().find(|m| m.get_str("label").unwrap().contains(name)).unwrap();
            let risks: Vec<_> = rows(gift, "risk_tags").iter().map(|t| t.as_str().unwrap()).collect();
            (gift.get_str("tag").unwrap().to_string(), risks.contains(&"Dangerous Gift"), gift.get_str("why").unwrap().to_string())
        };
        let (name, risky, why) = tag(CardKind::TaxCollector, "Tax Collector", &[CardKind::Money(2)]);
        assert_eq!((name.as_str(), risky), ("Costly Give", false));
        assert!(why.contains("can only bank it, for $5M") && why.contains("worth keeping"), "{why}");
        let (name, risky, why) = tag(CardKind::GoAgain, "Go Again", &[]);
        assert_eq!((name.as_str(), risky), ("Safe Give", false));
        assert!(why.contains("can only bank it, for $1M"), "{why}");
        let (name, risky, why) = tag(CardKind::TaxCollector, "Tax Collector", &[CardKind::Money(2), CardKind::Money(3)]);
        assert_eq!((name.as_str(), risky), ("Attacks You", true));
        assert!(why.contains("can hurt you"), "{why}");
    }

    const WATCH: &str = r#"{"cmd":"watch_game","ruleset":"no_mercy","players":2,"seed":21}"#;
    const WATCH_STEP: &str = r#"{"cmd":"watch_step"}"#;
    const TO_FORK: &str = r#"{"cmd":"watch_step","until_fork":true}"#;

    #[test]
    fn bot_notes_explain_moves_without_the_rest_of_the_hand() {
        let (mut seen, mut swapped) = (0, 0);
        let mut tags = std::collections::BTreeSet::new();
        for (ruleset, players, seed) in [(Ruleset::Classic, 2, 1), (Ruleset::Classic, 4, 2), (Ruleset::NoMercy, 2, 3), (Ruleset::NoMercy, 3, 4), (Ruleset::NoMercy, 4, 5)] {
            let mut rng = Rng::from_seed(seed);
            let bot = tier_bot(1, ruleset, players, None);
            let mut session = Session::new(Mode::Watch, 1, seed, GameState::new(ruleset, players, seed));
            session.coach = true;
            for _ in 0..500 {
                if session.state.is_terminal() {
                    break;
                }
                let seat = session.state.decision_player();
                let action = bot.choose_action(&session.state, &session.state.legal_actions(), &mut rng);
                let (real, notes) = (session.state.clone(), session.notes.clone());
                let played = crate::describe::describe_action(&real, action).hand_idx.map(usize::from);
                if seat != 0 {
                    for other in 1..players {
                        for slot in (0..session.state.players[other].hand.len()).filter(|&i| other != seat || Some(i) != played) {
                            let at = rng.gen_range(session.state.draw_pile.len().max(1));
                            if let Some(card) = session.state.draw_pile.get_mut(at) {
                                std::mem::swap(card, &mut session.state.players[other].hand[slot]);
                                swapped += 1;
                            }
                        }
                    }
                    session.apply(action);
                }
                let blind = std::mem::replace(&mut session.notes, notes);
                session.state = real;
                session.apply(action);
                if seat != 0 {
                    assert_eq!(list(&blind, BotNote::to_json), list(&session.notes, BotNote::to_json), "{action:?}");
                    assert!(action != Action::AcceptEffect || !blind.iter().any(|n| n.label.contains("Accept")));
                }
                seen += session.notes.len();
                tags.extend(session.notes.iter().map(|n| n.tag));
            }
        }
        assert!(seen > 500 && swapped > 500 && tags.len() > 12, "{seen} {swapped} {tags:?}");
    }

    #[test]
    fn bot_notes_last_until_the_next_bot_turn() {
        let mut engine = Engine::default();
        let mut snap = new_game(&mut engine, "no_mercy", 2, 3, 21, true);
        let mut kept = 0;
        for _ in 0..60 {
            if over(&snap) {
                break;
            }
            let before = rows(&snap, "bot_notes").to_vec();
            let best = num(&rows(snap.get("coach").unwrap(), "top_moves")[0], "action_idx") as usize;
            let turn = num(&snap, "turn");
            snap = step(&mut engine, best);
            check_snapshot(&snap);
            if num(&snap, "turn") == turn && !before.is_empty() && before.len() < NOTES {
                assert_eq!(rows(&snap, "bot_notes")[..before.len()], before[..]);
                kept += 1;
            }
        }
        assert!(kept > 3, "{kept}");
    }

    #[test]
    fn a_watched_game_plays_the_best_move_to_the_end_and_is_never_reviewed() {
        for (ruleset, players) in [("classic", 2), ("no_mercy", 3)] {
            let mut engine = Engine::default();
            let mut snap = ask(&mut engine, &WATCH.replace("no_mercy", ruleset).replace(":2,", &format!(":{players},")));
            assert_eq!((snap.get_str("mode"), num(&snap, "bot_tier")), (Some("watch"), 4.0));
            assert!(engine.handle(r#"{"cmd":"step","action_idx":0}"#).is_err());
            let mut plies = 0;
            while !over(&snap) && plies < 400 {
                check_snapshot(&snap);
                assert_eq!((snap.get("rated"), num(&snap, "ply") as usize), (Some(&JsonVal::Bool(false)), plies));
                let best = rows(snap.get("coach").unwrap(), "top_moves")[0].get_str("label").unwrap().to_string();
                snap = ask(&mut engine, WATCH_STEP);
                assert_eq!(rows(&snap, "recent_events")[0].as_str(), Some(format!("You: {best}").as_str()));
                plies += 1;
            }
            assert!(over(&snap));
            for req in [WATCH_STEP, r#"{"cmd":"take_over"}"#, r#"{"cmd":"review"}"#, r#"{"cmd":"resign"}"#, r#"{"cmd":"resume"}"#] {
                assert!(engine.handle(req).is_err(), "{req}");
            }
        }
    }

    #[test]
    fn watching_runs_to_the_next_fork_exactly_as_single_steps_would() {
        let (mut fast, mut slow) = (Engine::default(), Engine::default());
        let mut snap = ask(&mut fast, WATCH);
        assert_eq!(ask(&mut slow, WATCH), snap);
        let fork = |s: &JsonVal| rows(s.get("coach").unwrap(), "top_moves").get(1).is_some_and(|m| num(m, "delta_wp") <= FORK_WP);
        let mut forks = 0;
        while !over(&snap) {
            let from = num(&snap, "ply");
            snap = ask(&mut fast, TO_FORK);
            let plies = (num(&snap, "ply") - from) as usize;
            assert!((1..=FORK_PLIES).contains(&plies));
            let mut events = Vec::new();
            for left in (0..plies).rev() {
                let one = ask(&mut slow, WATCH_STEP);
                events.extend(rows(&one, "recent_events").to_vec());
                assert!(left == 0 || !fork(&one));
                if left == 0 {
                    assert_eq!(rows(&snap, "recent_events"), events);
                    for part in ["me", "opponents", "coach", "bot_notes", "ply"] {
                        assert_eq!(one.get(part), snap.get(part), "{part}");
                    }
                }
            }
            assert!(over(&snap) || plies == FORK_PLIES || fork(&snap));
            forks += (!over(&snap) && fork(&snap)) as usize;
        }
        assert!(forks > 0);
    }

    #[test]
    fn taking_over_keeps_the_position_and_opens_the_moves() {
        let mut engine = Engine::default();
        ask(&mut engine, RATED);
        step(&mut engine, 0);
        ask(&mut engine, WATCH);
        // The rated game is gone, so nothing learned here can be used in it.
        assert!(engine.handle(r#"{"cmd":"resume"}"#).is_err());
        ask(&mut engine, WATCH_STEP);
        let before = ask(&mut engine, WATCH_STEP);
        let after = ask(&mut engine, r#"{"cmd":"take_over"}"#);
        assert_eq!((after.get_str("mode"), after.get("rated")), (Some("branch"), Some(&JsonVal::Bool(false))));
        for part in ["me", "opponents", "legal_actions", "coach", "bot_notes", "draw_pile", "ply"] {
            assert_eq!(before.get(part), after.get(part), "{part}");
        }
        assert_eq!(after.get("last_grade"), Some(&JsonVal::Null));
        check_snapshot(&step(&mut engine, 0));
        assert!(engine.handle(WATCH_STEP).is_err());
    }

    #[test]
    fn nothing_the_player_reads_uses_engine_jargon() {
        let mut engine = Engine::default();
        let jargon = ["dealfish", "apex", "bomb", "poison", "strategist"];
        let info = engine.handle(r#"{"cmd":"info"}"#).unwrap().replace("debt-poison-gift", "").to_lowercase();
        assert!(!jargon.iter().any(|word| info.contains(word)), "{info}");
        for puzzle in &PUZZLES {
            let text = format!("{} {} {} {}", puzzle.title, puzzle.prompt, puzzle.hint, puzzle.explanation).to_lowercase();
            assert!(!jargon.iter().any(|word| text.contains(word)), "{text}");
        }
        let mut snap = ask(&mut engine, WATCH);
        while !over(&snap) {
            let text = engine.snapshot().replace("\"source\":\"apex\"", "").replace("steal_bomb", "").replace("tempo_bomb", "").to_lowercase();
            assert!(!jargon.iter().any(|word| text.contains(word)), "{text}");
            snap = ask(&mut engine, WATCH_STEP);
        }
    }

    #[test]
    fn a_spare_card_pays_without_breaking_its_set() {
        let pay = |spare: &[CardKind]| {
            let board = Board::new(Ruleset::Classic, 2).props(0, Color::Orange, 3).group(0, Color::Orange, spare);
            let mut state = board.hidden(1, 5).done();
            state.active_player = 1;
            state.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount: 2, paid: 0 };
            let (_, snap) = at(state);
            rows(snap.get("coach").unwrap(), "top_moves").to_vec()
        };
        let warned = |m: &JsonVal| {
            let tag = m.get_str("tag") == Some("Breaks Set");
            let risk = rows(m, "risk_tags").iter().any(|t| t.as_str() == Some("Breaks Your Set"));
            let why = m.get_str("why").unwrap().contains("Breaks your full");
            assert!(tag == risk && risk == why, "{m:?}");
            tag
        };
        assert!(pay(&[]).iter().all(warned));
        let spare = pay(&[CardKind::DualWild(Color::Pink, Color::Orange)]);
        assert!(!spare.is_empty() && !spare.iter().any(warned));
        assert!(spare.iter().all(|m| m.get_str("contrast").is_none_or(|c| !c.contains("breaks"))));
    }

    #[test]
    fn replies_do_not_depend_on_hidden_cards() {
        let (mut plans, mut payments) = (0, 0);
        for (ruleset, players) in [("classic", 2), ("classic", 3), ("no_mercy", 2), ("no_mercy", 4)] {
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
                let before = engine.snapshot();
                let session = engine.session.as_mut().unwrap();
                let real = session.state.clone();
                let best = session.view.as_ref().unwrap().rating.best;
                session.state = real.determinize(0, &mut rng);
                session.view = None;
                assert_eq!(engine.snapshot(), before);
                let session = engine.session.as_mut().unwrap();
                assert_eq!(session.view.as_ref().unwrap().rating.best, best);
                session.state = real;
                plans += (rows(&rows(snap.get("coach").unwrap(), "top_moves")[0], "plan").len() > 1) as usize;
                payments += rows(&snap, "legal_actions").iter().filter(|a| a.get("pay_value") != Some(&JsonVal::Null)).count();
                let pick = rng.gen_range(rows(&snap, "legal_actions").len());
                snap = step(&mut engine, pick);
            }
        }
        assert!(plans > 0 && payments > 0);
    }

    fn at(state: GameState) -> (Engine, JsonVal) {
        let mut session = Session::new(Mode::Game, 3, 1, state);
        session.coach = true;
        let mut engine = Engine { session: Some(session), ..Engine::default() };
        let snap = parse_json(&engine.snapshot()).unwrap();
        check_snapshot(&snap);
        (engine, snap)
    }

    fn action<'a>(snap: &'a JsonVal, label: &str) -> &'a JsonVal {
        rows(snap, "legal_actions")
            .iter()
            .find(|a| a.get_str("label").unwrap().contains(label))
            .unwrap_or_else(|| panic!("no {label}"))
    }

    #[test]
    fn identical_cards_share_their_cost() {
        let hand = [CardKind::Money(1), CardKind::Money(1), CardKind::DealBreaker, CardKind::Property(Color::Red)];
        let board = Board::new(Ruleset::Classic, 2).hand(0, &hand).props(0, Color::Red, 1).hidden(1, 5).turn(12, 3);
        let (_, snap) = at(board.done());
        let deltas = rows(snap.get("coach").unwrap(), "move_deltas");
        let cash: Vec<_> = rows(&snap, "legal_actions")
            .iter()
            .filter(|a| a.get_str("label") == Some("Bank $1M Cash (+$1M)"))
            .map(|a| deltas[num(a, "idx") as usize].as_f64())
            .collect();
        assert_eq!(cash.len(), 2);
        assert!(cash[0].is_some() && cash[0] == cash[1]);
    }

    #[test]
    fn the_coach_plans_the_turn_and_says_why_not_the_runner_up() {
        let hand = [CardKind::Property(Color::Brown), CardKind::Money(5), CardKind::Money(4), CardKind::Money(3)];
        let board = Board::new(Ruleset::Classic, 2).hand(0, &hand).props(0, Color::Brown, 1).hidden(1, 5).turn(12, 3);
        let (_, snap) = at(board.done());
        let best = &rows(snap.get("coach").unwrap(), "top_moves")[0];
        let plan: Vec<_> = rows(best, "plan").iter().map(|s| s.as_str().unwrap()).collect();
        assert_eq!(plan.len(), 3);
        assert!(plan.iter().any(|s| s.contains("Brown")), "{plan:?}");
        let contrast = best.get_str("contrast").unwrap();
        assert!(contrast.contains("you could") || contrast.starts_with("You could"), "{contrast}");
        assert!(contrast.ends_with('.') && !contrast.contains(".."), "{contrast}");
    }

    #[test]
    fn a_plan_stops_where_someone_else_or_the_deck_decides() {
        let mut engine = Engine::default();
        let mut long = 0;
        for seed in 1..=60 {
            let snap = new_game(&mut engine, if seed % 2 == 0 { "classic" } else { "no_mercy" }, 2, 1, seed, true);
            let plan = rows(&rows(snap.get("coach").unwrap(), "top_moves")[0], "plan");
            long += (plan.len() > 1) as usize;
            for step in &plan[..plan.len() - 1] {
                let step = step.as_str().unwrap();
                let quiet = ["Bank ", "Play ", "Flip Wild", "Build "].iter().any(|s| step.starts_with(s));
                assert!(quiet && !step.contains("Pass Go") && !step.contains("Go Again"), "{step}");
            }
        }
        assert!(long > 10);
    }

    #[test]
    fn paying_with_the_last_card_under_a_shack_counts_both() {
        let mut state = Board::new(Ruleset::NoMercy, 2)
            .props(0, Color::Green, 1)
            .shack(0, Color::Green)
            .props(0, Color::Red, 2)
            .bank(0, &[CardKind::Money(2)])
            .hidden(1, 5)
            .done();
        state.active_player = 1;
        state.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount: 6, paid: 1 };
        let (mut engine, snap) = at(state);
        let decision = snap.get("decision").unwrap();
        assert_eq!((num(decision, "amount"), num(decision, "due"), num(decision, "creditor")), (6.0, 5.0, 1.0));
        let worth = |label: &str| num(action(&snap, label), "pay_value");
        let shack = num(action(&snap, "Pay Shack"), "pay_value");
        assert_eq!(worth("$2M Cash"), 2.0);
        assert_eq!(worth("Red Property"), 3.0);
        assert_eq!(worth("Green Property"), 4.0 + shack);
        let theirs = |e: &Engine| e.session.as_ref().unwrap().state.players[1].total_payable_value(&e.session.as_ref().unwrap().state.catalog);
        let before = theirs(&engine);
        let paid = num(action(&snap, "Green Property"), "idx") as usize;
        let session = engine.session.as_mut().unwrap();
        session.state.step(session.state.legal_actions()[paid]);
        assert_eq!((theirs(&engine) - before) as f64, 4.0 + shack);
    }

    #[test]
    fn a_wild_can_still_move_and_win_while_a_debt_is_due() {
        let state = Board::new(Ruleset::NoMercy, 2)
            .props(0, Color::Brown, 2)
            .props(0, Color::Utility, 2)
            .props(0, Color::Green, 2)
            .group(0, Color::DarkBlue, &[CardKind::DualWild(Color::Green, Color::DarkBlue)])
            .hand(0, &[CardKind::Money(1), CardKind::JustSayNo])
            .hidden(1, 5)
            .turn(12, 3)
            .owing(1)
            .done();
        let (mut engine, snap) = at(state);
        let decision = snap.get("decision").unwrap();
        assert_eq!((decision.get_str("kind"), num(decision, "creditor")), (Some("SettleDebt"), 1.0));
        let best = &rows(snap.get("coach").unwrap(), "top_moves")[0];
        assert_eq!(best.get_str("tag"), Some("Win Now"));
        let flip = action(&snap, "Flip Wild");
        assert_eq!(num(best, "action_idx"), num(flip, "idx"));
        assert_eq!(flip.get_str("group"), Some("property"));
        assert_eq!(num(&step(&mut engine, num(flip, "idx") as usize), "winner"), 0.0);
    }

    #[test]
    fn a_gifted_card_is_named_in_the_decision() {
        let mut state = Board::new(Ruleset::NoMercy, 2).hand(1, &[CardKind::Money(1)]).hidden(1, 4).done();
        let id = state.draw_pile.pop().unwrap();
        state.active_player = 1;
        state.decision = PendingDecision::DebtCardPlay { creditor: 0, debtor: 1, card_id: id };
        let snap = parse_json(&Engine { session: Some(Session::new(Mode::Game, 3, 1, state)), ..Engine::default() }.snapshot()).unwrap();
        assert_eq!(num(snap.get("decision").unwrap().get("gift").unwrap(), "id") as u16, id);
        assert!(rows(&snap, "legal_actions").iter().all(|a| num(a, "card_id") as u16 == id));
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
    fn beats_replay_the_step_and_end_on_the_final_table() {
        let mut replayed = 0;
        for (seed, (rules, players)) in [("classic", 2), ("no_mercy", 2), ("no_mercy", 4)].into_iter().cycle().take(12).enumerate() {
            let mut engine = Engine::default();
            let mut snap = new_game(&mut engine, rules, players, 0, seed as u64, false);
            let mut rng = Rng::from_seed(seed as u64);
            for _ in 0..60 {
                if over(&snap) {
                    break;
                }
                let pick = rng.gen_range(rows(&snap, "legal_actions").len());
                snap = step(&mut engine, pick);
                let beats = rows(&snap, "beats");
                let told: Vec<_> = beats.iter().flat_map(|b| rows(b, "events").to_vec()).collect();
                assert_eq!(told, rows(&snap, "recent_events"));
                for part in ["me", "opponents", "draw_pile", "discard_pile", "top_discard", "active", "plays_left"] {
                    assert_eq!(beats.last().unwrap().get(part), snap.get(part), "{part}");
                }
                for beat in beats {
                    let first = rows(beat, "events").first().and_then(|e| e.as_str()).unwrap();
                    let who = engine.session.as_ref().unwrap().names[num(beat, "seat") as usize].clone();
                    assert!(first.starts_with(&format!("{who}: ")), "{who} | {first}");
                    assert_eq!(beat.get("decision"), None);
                    for rival in rows(beat, "opponents") {
                        assert_eq!(rival.get("hand"), None);
                    }
                }
                replayed += beats.len();
            }
        }
        assert!(replayed > 100);
    }

    #[test]
    fn a_silent_accept_never_gets_a_beat_of_its_own() {
        let mut silent = 0;
        for seed in 0..30 {
            let mut rng = Rng::from_seed(seed);
            let mut s = Session::new(Mode::Game, 0, seed, GameState::new(Ruleset::NoMercy, 3, seed));
            for _ in 0..400 {
                if s.state.is_terminal() {
                    break;
                }
                let legal = s.state.legal_actions();
                let quiet = s.state.decision_player() != 0 && legal.contains(&Action::AcceptEffect);
                let action = if quiet { Action::AcceptEffect } else { legal[rng.gen_range(legal.len())] };
                let beats = s.beats.len();
                s.apply(action);
                assert_eq!(s.beats.len(), beats + !quiet as usize);
                assert_eq!(s.beats.last().unwrap().table, table_json(&s.state, &s.names, s.tier));
                silent += quiet as usize;
            }
        }
        assert!(silent > 20, "{silent}");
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
        let catalog = rows(&info, "puzzles");
        assert_eq!(catalog.len(), 37);
        assert_eq!((num(&catalog[0], "rating"), num(&catalog[36], "rating")), (1050.0, 1700.0));
        assert!(catalog.windows(2).all(|p| num(&p[0], "rating") < num(&p[1], "rating")));
        for p in catalog {
            assert_eq!(num(p, "rating"), Puzzle::find(p.get_str("id").unwrap()).unwrap().rating as f64);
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
                assert_eq!(reply.get_str("played_label"), rows(&snap, "legal_actions")[i].get_str("label"));
                if reply.get("correct") == Some(&JsonVal::Bool(true)) {
                    assert_eq!(num(&reply, "solution_idx") as usize, i);
                    assert_eq!(reply.get_str("solution_label"), reply.get_str("played_label"));
                    assert!(reply.get_str("explanation").unwrap().len() > 80);
                    right += 1;
                } else {
                    for key in ["solution_idx", "solution_label", "explanation"] {
                        assert_eq!(reply.get(key), Some(&JsonVal::Null));
                    }
                }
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
            r#"{"cmd":"watch_step"}"#,
            r#"{"cmd":"take_over"}"#,
            r#"{"cmd":"watch_game","ruleset":"classic","players":2}"#,
            r#"{"cmd":"watch_game","ruleset":"classic","players":2,"seed":1,"bot_tier":5}"#,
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
