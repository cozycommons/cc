//! Pure-stdlib HTTP web server & interactive Monopoly Deal + Grandmaster Coach API (`md-arena serve`).
//!
//! Serves a single-file Cozy Wabi HTML/CSS/JS table (`web/index.html`) and JSON routes:
//! - `GET  /`                  — Interactive playable Classic + No Mercy UI + Tabletop Advisor
//! - `GET  /api/health`        — Server health and loaded RL checkpoint inventory
//! - `POST /api/new`           — Start a new 2P-4P Classic or No Mercy game (Human Seat 0 vs selected AI)
//! - `POST /api/step`          — Apply human move at `action_idx` and auto-advance AI seats
//! - `POST /api/advise`        — Ask Apex Grandmaster Coach (PPO v2+Linear RL + IS-MCTS + Bayesian Belief)
//! - `POST /api/advise-custom` — Tabletop Advisor: solve any real-world Classic/No Mercy board state with ApexBot + PPO v2 + CFR+

use crate::apex::{ApexAdvice, ApexBot, ApexProfile};
use crate::bots::{Bot, GenomeBot, GreedyBot, MlpPolicyBot, StrategyGenome};
use crate::cards::{build_catalog, CardCategory, CardDef, CardKind, Color, Ruleset};
use crate::cfr_micro::{
    solve_debt_chip_subgame, CfrReactionBot, CfrTables, DebtChipSubgameSummary,
};
use crate::rl_trainer::LinearPolicyBot;
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use crate::state::{
    Action, GameState, PendingDecision, PendingEffect, PlayerState, PublicMemory, Telemetry,
    MAX_FLIPS_PER_TURN,
};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const INDEX_HTML: &str = include_str!("../web/index.html");
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_CONCURRENT_CONNS: usize = 32;
const MAX_SESSIONS: usize = 64;
const MAX_LOG_ENTRIES: usize = 160;
const MAX_AI_STEPS_PER_REQUEST: usize = 500;

pub const AVAILABLE_BOTS: &[&str] = &[
    "apex_rl_48",
    "apex_48",
    "grandmaster",
    "ppo_pfsp",
    "no_mercy_predator",
    "greedy",
];

// ---------------------------------------------------------------------------
// Checkpoint Bank (loaded once at startup)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct CheckpointBank {
    pub dir: Option<PathBuf>,
    pub ppo_v2_classic_2p: Option<MlpPolicyBot>,
    pub ppo_v2_no_mercy_2p: Option<MlpPolicyBot>,
    pub ppo_classic_2p: Option<MlpPolicyBot>,
    pub ppo_classic_4p: Option<MlpPolicyBot>,
    pub ppo_no_mercy_2p: Option<MlpPolicyBot>,
    pub ppo_no_mercy_4p: Option<MlpPolicyBot>,
    pub linear_classic_2p: Option<LinearPolicyBot>,
    pub linear_no_mercy_2p: Option<LinearPolicyBot>,
    pub apex_profile_classic_2p: Option<ApexProfile>,
    pub apex_profile_no_mercy_2p: Option<ApexProfile>,
    pub loaded_files: Vec<String>,
}

impl CheckpointBank {
    pub fn discover(explicit_dir: Option<PathBuf>) -> Self {
        let dir = explicit_dir.or_else(find_checkpoints_dir);
        let mut bank = Self {
            dir: dir.clone(),
            ..Self::default()
        };
        let Some(root) = dir else {
            return bank;
        };

        let try_mlp = |loaded: &mut Vec<String>, file: &str, label: &str| -> Option<MlpPolicyBot> {
            let p = root.join(file);
            if p.is_file() {
                if let Ok(bot) = MlpPolicyBot::load_bin(label, &p) {
                    loaded.push(file.to_string());
                    return Some(bot);
                }
            }
            None
        };
        let try_lin = |loaded: &mut Vec<String>, file: &str, label: &str| -> Option<LinearPolicyBot> {
            let p = root.join(file);
            if p.is_file() {
                if let Ok(bot) = LinearPolicyBot::load_bin(label, &p) {
                    loaded.push(file.to_string());
                    return Some(bot);
                }
            }
            None
        };
        let try_profile = |loaded: &mut Vec<String>, file: &str| -> Option<ApexProfile> {
            let p = root.join(file);
            if p.is_file() {
                if let Ok(prof) = ApexProfile::load_json(&p) {
                    loaded.push(file.to_string());
                    return Some(prof);
                }
            }
            None
        };

        let mut loaded = Vec::new();
        bank.ppo_v2_classic_2p =
            try_mlp(&mut loaded, "ppo_v2_classic_2p_best.mdn1", "ppo_v2_classic_2p");
        bank.ppo_v2_no_mercy_2p = try_mlp(
            &mut loaded,
            "ppo_v2_no_mercy_2p_best.mdn1",
            "ppo_v2_no_mercy_2p",
        );
        bank.ppo_classic_2p = try_mlp(&mut loaded, "ppo_classic_2p_best.mdn1", "ppo_classic_2p");
        bank.ppo_classic_4p = try_mlp(&mut loaded, "ppo_classic_4p_best.mdn1", "ppo_classic_4p");
        bank.ppo_no_mercy_2p = try_mlp(&mut loaded, "ppo_no_mercy_2p_best.mdn1", "ppo_no_mercy_2p");
        bank.ppo_no_mercy_4p = try_mlp(&mut loaded, "ppo_no_mercy_4p_best.mdn1", "ppo_no_mercy_4p");
        bank.linear_classic_2p =
            try_lin(&mut loaded, "linear_classic_2p_best.mdl1", "linear_classic_2p");
        bank.linear_no_mercy_2p = try_lin(
            &mut loaded,
            "linear_no_mercy_2p_best.mdl1",
            "linear_no_mercy_2p",
        );
        bank.apex_profile_classic_2p = try_profile(&mut loaded, "apex_profile_classic_2p.json");
        bank.apex_profile_no_mercy_2p = try_profile(&mut loaded, "apex_profile_no_mercy_2p.json");
        bank.loaded_files = loaded;
        bank
    }

    fn mlp_for(&self, ruleset: Ruleset, num_players: usize) -> Option<(MlpPolicyBot, &'static str)> {
        match (ruleset, num_players <= 2) {
            (Ruleset::Classic, true) => self
                .ppo_v2_classic_2p
                .clone()
                .map(|m| (m, "ppo_v2_classic_2p_best.mdn1"))
                .or_else(|| {
                    self.ppo_classic_2p
                        .clone()
                        .map(|m| (m, "ppo_classic_2p_best.mdn1"))
                })
                .or_else(|| {
                    self.ppo_classic_4p
                        .clone()
                        .map(|m| (m, "ppo_classic_4p_best.mdn1"))
                }),
            (Ruleset::Classic, false) => self
                .ppo_v2_classic_2p
                .clone()
                .map(|m| (m, "ppo_v2_classic_2p_best.mdn1"))
                .or_else(|| {
                    self.ppo_classic_4p
                        .clone()
                        .map(|m| (m, "ppo_classic_4p_best.mdn1"))
                })
                .or_else(|| {
                    self.ppo_classic_2p
                        .clone()
                        .map(|m| (m, "ppo_classic_2p_best.mdn1"))
                }),
            (Ruleset::NoMercy, true) => self
                .ppo_v2_no_mercy_2p
                .clone()
                .map(|m| (m, "ppo_v2_no_mercy_2p_best.mdn1"))
                .or_else(|| {
                    self.ppo_no_mercy_2p
                        .clone()
                        .map(|m| (m, "ppo_no_mercy_2p_best.mdn1"))
                })
                .or_else(|| {
                    self.ppo_no_mercy_4p
                        .clone()
                        .map(|m| (m, "ppo_no_mercy_4p_best.mdn1"))
                }),
            (Ruleset::NoMercy, false) => self
                .ppo_v2_no_mercy_2p
                .clone()
                .map(|m| (m, "ppo_v2_no_mercy_2p_best.mdn1"))
                .or_else(|| {
                    self.ppo_no_mercy_4p
                        .clone()
                        .map(|m| (m, "ppo_no_mercy_4p_best.mdn1"))
                })
                .or_else(|| {
                    self.ppo_no_mercy_2p
                        .clone()
                        .map(|m| (m, "ppo_no_mercy_2p_best.mdn1"))
                }),
        }
    }

    fn linear_for(&self, ruleset: Ruleset) -> Option<(LinearPolicyBot, &'static str)> {
        match ruleset {
            Ruleset::Classic => self
                .linear_classic_2p
                .clone()
                .map(|l| (l, "linear_classic_2p_best.mdl1")),
            Ruleset::NoMercy => self
                .linear_no_mercy_2p
                .clone()
                .map(|l| (l, "linear_no_mercy_2p_best.mdl1")),
        }
    }

    fn profile_for(
        &self,
        ruleset: Ruleset,
        num_players: usize,
    ) -> Option<(ApexProfile, &'static str)> {
        let (base_prof, name) = match ruleset {
            Ruleset::Classic => (
                self.apex_profile_classic_2p.as_ref()?,
                "apex_profile_classic_2p.json",
            ),
            Ruleset::NoMercy => (
                self.apex_profile_no_mercy_2p.as_ref()?,
                "apex_profile_no_mercy_2p.json",
            ),
        };
        if num_players <= 2 {
            Some((base_prof.clone(), name))
        } else {
            // Preserve 3P/4P search settings while transferring evolved evaluator weights.
            let mut adapted =
                ApexProfile::for_table(ruleset, num_players).with_vec(&base_prof.to_vec());
            adapted.leader_focus = 0.76;
            Some((adapted, name))
        }
    }

    pub fn make_apex_rl(
        &self,
        label: &str,
        ruleset: Ruleset,
        num_players: usize,
        simulations: usize,
    ) -> (ApexBot, Vec<String>) {
        let mut bot = ApexBot::new(label, simulations);
        let mut used = Vec::new();
        if let Some((mlp, name)) = self.mlp_for(ruleset, num_players) {
            bot = bot.with_mlp(mlp);
            used.push(name.to_string());
        }
        if let Some((lin, name)) = self.linear_for(ruleset) {
            bot = bot.with_linear(lin);
            used.push(name.to_string());
        }
        if let Some((prof, name)) = self.profile_for(ruleset, num_players) {
            bot = bot.with_profile(prof);
            used.push(name.to_string());
        }
        (bot, used)
    }

    pub fn build_opponent(
        &self,
        requested: &str,
        ruleset: Ruleset,
        num_players: usize,
    ) -> (String, Arc<dyn Bot>) {
        let key = requested.trim().to_ascii_lowercase();
        match key.as_str() {
            "apex_rl_48" | "apex_rl" => {
                let (bot, _) = self.make_apex_rl("apex_rl_48", ruleset, num_players, 48);
                ("apex_rl_48".to_string(), Arc::new(bot))
            }
            "apex_48" | "apex" => (
                "apex_48".to_string(),
                Arc::new(ApexBot::new("apex_48", 48)),
            ),
            "grandmaster" | "gm" => (
                "grandmaster".to_string(),
                Arc::new(GrandmasterBot::new("grandmaster")),
            ),
            "ppo_pfsp" | "ppo" => {
                if let Some((mlp, _)) = self.mlp_for(ruleset, num_players) {
                    ("ppo_pfsp".to_string(), Arc::new(mlp))
                } else {
                    (
                        "ppo_pfsp(fallback:grandmaster)".to_string(),
                        Arc::new(GrandmasterBot::new("grandmaster")),
                    )
                }
            }
            "no_mercy_predator" | "predator" => (
                "no_mercy_predator".to_string(),
                Arc::new(GenomeBot::new(
                    "no_mercy_predator",
                    StrategyGenome::no_mercy_predator(),
                )),
            ),
            "greedy" => ("greedy".to_string(), Arc::new(GreedyBot)),
            _ => {
                let (bot, _) = self.make_apex_rl("apex_rl_48", ruleset, num_players, 48);
                ("apex_rl_48".to_string(), Arc::new(bot))
            }
        }
    }
}

fn find_checkpoints_dir() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("checkpoints"),
        PathBuf::from("projects/monopoly-deal/checkpoints"),
        Path::new(env!("CARGO_MANIFEST_DIR")).join("checkpoints"),
    ];
    candidates.into_iter().find(|p| p.is_dir())
}

// ---------------------------------------------------------------------------
// Session State
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct LogEntry {
    id: u64,
    turn: u32,
    seat: usize,
    actor: String,
    text: String,
    kind: &'static str,
}

struct SeatSpec {
    name: String,
    bot_id: String,
    bot: Option<Arc<dyn Bot>>,
}

struct GameSession {
    game_id: String,
    state: GameState,
    seats: Vec<SeatSpec>,
    bot_rng: Rng,
    log: Vec<LogEntry>,
    next_log_id: u64,
}

impl GameSession {
    fn push_log(&mut self, seat: usize, text: String, kind: &'static str) {
        let actor = self
            .seats
            .get(seat)
            .map(|s| s.name.clone())
            .unwrap_or_else(|| format!("Seat {seat}"));
        self.next_log_id += 1;
        self.log.push(LogEntry {
            id: self.next_log_id,
            turn: self.state.turn_number,
            seat,
            actor,
            text,
            kind,
        });
        if self.log.len() > MAX_LOG_ENTRIES {
            let drop_n = self.log.len() - MAX_LOG_ENTRIES;
            self.log.drain(0..drop_n);
        }
    }

    fn apply_action(&mut self, action: Action) {
        let seat = self.state.decision_player();
        // Never log `AcceptEffect`: the engine only prompts `RespondJsn` when a player holds
        // Just Say No, so logging an AI's decline would leak its hidden JSN card to Seat 0.
        if !matches!(action, Action::AcceptEffect) {
            let meta = describe_action(&self.state, action);
            let log_kind = match meta.category {
                "jsn" => "jsn",
                "property" => "property",
                "bank" => "bank",
                "pay" | "settle" => "debt",
                "action" | "rent" => "attack",
                _ => "turn",
            };
            let text = if meta.detail.is_empty() {
                meta.label
            } else {
                format!("{} ({})", meta.label, meta.detail)
            };
            self.push_log(seat, text, log_kind);
        }
        self.state.step(action);
        if let Some(w) = self.state.winner {
            let wname = self
                .seats
                .get(w)
                .map(|s| s.name.as_str())
                .unwrap_or("Winner");
            self.push_log(w, format!("{wname} completed 3 sets and won!"), "property");
        } else if self.state.is_draw {
            self.push_log(0, "Game ended in a draw (turn limit reached).".into(), "turn");
        }
    }

    fn advance_ai(&mut self) {
        for _ in 0..MAX_AI_STEPS_PER_REQUEST {
            if self.state.is_terminal() {
                break;
            }
            let dp = self.state.decision_player();
            if dp == 0 {
                break;
            }
            let legal = self.state.legal_actions();
            if legal.is_empty() {
                break;
            }
            let action = if legal.len() == 1 {
                legal[0]
            } else if let Some(bot) = self.seats.get(dp).and_then(|s| s.bot.as_ref()) {
                bot.choose_action(&self.state, &legal, &mut self.bot_rng)
            } else {
                legal[0]
            };
            self.apply_action(action);
        }
    }
}

struct SessionStore {
    sessions: HashMap<String, Arc<Mutex<GameSession>>>,
    order: Vec<String>,
}

pub struct ServerState {
    pub checkpoints: CheckpointBank,
    store: Mutex<SessionStore>,
    next_id: AtomicU64,
    active_conns: AtomicUsize,
}

impl ServerState {
    pub fn new(checkpoints_dir: Option<PathBuf>) -> Self {
        Self {
            checkpoints: CheckpointBank::discover(checkpoints_dir),
            store: Mutex::new(SessionStore {
                sessions: HashMap::new(),
                order: Vec::new(),
            }),
            next_id: AtomicU64::new(1),
            active_conns: AtomicUsize::new(0),
        }
    }

    fn create_session(
        &self,
        ruleset: Ruleset,
        num_players: usize,
        opponents: &[String],
        seed: u64,
    ) -> Result<Arc<Mutex<GameSession>>, &'static str> {
        let id_num = self.next_id.fetch_add(1, Ordering::Relaxed);
        let game_id = format!("g{id_num}-{:x}", seed & 0xffff_ffff);
        let mut seats = Vec::with_capacity(num_players);
        seats.push(SeatSpec {
            name: "You (Seat 0)".into(),
            bot_id: "human".into(),
            bot: None,
        });
        for s in 1..num_players {
            let req = opponents
                .get(s - 1)
                .map(|x| x.as_str())
                .or_else(|| opponents.first().map(|x| x.as_str()))
                .unwrap_or("apex_rl_48");
            let (bot_id, bot) = self.checkpoints.build_opponent(req, ruleset, num_players);
            seats.push(SeatSpec {
                name: format!("Seat {s}"),
                bot_id,
                bot: Some(bot),
            });
        }

        let state = GameState::new(ruleset, num_players, seed);
        let mut session = GameSession {
            game_id: game_id.clone(),
            state,
            seats,
            bot_rng: Rng::from_seed(seed ^ 0x5EED_CAFE_1234_5678),
            log: Vec::with_capacity(64),
            next_log_id: 0,
        };
        session.push_log(
            0,
            format!(
                "started a {}P {} table.",
                num_players,
                if ruleset == Ruleset::NoMercy {
                    "No Mercy (G3071)"
                } else {
                    "Classic (With Mercy)"
                }
            ),
            "turn",
        );
        session.advance_ai();

        let arc = Arc::new(Mutex::new(session));
        {
            let mut store = self.store.lock().map_err(|_| "session store unavailable")?;
            store.sessions.insert(game_id.clone(), Arc::clone(&arc));
            store.order.push(game_id);
            while store.order.len() > MAX_SESSIONS {
                let oldest = store.order.remove(0);
                store.sessions.remove(&oldest);
            }
        }
        Ok(arc)
    }

    fn get_session(&self, game_id: &str) -> Result<Option<Arc<Mutex<GameSession>>>, &'static str> {
        let store = self.store.lock().map_err(|_| "session store unavailable")?;
        Ok(store.sessions.get(game_id).cloned())
    }
}

// ---------------------------------------------------------------------------
// Public Server Entry Points
// ---------------------------------------------------------------------------

pub struct RunningServer {
    pub addr: SocketAddr,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl RunningServer {
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

struct ConnGuard<'a>(&'a AtomicUsize);

impl<'a> Drop for ConnGuard<'a> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn spawn_connection_handler(mut stream: TcpStream, state: &Arc<ServerState>) {
    let prev = state.active_conns.fetch_add(1, Ordering::AcqRel);
    if prev >= MAX_CONCURRENT_CONNS {
        state.active_conns.fetch_sub(1, Ordering::AcqRel);
        let _ = write_http(
            &mut stream,
            503,
            "application/json; charset=utf-8",
            r#"{"error":"server busy"}"#,
        );
        return;
    }
    let st = Arc::clone(state);
    thread::spawn(move || {
        let _guard = ConnGuard(&st.active_conns);
        let _ = handle_connection(stream, &st);
    });
}

/// Spawns the HTTP server on a background thread (used for tests and embedded runners).
pub fn spawn_server(addr: &str, checkpoints_dir: Option<PathBuf>) -> io::Result<RunningServer> {
    let listener = TcpListener::bind(addr)?;
    let local_addr = listener.local_addr()?;
    listener.set_nonblocking(true)?;
    let state = Arc::new(ServerState::new(checkpoints_dir));
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);

    let handle = thread::spawn(move || {
        while !stop_flag.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    spawn_connection_handler(stream, &state);
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(8));
                }
                Err(_) => break,
            }
        }
    });

    Ok(RunningServer {
        addr: local_addr,
        stop,
        handle: Some(handle),
    })
}

/// Runs the blocking foreground HTTP server for `md-arena serve [port=8787]`.
pub fn run_server(port: u16, checkpoints_dir: Option<PathBuf>) -> io::Result<()> {
    let bind = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&bind)?;
    let state = Arc::new(ServerState::new(checkpoints_dir));
    println!("Monopoly Deal Cozy Table + Apex Coach running at http://{bind}");
    if state.checkpoints.loaded_files.is_empty() {
        println!("Checkpoints: none found (using pure ApexBot search + evaluator)");
    } else {
        println!(
            "Checkpoints loaded ({}): {}",
            state.checkpoints.loaded_files.len(),
            state.checkpoints.loaded_files.join(", ")
        );
    }
    println!("Routes: GET / | GET /api/health | POST /api/new | POST /api/step | POST /api/advise | POST /api/advise-custom");

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                spawn_connection_handler(stream, &state);
            }
            Err(e) => eprintln!("Accept error: {e}"),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// HTTP Parsing & Routing
// ---------------------------------------------------------------------------

fn read_bounded_line(
    reader: &mut BufReader<TcpStream>,
    remaining: &mut usize,
    out: &mut String,
) -> io::Result<Result<usize, ()>> {
    out.clear();
    if *remaining == 0 {
        return Ok(Err(()));
    }
    let mut bytes = Vec::with_capacity(128);
    let mut limited = reader.take((*remaining + 1) as u64);
    let n = limited.read_until(b'\n', &mut bytes)?;
    if n == 0 {
        return Ok(Ok(0));
    }
    if n > *remaining || (bytes.last() != Some(&b'\n') && n == *remaining) {
        return Ok(Err(()));
    }
    *remaining -= n;
    *out = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Ok(n))
}

fn handle_connection(mut stream: TcpStream, state: &Arc<ServerState>) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(stream.try_clone()?);
    let mut header_budget = MAX_HEADER_BYTES;
    let mut req_line = String::new();
    match read_bounded_line(&mut reader, &mut header_budget, &mut req_line)? {
        Ok(0) => return Ok(()),
        Ok(_) => {}
        Err(()) => {
            return write_http(
                &mut stream,
                431,
                "application/json; charset=utf-8",
                r#"{"error":"request headers too large"}"#,
            );
        }
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        return write_http(
            &mut stream,
            400,
            "application/json; charset=utf-8",
            r#"{"error":"malformed request line"}"#,
        );
    }
    let method = parts[0];
    let raw_target = parts[1];
    let (path, query) = raw_target
        .split_once('?')
        .unwrap_or((raw_target, ""));

    let mut content_len: Option<usize> = None;
    let mut header_line = String::new();
    let mut saw_end_of_headers = false;
    for _ in 0..MAX_HEADERS {
        match read_bounded_line(&mut reader, &mut header_budget, &mut header_line)? {
            Ok(0) => {
                saw_end_of_headers = true;
                break;
            }
            Ok(_) => {}
            Err(()) => {
                return write_http(
                    &mut stream,
                    431,
                    "application/json; charset=utf-8",
                    r#"{"error":"request headers too large"}"#,
                );
            }
        }
        if header_line == "\r\n" || header_line == "\n" {
            saw_end_of_headers = true;
            break;
        }
        let Some((k, v)) = header_line.split_once(':') else {
            return write_http(
                &mut stream,
                400,
                "application/json; charset=utf-8",
                r#"{"error":"malformed header"}"#,
            );
        };
        let key = k.trim();
        let val = v.trim();
        if key.eq_ignore_ascii_case("transfer-encoding") {
            return write_http(
                &mut stream,
                501,
                "application/json; charset=utf-8",
                r#"{"error":"transfer-encoding not supported"}"#,
            );
        }
        if key.eq_ignore_ascii_case("content-length") {
            let Ok(parsed) = val.parse::<usize>() else {
                return write_http(
                    &mut stream,
                    400,
                    "application/json; charset=utf-8",
                    r#"{"error":"invalid content-length"}"#,
                );
            };
            if let Some(prev) = content_len {
                if prev != parsed {
                    return write_http(
                        &mut stream,
                        400,
                        "application/json; charset=utf-8",
                        r#"{"error":"conflicting content-length headers"}"#,
                    );
                }
            } else {
                content_len = Some(parsed);
            }
        }
    }
    if !saw_end_of_headers {
        return write_http(
            &mut stream,
            431,
            "application/json; charset=utf-8",
            r#"{"error":"too many headers"}"#,
        );
    }

    let content_len = content_len.unwrap_or(0);
    if content_len > MAX_BODY_BYTES {
        return write_http(
            &mut stream,
            413,
            "application/json; charset=utf-8",
            r#"{"error":"request body too large"}"#,
        );
    }

    let mut body_bytes = Vec::with_capacity(content_len.min(4096));
    if content_len > 0 {
        reader.take(content_len as u64).read_to_end(&mut body_bytes)?;
        if body_bytes.len() < content_len {
            return write_http(
                &mut stream,
                400,
                "application/json; charset=utf-8",
                r#"{"error":"incomplete request body"}"#,
            );
        }
    }
    let body = String::from_utf8_lossy(&body_bytes);

    let (status, content_type, resp_body) = dispatch(state, method, path, query, &body);
    write_http(&mut stream, status, content_type, &resp_body)
}

fn write_http(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &str,
) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

pub fn dispatch(
    state: &Arc<ServerState>,
    method: &str,
    path: &str,
    query: &str,
    body: &str,
) -> (u16, &'static str, String) {
    if method == "OPTIONS" {
        return (204, "text/plain; charset=utf-8", String::new());
    }
    match (method, path) {
        ("GET", "/") | ("GET", "/index.html") => {
            (200, "text/html; charset=utf-8", INDEX_HTML.to_string())
        }
        ("GET", "/api/health") => {
            let bots_json: Vec<String> = AVAILABLE_BOTS.iter().map(|b| json_str(b)).collect();
            let ckpts_json: Vec<String> = state
                .checkpoints
                .loaded_files
                .iter()
                .map(|f| json_str(f))
                .collect();
            (
                200,
                "application/json; charset=utf-8",
                format!(
                    r#"{{"ok":true,"bots":[{}],"checkpoints":[{}]}}"#,
                    bots_json.join(","),
                    ckpts_json.join(",")
                ),
            )
        }
        ("GET", "/api/state") => {
            let game_id = query
                .split('&')
                .filter_map(|kv| kv.split_once('='))
                .find(|(k, _)| *k == "game_id")
                .map(|(_, v)| v)
                .unwrap_or("");
            if game_id.is_empty() {
                return err_json(400, "missing game_id query parameter");
            }
            let sess = match state.get_session(game_id) {
                Ok(Some(s)) => s,
                Ok(None) => return err_json(404, "unknown game_id"),
                Err(msg) => return err_json(500, msg),
            };
            let Ok(guard) = sess.lock() else {
                return err_json(500, "session lock poisoned");
            };
            (200, "application/json; charset=utf-8", serialize_session(&guard))
        }
        ("POST", "/api/new") => handle_new(state, body),
        ("POST", "/api/step") => handle_step(state, body),
        ("POST", "/api/advise") => handle_advise(state, body),
        ("POST", "/api/advise-custom") => handle_advise_custom(state, body),
        _ => err_json(404, "route not found"),
    }
}

fn err_json(status: u16, msg: &str) -> (u16, &'static str, String) {
    (
        status,
        "application/json; charset=utf-8",
        format!(r#"{{"error":{}}}"#, json_str(msg)),
    )
}

fn handle_new(state: &Arc<ServerState>, body: &str) -> (u16, &'static str, String) {
    let val = if body.trim().is_empty() {
        JsonVal::Object(HashMap::new())
    } else {
        match parse_json(body) {
            Ok(v) => v,
            Err(e) => return err_json(400, &format!("invalid json: {e}")),
        }
    };
    let ruleset = val
        .get_str("ruleset")
        .and_then(Ruleset::from_str)
        .unwrap_or(Ruleset::Classic);
    let num_players = val
        .get_u64("num_players")
        .map(|n| n as usize)
        .unwrap_or(2)
        .clamp(2, 4);

    let mut opponents: Vec<String> = Vec::new();
    if let Some(arr) = val.get_array("opponents") {
        for item in arr {
            if let Some(s) = item.as_str() {
                opponents.push(s.to_string());
            }
        }
    } else if let Some(one) = val.get_str("opponent") {
        opponents.push(one.to_string());
    }
    if opponents.is_empty() {
        opponents.push("apex_rl_48".to_string());
    }

    let seed = val.get_u64("seed").unwrap_or_else(default_seed);
    let sess = match state.create_session(ruleset, num_players, &opponents, seed) {
        Ok(s) => s,
        Err(msg) => return err_json(500, msg),
    };
    let Ok(guard) = sess.lock() else {
        return err_json(500, "session lock poisoned");
    };
    (200, "application/json; charset=utf-8", serialize_session(&guard))
}

fn handle_step(state: &Arc<ServerState>, body: &str) -> (u16, &'static str, String) {
    let val = match parse_json(body) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("invalid json: {e}")),
    };
    let Some(game_id) = val.get_str("game_id") else {
        return err_json(400, "missing game_id");
    };
    let Some(action_idx) = val.get_u64("action_idx").map(|n| n as usize) else {
        return err_json(400, "missing action_idx");
    };
    let sess = match state.get_session(game_id) {
        Ok(Some(s)) => s,
        Ok(None) => return err_json(404, "unknown game_id"),
        Err(msg) => return err_json(500, msg),
    };

    let Ok(mut guard) = sess.lock() else {
        return err_json(500, "session lock poisoned");
    };
    if guard.state.is_terminal() {
        return (200, "application/json; charset=utf-8", serialize_session(&guard));
    }
    if guard.state.decision_player() != 0 {
        guard.advance_ai();
        return (200, "application/json; charset=utf-8", serialize_session(&guard));
    }
    let legal = guard.state.legal_actions();
    if action_idx >= legal.len() {
        return err_json(
            400,
            &format!(
                "action_idx {action_idx} out of range (legal_actions len={})",
                legal.len()
            ),
        );
    }
    let chosen = legal[action_idx];
    guard.apply_action(chosen);
    guard.advance_ai();
    (200, "application/json; charset=utf-8", serialize_session(&guard))
}

fn handle_advise(state: &Arc<ServerState>, body: &str) -> (u16, &'static str, String) {
    let val = match parse_json(body) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("invalid json: {e}")),
    };
    let Some(game_id) = val.get_str("game_id") else {
        return err_json(400, "missing game_id");
    };
    let simulations = val
        .get_u64("simulations")
        .map(|n| n as usize)
        .unwrap_or(32)
        .min(64);
    let sess = match state.get_session(game_id) {
        Ok(Some(s)) => s,
        Ok(None) => return err_json(404, "unknown game_id"),
        Err(msg) => return err_json(500, msg),
    };

    // Clone the current GameState quickly so we don't hold the session lock during search.
    let (snapshot, seed) = {
        let Ok(guard) = sess.lock() else {
            return err_json(500, "session lock poisoned");
        };
        if !guard.state.is_terminal() && guard.state.decision_player() != 0 {
            return err_json(400, "not human turn");
        }
        let s = guard.state.clone();
        let seed = (guard.state.turn_number as u64)
            .wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ (guard.next_log_id.wrapping_mul(0xBF58_476D_1CE4_E5B9))
            ^ 0xA9E1_C0AC_4001;
        (s, seed)
    };

    let legal = snapshot.legal_actions();
    let (coach, ckpts_used) = state.checkpoints.make_apex_rl(
        "apex_coach",
        snapshot.ruleset,
        snapshot.num_players,
        simulations,
    );
    let mut rng = Rng::from_seed(seed);
    let advice = coach.advise(&snapshot, &legal, &mut rng);
    (
        200,
        "application/json; charset=utf-8",
        serialize_advice(game_id, &snapshot, &legal, &advice, &ckpts_used),
    )
}

// ---------------------------------------------------------------------------
// Tabletop Advisor (`POST /api/advise-custom`): Custom Board Solver + CFR+
// ---------------------------------------------------------------------------

struct CfrAdvisorBank {
    tables: CfrTables,
    debt_chips: [DebtChipSubgameSummary; 3],
}

static CFR_ADVISOR_BANK: OnceLock<CfrAdvisorBank> = OnceLock::new();

fn cfr_advisor_bank() -> &'static CfrAdvisorBank {
    CFR_ADVISOR_BANK.get_or_init(|| CfrAdvisorBank {
        tables: CfrTables::compute_with_iters(3_000),
        debt_chips: [
            solve_debt_chip_subgame(1, 3_000),
            solve_debt_chip_subgame(2, 3_000),
            solve_debt_chip_subgame(3, 3_000),
        ],
    })
}

/// Lightweight Bot adapter so `CfrReactionBot` can wrap `ApexBot::advise`'s chosen action
/// directly without re-running MCTS search.
struct FixedActionBot(Action);

impl Bot for FixedActionBot {
    fn name(&self) -> &str {
        "apex_fixed"
    }

    fn choose_action(&self, _state: &GameState, legal: &[Action], _rng: &mut Rng) -> Action {
        if legal.contains(&self.0) {
            self.0
        } else {
            legal[0]
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum CardSpec {
    Exact(CardKind),
    AnyDualWild,
    AnyDualRent,
    AnyDualDoubleRent,
}

fn parse_color_name(raw: &str) -> Option<Color> {
    let norm: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    match norm.as_str() {
        "brown" | "br" => Some(Color::Brown),
        "lightblue" | "lb" | "cyan" | "skyblue" => Some(Color::LightBlue),
        "pink" | "magenta" | "purple" => Some(Color::Pink),
        "orange" | "or" => Some(Color::Orange),
        "red" => Some(Color::Red),
        "yellow" | "yl" => Some(Color::Yellow),
        "green" | "gr" => Some(Color::Green),
        "darkblue" | "db" | "blue" | "navy" => Some(Color::DarkBlue),
        "railroad" | "railroads" | "rr" | "train" | "station" => Some(Color::Railroad),
        "utility" | "utilities" | "util" | "utils" => Some(Color::Utility),
        _ => None,
    }
}

fn parse_color_pair(pair_str: &str) -> Option<(Color, Color)> {
    let sep = if pair_str.contains('/') {
        '/'
    } else if pair_str.contains(',') {
        ','
    } else if pair_str.contains('-') {
        '-'
    } else {
        return None;
    };
    let (a_raw, b_raw) = pair_str.split_once(sep)?;
    let a = parse_color_name(a_raw)?;
    let b = parse_color_name(b_raw)?;
    if a == b {
        return None;
    }
    Some((a, b))
}

fn same_unordered_colors(a: Color, b: Color, x: Color, y: Color) -> bool {
    (a == x && b == y) || (a == y && b == x)
}

fn parse_card_spec(raw: &str) -> Result<CardSpec, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty card name".into());
    }
    let lower = trimmed.to_ascii_lowercase();

    // Check dual cards with explicit color pairs first, e.g.:
    // "Green/DarkBlue Wild", "DualWild(Green,DarkBlue)", "Green/DarkBlue 2x Rent", "Green/DarkBlue Rent"
    if let Some(inner) = lower
        .strip_prefix("dualwild(")
        .and_then(|s| s.strip_suffix(')'))
    {
        if let Some((a, b)) = parse_color_pair(inner) {
            return Ok(CardSpec::Exact(CardKind::DualWild(a, b)));
        }
    }
    if let Some(inner) = lower
        .strip_prefix("dual2xrent(")
        .or_else(|| lower.strip_prefix("dualdoublerent("))
        .and_then(|s| s.strip_suffix(')'))
    {
        if let Some((a, b)) = parse_color_pair(inner) {
            return Ok(CardSpec::Exact(CardKind::DualDoubleRent(a, b)));
        }
    }
    if let Some(inner) = lower
        .strip_prefix("dualrent(")
        .and_then(|s| s.strip_suffix(')'))
    {
        if let Some((a, b)) = parse_color_pair(inner) {
            return Ok(CardSpec::Exact(CardKind::DualRent(a, b)));
        }
    }
    if lower.contains('/') {
        if lower.contains("2x") || lower.contains("double") {
            let pair_part = lower
                .replace("2x rent", "")
                .replace("2xrent", "")
                .replace("double rent", "")
                .replace("rent", "");
            if let Some((a, b)) = parse_color_pair(&pair_part) {
                return Ok(CardSpec::Exact(CardKind::DualDoubleRent(a, b)));
            }
        } else if lower.contains("rent") {
            let pair_part = lower.replace("rent", "");
            if let Some((a, b)) = parse_color_pair(&pair_part) {
                return Ok(CardSpec::Exact(CardKind::DualRent(a, b)));
            }
        } else {
            let pair_part = lower.replace("wild", "").replace("property", "");
            if let Some((a, b)) = parse_color_pair(&pair_part) {
                return Ok(CardSpec::Exact(CardKind::DualWild(a, b)));
            }
        }
    }

    // Money shorthand: "$5M", "$5M Cash", "5M", "$5", "Money(5)", "5"
    let stripped_money = lower
        .trim_start_matches("money(")
        .trim_end_matches(')')
        .replace("cash", "")
        .replace('$', "")
        .replace('m', "")
        .trim()
        .to_string();
    if let Ok(v) = stripped_money.parse::<u8>() {
        if matches!(v, 1 | 2 | 3 | 4 | 5 | 10 | 15) {
            return Ok(CardSpec::Exact(CardKind::Money(v)));
        }
    }

    // Strip "property" suffix for property aliases like "DarkBlue Property"
    if let Some(col_raw) = lower
        .strip_prefix("property(")
        .and_then(|s| s.strip_suffix(')'))
    {
        if let Some(c) = parse_color_name(col_raw) {
            return Ok(CardSpec::Exact(CardKind::Property(c)));
        }
    }
    if lower.ends_with(" property") {
        let prefix = &lower[..lower.len() - " property".len()];
        if let Some(c) = parse_color_name(prefix) {
            return Ok(CardSpec::Exact(CardKind::Property(c)));
        }
    }

    let norm: String = lower
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();

    if let Some(c) = parse_color_name(&norm) {
        return Ok(CardSpec::Exact(CardKind::Property(c)));
    }

    match norm.as_str() {
        "rainbowwild" | "rainbow" | "multiwild" | "superwild" | "wild10" => {
            Ok(CardSpec::Exact(CardKind::RainbowWild))
        }
        "dualwild" | "wild" => Ok(CardSpec::AnyDualWild),
        "dualrent" => Ok(CardSpec::AnyDualRent),
        "dual2xrent" | "dualdoublerent" => Ok(CardSpec::AnyDualDoubleRent),
        "wildrent" | "rent" => Ok(CardSpec::Exact(CardKind::WildRent)),
        "wild2xrent" | "wilddoublerent" | "2xrent" => {
            Ok(CardSpec::Exact(CardKind::WildDoubleRent))
        }
        "dealbreaker" | "db" => Ok(CardSpec::Exact(CardKind::DealBreaker)),
        "justsayno" | "jsn" => Ok(CardSpec::Exact(CardKind::JustSayNo)),
        "passgo" => Ok(CardSpec::Exact(CardKind::PassGo)),
        "debtcollector" => Ok(CardSpec::Exact(CardKind::DebtCollector)),
        "itsmybirthday" | "birthday" => Ok(CardSpec::Exact(CardKind::ItsMyBirthday)),
        "slydeal" => Ok(CardSpec::Exact(CardKind::SlyDeal)),
        "forceddeal" => Ok(CardSpec::Exact(CardKind::ForcedDeal)),
        "house" => Ok(CardSpec::Exact(CardKind::House)),
        "hotel" => Ok(CardSpec::Exact(CardKind::Hotel)),
        "doubletherent" | "doublerent" | "dtr" => Ok(CardSpec::Exact(CardKind::DoubleTheRent)),
        "passgogogo" => Ok(CardSpec::Exact(CardKind::PassGoGoGo)),
        "goagain" => Ok(CardSpec::Exact(CardKind::GoAgain)),
        "shack" => Ok(CardSpec::Exact(CardKind::Shack)),
        "yoink" => Ok(CardSpec::Exact(CardKind::Yoink)),
        "forceddebt" => Ok(CardSpec::Exact(CardKind::ForcedDebt)),
        "heist" => Ok(CardSpec::Exact(CardKind::Heist)),
        "unfairtrade" => Ok(CardSpec::Exact(CardKind::UnfairTrade)),
        "taxcollector" => Ok(CardSpec::Exact(CardKind::TaxCollector)),
        "marketcrash" => Ok(CardSpec::Exact(CardKind::MarketCrash)),
        "superslydeal" | "supersly" => Ok(CardSpec::Exact(CardKind::SuperSlyDeal)),
        "repossession" | "repo" => Ok(CardSpec::Exact(CardKind::Repossession)),
        "toughluck" => Ok(CardSpec::Exact(CardKind::ToughLuck)),
        _ => Err(format!("unknown card name '{trimmed}'")),
    }
}

struct CatalogPool<'a> {
    ruleset: Ruleset,
    catalog: &'a [CardDef],
    used: Vec<bool>,
}

impl<'a> CatalogPool<'a> {
    fn new(ruleset: Ruleset, catalog: &'a [CardDef]) -> Self {
        Self {
            ruleset,
            catalog,
            used: vec![false; catalog.len()],
        }
    }

    fn matches_spec(kind: CardKind, spec: CardSpec, preferred_color: Option<Color>) -> bool {
        match spec {
            CardSpec::Exact(CardKind::DualWild(a, b)) => match kind {
                CardKind::DualWild(x, y) => same_unordered_colors(a, b, x, y),
                _ => false,
            },
            CardSpec::Exact(CardKind::DualRent(a, b)) => match kind {
                CardKind::DualRent(x, y) => same_unordered_colors(a, b, x, y),
                _ => false,
            },
            CardSpec::Exact(CardKind::DualDoubleRent(a, b)) => match kind {
                CardKind::DualDoubleRent(x, y) => same_unordered_colors(a, b, x, y),
                _ => false,
            },
            CardSpec::Exact(target) => kind == target,
            CardSpec::AnyDualWild => match kind {
                CardKind::DualWild(x, y) => preferred_color.is_none_or(|c| x == c || y == c),
                _ => false,
            },
            CardSpec::AnyDualRent => matches!(kind, CardKind::DualRent(_, _)),
            CardSpec::AnyDualDoubleRent => matches!(kind, CardKind::DualDoubleRent(_, _)),
        }
    }

    fn take_spec(&mut self, raw: &str, preferred_color: Option<Color>) -> Result<u16, String> {
        let spec = parse_card_spec(raw)?;
        let mut exists_in_catalog = false;
        for (idx, def) in self.catalog.iter().enumerate() {
            if Self::matches_spec(def.kind, spec, preferred_color) {
                exists_in_catalog = true;
                if !self.used[idx] {
                    self.used[idx] = true;
                    return Ok(def.id);
                }
            }
        }
        if !exists_in_catalog {
            Err(format!(
                "card '{raw}' is not available in the {} ruleset",
                self.ruleset.name()
            ))
        } else {
            Err(format!(
                "card '{raw}' exceeds available copies in the {} deck",
                self.ruleset.name()
            ))
        }
    }

    fn take_optional_kind(&mut self, kind: CardKind) -> Option<u16> {
        for (idx, def) in self.catalog.iter().enumerate() {
            if !self.used[idx] && def.kind == kind {
                self.used[idx] = true;
                return Some(def.id);
            }
        }
        None
    }

    fn remaining_ids(&self) -> Vec<u16> {
        self.catalog
            .iter()
            .enumerate()
            .filter(|(idx, _)| !self.used[*idx])
            .map(|(_, def)| def.id)
            .collect()
    }
}

fn parse_card_category(raw: &str) -> Option<CardCategory> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "money" | "cash" => Some(CardCategory::Money),
        "property" | "prop" | "properties" => Some(CardCategory::Property),
        "action" | "actions" => Some(CardCategory::Action),
        _ => None,
    }
}

fn choose_best_defender_color(ps: &PlayerState, cat: &[CardDef], prefer_complete: bool) -> Color {
    if prefer_complete {
        if let Some(c) = Color::ALL
            .iter()
            .copied()
            .filter(|&c| ps.is_complete_set(c, cat))
            .max_by_key(|&c| c.base_rent(c.set_size()))
        {
            return c;
        }
    }
    Color::ALL
        .iter()
        .copied()
        .filter(|&c| !ps.sets[c.idx()].is_empty())
        .max_by_key(|&c| (ps.sets[c.idx()].len(), c.base_rent(ps.sets[c.idx()].len())))
        .unwrap_or(Color::DarkBlue)
}

fn build_custom_state(val: &JsonVal) -> Result<GameState, String> {
    let ruleset = match val.get_str("ruleset") {
        Some(s) => Ruleset::from_str(s)
            .ok_or_else(|| format!("invalid ruleset '{s}' (expected 'classic' or 'no_mercy')"))?,
        None => Ruleset::Classic,
    };

    let players_arr = val.get_array("players");
    let inferred_n = players_arr.map(|a| a.len()).unwrap_or(2);
    let num_players = val
        .get_u64("num_players")
        .map(|n| n as usize)
        .unwrap_or(inferred_n)
        .clamp(2, 4);

    let pending_val = val.get("pending");
    let is_respond_jsn = pending_val
        .and_then(|p| p.get_str("type"))
        .is_some_and(|t| t.eq_ignore_ascii_case("respond_jsn") || t.eq_ignore_ascii_case("jsn"));

    let plays_left = val
        .get_u64("plays_left")
        .map(|n| n as u8)
        .unwrap_or(if is_respond_jsn { 2 } else { 3 })
        .clamp(if is_respond_jsn { 0 } else { 1 }, 3);

    let catalog = build_catalog(ruleset);
    let mut pool = CatalogPool::new(ruleset, &catalog);
    let mut players: Vec<PlayerState> = (0..num_players)
        .map(|_| PlayerState::new(ruleset))
        .collect();
    let mut opp_hand_sizes: Vec<usize> = vec![5; num_players];
    opp_hand_sizes[0] = 0;

    // 1. Allocate Seat 0 hand from `my_hand` (or fallback to `players[0].hand`)
    let my_hand_arr = val
        .get_array("my_hand")
        .or_else(|| players_arr.and_then(|arr| arr.first()).and_then(|p| p.get_array("hand")));
    if let Some(hand_arr) = my_hand_arr {
        for item in hand_arr {
            let name = item
                .as_str()
                .ok_or_else(|| "each entry in my_hand must be a card name string".to_string())?;
            let id = pool.take_spec(name, None)?;
            players[0].hand.push(id);
        }
    }

    // 2. Allocate each player's public board: bank, sets, buildings, debt chips, and opponent hand_size
    if let Some(p_arr) = players_arr {
        for (seat, pval) in p_arr.iter().take(num_players).enumerate() {
            if let Some(bank_arr) = pval.get_array("bank") {
                for item in bank_arr {
                    let name = item
                        .as_str()
                        .ok_or_else(|| format!("players[{seat}].bank entries must be strings"))?;
                    let id = pool.take_spec(name, None)?;
                    if !catalog[id as usize].kind.can_bank() {
                        return Err(format!(
                            "players[{seat}].bank card '{name}' is a property and cannot be banked"
                        ));
                    }
                    players[seat].bank.push(id);
                }
            }

            if let Some(sets_obj) = pval.get_object("sets") {
                let mut keys: Vec<&String> = sets_obj.keys().collect();
                keys.sort();
                for color_key in keys {
                    let color = parse_color_name(color_key)
                        .ok_or_else(|| format!("unknown color '{color_key}' in players[{seat}].sets"))?;
                    let cards_arr = sets_obj[color_key].as_array().ok_or_else(|| {
                        format!("players[{seat}].sets['{color_key}'] must be an array of card names")
                    })?;
                    for item in cards_arr {
                        let name = item.as_str().ok_or_else(|| {
                            format!("players[{seat}].sets['{color_key}'] entries must be strings")
                        })?;
                        let id = pool.take_spec(name, Some(color))?;
                        if !catalog[id as usize].kind.can_sit_on_color(color) {
                            return Err(format!(
                                "card '{name}' cannot be placed in {} set for seat {seat}",
                                color.name()
                            ));
                        }
                        players[seat].sets[color.idx()].push(id);
                    }
                }
            }

            if let Some(bld_obj) = pval.get_object("buildings") {
                let mut keys: Vec<&String> = bld_obj.keys().collect();
                keys.sort();
                for color_key in keys {
                    let color = parse_color_name(color_key).ok_or_else(|| {
                        format!("unknown color '{color_key}' in players[{seat}].buildings")
                    })?;
                    let bld_arr = bld_obj[color_key].as_array().ok_or_else(|| {
                        format!(
                            "players[{seat}].buildings['{color_key}'] must be an array of building names"
                        )
                    })?;
                    for item in bld_arr {
                        let name = item.as_str().ok_or_else(|| {
                            format!("players[{seat}].buildings['{color_key}'] entries must be strings")
                        })?;
                        let id = pool.take_spec(name, None)?;
                        if !catalog[id as usize].kind.is_building() {
                            return Err(format!(
                                "card '{name}' is not a building (expected House, Hotel, or Shack)"
                            ));
                        }
                        players[seat].buildings[color.idx()].push(id);
                    }
                }
            }

            if seat > 0 {
                if let Some(hs) = pval.get_u64("hand_size") {
                    opp_hand_sizes[seat] = (hs as usize).min(15);
                }
            }

            if ruleset == Ruleset::NoMercy {
                if let Some(debt_arr) = pval.get_array("debt_owed_to") {
                    for item in debt_arr {
                        let Some(cred) = item.as_u64() else {
                            continue;
                        };
                        let cred_usize = cred as usize;
                        if cred_usize < num_players
                            && cred_usize != seat
                            && players[seat].debt_owed_to.len() < 3
                        {
                            players[seat].debt_owed_to.push(cred as u8);
                        }
                    }
                    players[seat].debt_chips_available =
                        3u8.saturating_sub(players[seat].debt_owed_to.len() as u8);
                }
            }
        }
    }

    // 3. Optional public discard pile (improves Bayesian unseen card-counting)
    let mut discard_pile: Vec<u16> = Vec::new();
    if let Some(disc_arr) = val.get_array("discard") {
        for item in disc_arr {
            let name = item
                .as_str()
                .ok_or_else(|| "discard entries must be card name strings".to_string())?;
            let id = pool.take_spec(name, None)?;
            discard_pile.push(id);
        }
    }

    // 4. Pending decision parsing (MainTurn / RespondJsn / PayDebt)
    let mut active_player = 0usize;
    let mut decision = PendingDecision::MainTurn;

    if let Some(pv) = pending_val {
        match pv {
            JsonVal::Null => {}
            JsonVal::Str(s) => {
                if !s.eq_ignore_ascii_case("main") && !s.eq_ignore_ascii_case("main_turn") {
                    return Err(format!(
                        "unsupported pending shorthand '{s}' (use 'main' or an object with 'type')"
                    ));
                }
            }
            JsonVal::Object(_) => {
                let ptype = pv
                    .get_str("type")
                    .unwrap_or("main")
                    .trim()
                    .to_ascii_lowercase();
                match ptype.as_str() {
                    "main" | "main_turn" => {
                        decision = PendingDecision::MainTurn;
                        active_player = 0;
                    }
                    "respond_jsn" | "jsn" => {
                        let jsn_count = pv.get_u64("jsn_count").unwrap_or(0).min(4) as u8;
                        let opp_seat = pv
                            .get_u64("attacker")
                            .or_else(|| pv.get_u64("opponent"))
                            .map(|v| v as usize)
                            .unwrap_or(1);
                        let opp_seat = if opp_seat == 0 || opp_seat >= num_players {
                            1
                        } else {
                            opp_seat
                        };
                        let (attacker, defender) = if jsn_count % 2 == 0 {
                            (opp_seat, 0usize)
                        } else {
                            (0usize, opp_seat)
                        };
                        let effect_raw = pv.get_str("effect").unwrap_or("DealBreaker");
                        let effect_norm: String = effect_raw
                            .chars()
                            .filter(|c| c.is_ascii_alphanumeric())
                            .map(|c| c.to_ascii_lowercase())
                            .collect();
                        let explicit_color = pv.get_str("color").and_then(parse_color_name);
                        let amount_u8 = pv.get_u64("amount").map(|a| a.clamp(1, 60) as u8);

                        let (effect, played_card_kind) = match effect_norm.as_str() {
                            "dealbreaker" | "db" => {
                                let c = explicit_color.unwrap_or_else(|| {
                                    choose_best_defender_color(&players[defender], &catalog, true)
                                });
                                (
                                    PendingEffect::DealBreaker { color: c },
                                    Some(CardKind::DealBreaker),
                                )
                            }
                            "superslydeal" | "supersly" => {
                                let c = explicit_color.unwrap_or_else(|| {
                                    choose_best_defender_color(&players[defender], &catalog, false)
                                });
                                (
                                    PendingEffect::SuperSlyDeal { color: c },
                                    Some(CardKind::SuperSlyDeal),
                                )
                            }
                            "repossession" | "repo" => {
                                (PendingEffect::Repossession, Some(CardKind::Repossession))
                            }
                            "marketcrash" => {
                                (PendingEffect::MarketCrash, Some(CardKind::MarketCrash))
                            }
                            "yoink" => (
                                PendingEffect::Yoink {
                                    amount: amount_u8.unwrap_or(10),
                                },
                                Some(CardKind::Yoink),
                            ),
                            "rent" | "chargerent" | "wildrent" | "dualrent" => (
                                PendingEffect::ChargeRent {
                                    amount: amount_u8.unwrap_or(8),
                                },
                                Some(CardKind::WildRent),
                            ),
                            "debtcollector" => (
                                PendingEffect::DebtCollector {
                                    amount: amount_u8.unwrap_or(5),
                                },
                                Some(CardKind::DebtCollector),
                            ),
                            "birthday" | "itsmybirthday" => (
                                PendingEffect::Birthday {
                                    amount: amount_u8.unwrap_or(2),
                                },
                                Some(CardKind::ItsMyBirthday),
                            ),
                            "slydeal" => {
                                let c = explicit_color.unwrap_or_else(|| {
                                    choose_best_defender_color(&players[defender], &catalog, false)
                                });
                                let card_id = players[defender].sets[c.idx()]
                                    .first()
                                    .copied()
                                    .or_else(|| {
                                        Color::ALL
                                            .iter()
                                            .find_map(|&cc| players[defender].sets[cc.idx()].first().copied())
                                    })
                                    .ok_or_else(|| {
                                        "pending SlyDeal requires at least one property on defender's board"
                                            .to_string()
                                    })?;
                                let real_color = Color::ALL
                                    .iter()
                                    .copied()
                                    .find(|&cc| players[defender].sets[cc.idx()].contains(&card_id))
                                    .unwrap_or(c);
                                (
                                    PendingEffect::SlyDeal {
                                        color: real_color,
                                        card_id,
                                    },
                                    Some(CardKind::SlyDeal),
                                )
                            }
                            "forceddebt" => {
                                (PendingEffect::ForcedDebt, Some(CardKind::ForcedDebt))
                            }
                            "heist" => (PendingEffect::Heist, Some(CardKind::Heist)),
                            "unfairtrade" => {
                                (PendingEffect::UnfairTrade, Some(CardKind::UnfairTrade))
                            }
                            "taxcollector" => {
                                (PendingEffect::TaxCollector, Some(CardKind::TaxCollector))
                            }
                            "toughluck" => {
                                let cat = pv
                                    .get_str("category")
                                    .and_then(parse_card_category)
                                    .unwrap_or(CardCategory::Action);
                                (
                                    PendingEffect::ToughLuck { category: cat },
                                    Some(CardKind::ToughLuck),
                                )
                            }
                            _ => {
                                return Err(format!(
                                    "unsupported pending respond_jsn effect '{effect_raw}'"
                                ));
                            }
                        };

                        // Record the incoming attack card in discard if an unused copy exists,
                        // matching real tabletop card-counting (1 fewer copy left in unseen pool).
                        if let Some(kind) = played_card_kind {
                            if let Some(cid) = pool.take_optional_kind(kind) {
                                discard_pile.push(cid);
                            }
                        }

                        active_player = attacker;
                        decision = PendingDecision::RespondJsn {
                            attacker,
                            defender,
                            whose_turn: 0,
                            jsn_count,
                            passed: match jsn_count {
                                0 => 0,
                                n if n % 2 == 1 => 1 << defender,
                                _ => 1 << attacker,
                            },
                            effect,
                        };
                    }
                    "pay_debt" | "debt" | "pay" => {
                        let creditor = pv
                            .get_u64("creditor")
                            .or_else(|| pv.get_u64("attacker"))
                            .map(|v| v as usize)
                            .unwrap_or(1);
                        let creditor = if creditor == 0 || creditor >= num_players {
                            1
                        } else {
                            creditor
                        };
                        let amount = pv.get_u64("amount").unwrap_or(5).clamp(1, 60) as u8;
                        let paid = pv
                            .get_u64("paid")
                            .unwrap_or(0)
                            .min(amount.saturating_sub(1) as u64)
                            as u8;
                        active_player = creditor;
                        decision = PendingDecision::PayDebt {
                            payer: 0,
                            creditor,
                            amount,
                            paid,
                        };
                    }
                    _ => {
                        return Err(format!(
                            "unsupported pending.type '{ptype}' (expected 'main', 'respond_jsn', or 'pay_debt')"
                        ));
                    }
                }
            }
            _ => return Err("pending must be 'main' or an object".into()),
        }
    }

    // 5. Fill opponent hidden hands + draw pile from remaining catalog cards (exact conservation!)
    let mut remaining = pool.remaining_ids();
    let total_opp_cards: usize = opp_hand_sizes.iter().skip(1).sum();
    if total_opp_cards > remaining.len() {
        return Err(format!(
            "opponent hand_size total ({total_opp_cards}) exceeds remaining unseen catalog cards ({})",
            remaining.len()
        ));
    }

    // Deterministic seed from board fingerprint so identical tabletop snapshots get reproducible draws
    let mut seed: u64 = 0xC057_7AB1_E709_0001u64
        ^ ((ruleset as u64) << 56)
        ^ ((num_players as u64) << 48)
        ^ ((plays_left as u64) << 40);
    for (p, ps) in players.iter().enumerate() {
        for &id in ps
            .hand
            .iter()
            .chain(&ps.bank)
            .chain(ps.sets.iter().flatten())
            .chain(ps.buildings.iter().flatten())
        {
            seed = seed
                .wrapping_mul(0x9E37_79B9_7F4A_7C15)
                .wrapping_add(((p as u64) << 12) ^ (id as u64));
        }
    }
    let mut rng = Rng::from_seed(seed ^ 0x517C_C1B7_2722_0A95);
    rng.shuffle(&mut remaining);

    for seat in 1..num_players {
        for _ in 0..opp_hand_sizes[seat] {
            if let Some(id) = remaining.pop() {
                players[seat].hand.push(id);
            }
        }
    }

    // Estimate a sensible turn_number if caller did not provide one (helps Tough Luck phase).
    let total_board_cards: usize = players
        .iter()
        .map(|ps| {
            ps.bank.len()
                + ps.sets.iter().map(|s| s.len()).sum::<usize>()
                + ps.buildings.iter().map(|b| b.len()).sum::<usize>()
        })
        .sum();
    let inferred_turn = ((total_board_cards / 3) as u32 + 2).clamp(1, 25);
    let turn_number = val
        .get_u64("turn_number")
        .map(|t| (t as u32).clamp(1, 180))
        .unwrap_or(inferred_turn);

    let debts_due = players[active_player].debt_owed_to.len() as u8;
    let state = GameState {
        ruleset,
        catalog: Arc::new(catalog),
        num_players,
        players,
        draw_pile: remaining,
        discard_pile,
        active_player,
        plays_left,
        flips_left: MAX_FLIPS_PER_TURN,
        debts_due,
        turn_number,
        decision,
        continuations: Vec::new(),
        winner: None,
        is_draw: false,
        rng,
        telemetry: Telemetry::new(),
        public_memory: PublicMemory::new(),
    };

    state
        .verify_invariants()
        .map_err(|e| format!("board conservation error: {e}"))?;
    Ok(state)
}

struct CfrProbItem {
    label: String,
    prob: f64,
}

struct CfrGuidanceEntry {
    subgame: &'static str,
    title: String,
    recommendation: String,
    summary: String,
    exploitability: f64,
    probs: Vec<CfrProbItem>,
    expected_value_note: String,
}

struct CfrGuidanceReport {
    primary_subgame: &'static str,
    cfr_bot_action: Option<String>,
    entries: Vec<CfrGuidanceEntry>,
}

fn build_cfr_guidance(
    state: &GameState,
    legal: &[Action],
    advice: &ApexAdvice,
    rng: &mut Rng,
) -> CfrGuidanceReport {
    let bank = cfr_advisor_bank();
    let mut entries: Vec<CfrGuidanceEntry> = Vec::new();
    let mut cfr_bot_action: Option<String> = None;

    // Run `CfrReactionBot` over the ApexBot root choice so we surface its live equilibrium call.
    if !legal.is_empty() {
        let cfr_bot = CfrReactionBot::with_tables(
            "cfr_apex",
            FixedActionBot(advice.best_action),
            bank.tables.clone(),
        );
        let picked = cfr_bot.choose_action(state, legal, rng);
        cfr_bot_action = Some(describe_action(state, picked).label);
    }

    let me = state.decision_player();
    let cat = &state.catalog;

    // 1. JSN Stack & Anti-Bait Equilibrium (whenever responding to a JSN decision)
    if let PendingDecision::RespondJsn {
        attacker,
        defender,
        jsn_count,
        effect,
        ..
    } = &state.decision
    {
        let jsn_tbl = match state.ruleset {
            Ruleset::Classic => &bank.tables.jsn_classic,
            Ruleset::NoMercy => &bank.tables.jsn_no_mercy,
        };
        let my_jsn = state.players[me]
            .hand
            .iter()
            .filter(|&&id| cat[id as usize].kind == CardKind::JustSayNo)
            .count();
        let is_bomb = matches!(
            effect,
            PendingEffect::DealBreaker { .. }
                | PendingEffect::SuperSlyDeal { .. }
                | PendingEffect::Repossession
        );
        let eff_name = describe_effect(effect, cat);

        if my_jsn == 0 {
            entries.push(CfrGuidanceEntry {
                subgame: "jsn",
                title: "JSN Stack Equilibrium".into(),
                recommendation: "Accept Effect (0 JSN in hand)".into(),
                summary: format!(
                    "No Just Say No in hand to block {eff_name}. Accept and preserve board tempo."
                ),
                exploitability: jsn_tbl.solution.exploitability,
                probs: vec![CfrProbItem {
                    label: "Accept Effect".into(),
                    prob: 1.0,
                }],
                expected_value_note: format!("Ruleset: {}", state.ruleset.name()),
            });
        } else if *jsn_count == 0 && me == *defender {
            let d_idx = (my_jsn.min(2) - 1) as usize;
            let def_has_bomb_target = state.players[*defender].complete_sets_count(cat) >= 1
                || (state.ruleset == Ruleset::NoMercy
                    && state.players[*defender].total_properties() >= 2);
            let p_jsn = if is_bomb {
                jsn_tbl.p_defender_jsn_bomb_immediate[d_idx]
            } else if state.plays_left >= 1 && def_has_bomb_target {
                jsn_tbl.p_defender_jsn_bait[d_idx]
            } else {
                // No follow-up plays left or no bomb target exposed -> treat at higher defense rate
                (jsn_tbl.p_defender_jsn_bait[d_idx] + 0.35).min(0.95)
            };
            let rec = if p_jsn >= 0.55 {
                format!("Play Just Say No! ({:.0}% Nash)", p_jsn * 100.0)
            } else if p_jsn <= 0.25 {
                format!("Accept Bait — Hold JSN for Bomb ({:.0}% Hold)", (1.0 - p_jsn) * 100.0)
            } else {
                format!("Mixed Defense: JSN {:.0}% / Hold {:.0}%", p_jsn * 100.0, (1.0 - p_jsn) * 100.0)
            };
            let summary = if is_bomb {
                format!(
                    "{eff_name} is a game-swinging bomb. With {my_jsn} JSN(s) in hand, CFR+ Nash defends at {:.0}% (exploitability {:.5}).",
                    p_jsn * 100.0,
                    jsn_tbl.solution.exploitability
                )
            } else if state.plays_left >= 1 && def_has_bomb_target {
                format!(
                    "{eff_name} with {} play(s) left for {} looks like JSN bait while your board has bomb targets exposed. With {my_jsn} JSN(s), CFR+ Nash JSNs bait only {:.0}% and holds for DealBreaker/SuperSly/Repossession {:.0}% of the time.",
                    state.plays_left,
                    seat_label(*attacker),
                    p_jsn * 100.0,
                    (1.0 - p_jsn) * 100.0
                )
            } else {
                format!(
                    "{eff_name} faces no follow-up bomb window (plays_left={}). CFR+ baseline JSN rate is {:.0}%.",
                    state.plays_left,
                    p_jsn * 100.0
                )
            };
            entries.push(CfrGuidanceEntry {
                subgame: "jsn",
                title: format!(
                    "CFR+ JSN {} Equilibrium",
                    if is_bomb { "Bomb Defense" } else { "Anti-Bait" }
                ),
                recommendation: rec,
                summary,
                exploitability: jsn_tbl.solution.exploitability,
                probs: vec![
                    CfrProbItem {
                        label: "Play Just Say No".into(),
                        prob: p_jsn,
                    },
                    CfrProbItem {
                        label: "Accept / Hold JSN".into(),
                        prob: (1.0 - p_jsn).max(0.0),
                    },
                ],
                expected_value_note: format!(
                    "P(Opp baits w/ 0 JSN)={:.0}% · P(Def double-JSN)={:.0}%",
                    jsn_tbl.p_attacker_bait_first[0] * 100.0,
                    jsn_tbl.p_defender_double_jsn_bomb * 100.0
                ),
            });
        } else if *jsn_count == 1 && me == *attacker {
            let a_idx = (my_jsn.min(2) - 1) as usize;
            let p_counter = jsn_tbl.p_attacker_counter_bomb_immediate[a_idx];
            entries.push(CfrGuidanceEntry {
                subgame: "jsn",
                title: "CFR+ JSN Counter-Stack Equilibrium".into(),
                recommendation: if p_counter >= 0.5 {
                    format!("Counter-JSN ({:.0}% Nash)", p_counter * 100.0)
                } else {
                    format!("Let Block Stand ({:.0}% Hold)", (1.0 - p_counter) * 100.0)
                },
                summary: format!(
                    "Opponent blocked {eff_name} with JSN. With {my_jsn} JSN(s) in hand, CFR+ Nash counter-JSNs {:.0}% of the time.",
                    p_counter * 100.0
                ),
                exploitability: jsn_tbl.solution.exploitability,
                probs: vec![
                    CfrProbItem {
                        label: "Counter with JSN".into(),
                        prob: p_counter,
                    },
                    CfrProbItem {
                        label: "Accept Block".into(),
                        prob: (1.0 - p_counter).max(0.0),
                    },
                ],
                expected_value_note: format!("Stack depth = {jsn_count}"),
            });
        }
    }

    // 2. No Mercy Tough Luck Category Equilibrium (whenever Seat 0 holds ToughLuck)
    let has_tough_luck = state.ruleset == Ruleset::NoMercy
        && state.players[me]
            .hand
            .iter()
            .any(|&id| cat[id as usize].kind == CardKind::ToughLuck);
    if has_tough_luck {
        let phase_idx = if state.turn_number <= 4 {
            0
        } else if state.turn_number <= 10 {
            1
        } else {
            2
        };
        let phase_label = ["Early Game", "Mid Game", "Late Game"][phase_idx];
        let tl = &bank.tables.tough_luck[phase_idx];
        let mut probs = tl.attacker_call_probs;

        // Public-only unseen card-counting modulation (mirrors CfrReactionBot::maybe_cfr_tough_luck)
        let mut pub_counts = [0u32; 3];
        let mut count_card = |id: u16| match cat[id as usize].kind.category() {
            CardCategory::Action => pub_counts[0] += 1,
            CardCategory::Property => pub_counts[1] += 1,
            CardCategory::Money => pub_counts[2] += 1,
        };
        for &id in &state.discard_pile {
            count_card(id);
        }
        for &id in &state.players[me].hand {
            count_card(id);
        }
        for p in &state.players {
            for &id in p
                .bank
                .iter()
                .chain(p.sets.iter().flatten())
                .chain(p.buildings.iter().flatten())
            {
                count_card(id);
            }
        }
        let unseen = [
            58u32.saturating_sub(pub_counts[0]) as f64,
            39u32.saturating_sub(pub_counts[1]) as f64,
            18u32.saturating_sub(pub_counts[2]) as f64,
        ];
        let unseen_tot = (unseen[0] + unseen[1] + unseen[2]).max(1.0);
        let deck_base = [58.0 / 115.0, 39.0 / 115.0, 18.0 / 115.0];
        for i in 0..3 {
            let ratio = ((unseen[i] / unseen_tot) / deck_base[i]).clamp(0.65, 1.45);
            probs[i] *= ratio;
        }
        let norm: f64 = probs.iter().sum::<f64>().max(1e-12);
        for p in &mut probs {
            *p /= norm;
        }

        let labels = ["Action", "Property", "Money"];
        let best_i = (0..3)
            .max_by(|&a, &b| probs[a].total_cmp(&probs[b]))
            .unwrap_or(0);
        entries.push(CfrGuidanceEntry {
            subgame: "tough_luck",
            title: format!("CFR+ Tough Luck Call ({phase_label})"),
            recommendation: format!("Call {} ({:.0}% Nash-Counted)", labels[best_i], probs[best_i] * 100.0),
            summary: format!(
                "Modulated by live unseen deck pool ({:.0} Act / {:.0} Prop / {:.0} Mon unseen): call Action {:.0}%, Property {:.0}%, Money {:.0}%. Expected steal: {:.2} cards.",
                unseen[0],
                unseen[1],
                unseen[2],
                probs[0] * 100.0,
                probs[1] * 100.0,
                probs[2] * 100.0,
                tl.expected_cards_stolen
            ),
            exploitability: tl.solution.exploitability,
            probs: vec![
                CfrProbItem { label: "Call Action".into(), prob: probs[0] },
                CfrProbItem { label: "Call Property".into(), prob: probs[1] },
                CfrProbItem { label: "Call Money".into(), prob: probs[2] },
            ],
            expected_value_note: format!("E[cards stolen] = {:.2} · {phase_label}", tl.expected_cards_stolen),
        });
    }

    // 3. No Mercy Debt Settlement & Debt-Chip Leverage Equilibrium
    if state.ruleset == Ruleset::NoMercy {
        let my_owed = state.players[me].debt_owed_to.len();
        let opp_owes_me: usize = state
            .players
            .iter()
            .enumerate()
            .filter(|&(s, _)| s != me)
            .map(|(_, ps)| ps.debt_owed_to.iter().filter(|&&c| c as usize == me).count())
            .sum();
        let has_forced_debt = state.players[me]
            .hand
            .iter()
            .any(|&id| cat[id as usize].kind == CardKind::ForcedDebt);
        let paying_shortfall = matches!(
            state.decision,
            PendingDecision::PayDebt { amount, paid, .. }
                if (amount.saturating_sub(paid) as u32) > state.players[me].total_payable_value(cat)
        );

        if my_owed > 0 || paying_shortfall {
            let k = my_owed.max(1).min(3);
            let d = &bank.debt_chips[k - 1];
            let mix = d.p_borderline_gift_mix;
            entries.push(CfrGuidanceEntry {
                subgame: "debt_settlement",
                title: format!("CFR+ Debt Settlement ({k} Chip{})", if k > 1 { "s" } else { "" }),
                recommendation: "Gift Dead/Poison Card First (Low-$ / Dead Dual Rent)".into(),
                summary: format!(
                    "Owing {k} chip(s) costs ~{:.1} EV pts ({:.1} tempo + {:.1} gift swing). Remember creditor MUST immediately play your gifted card: prioritize low-value cash ($1M-$2M) or dead dual-rent/GoAgain poison gifts over live bombs or properties. Borderline Nash gift mix: Shield/Poison {:.0}%, Property {:.0}%, Live Action {:.0}%.",
                    d.ev_cost_debtor,
                    d.tempo_loss_component,
                    d.gift_swing_component,
                    mix[0] * 100.0,
                    mix[1] * 100.0,
                    mix[2] * 100.0
                ),
                exploitability: d.solution.exploitability,
                probs: vec![
                    CfrProbItem { label: "Poison / Shield Gift".into(), prob: mix[0] },
                    CfrProbItem { label: "Property Gift".into(), prob: mix[1] },
                    CfrProbItem { label: "Live Action Gift".into(), prob: mix[2] },
                ],
                expected_value_note: format!(
                    "EV cost = -{:.1} pts · Debtor JSN vs debt: {:.0}% (borderline) / {:.0}% (poison-rich)",
                    d.ev_cost_debtor,
                    d.p_debtor_jsn_when_borderline * 100.0,
                    d.p_debtor_jsn_when_poison_rich * 100.0
                ),
            });
        } else if opp_owes_me > 0 || has_forced_debt {
            let k = opp_owes_me.max(1).min(3);
            let d = &bank.debt_chips[k - 1];
            entries.push(CfrGuidanceEntry {
                subgame: "debt_settlement",
                title: format!("CFR+ Creditor Debt Leverage ({k} Chip{})", if k > 1 { "s" } else { "" }),
                recommendation: format!(
                    "Press Debt Chip: {:.0}% (High Synergy) / {:.0}% (Low Synergy)",
                    d.p_creditor_press_high_synergy * 100.0,
                    d.p_creditor_press_low_synergy * 100.0
                ),
                summary: format!(
                    "Putting an opponent into {k} debt chip(s) inflicts ~{:.1} EV pts ({:.1} tempo + {:.1} gift swing). If they hand you a live action, CFR+ plays it immediately {:.0}% (high synergy) vs banking it.",
                    d.ev_cost_debtor,
                    d.tempo_loss_component,
                    d.gift_swing_component,
                    d.p_creditor_play_gifted_action[1] * 100.0
                ),
                exploitability: d.solution.exploitability,
                probs: vec![
                    CfrProbItem {
                        label: "Press Debt (High Synergy)".into(),
                        prob: d.p_creditor_press_high_synergy,
                    },
                    CfrProbItem {
                        label: "Press Debt (Low Synergy)".into(),
                        prob: d.p_creditor_press_low_synergy,
                    },
                ],
                expected_value_note: format!(
                    "Debtor EV penalty = -{:.1} pts",
                    d.ev_cost_debtor
                ),
            });
        }
    }

    let primary_subgame = entries.first().map(|e| e.subgame).unwrap_or("none");
    CfrGuidanceReport {
        primary_subgame,
        cfr_bot_action,
        entries,
    }
}

fn handle_advise_custom(state: &Arc<ServerState>, body: &str) -> (u16, &'static str, String) {
    let val = match parse_json(body) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("invalid json: {e}")),
    };

    let custom_state = match build_custom_state(&val) {
        Ok(s) => s,
        Err(e) => return err_json(400, &e),
    };

    let simulations = val
        .get_u64("simulations")
        .map(|n| n as usize)
        .unwrap_or(32)
        .min(64);

    let legal = custom_state.legal_actions();
    let (coach, ckpts_used) = state.checkpoints.make_apex_rl(
        "apex_tabletop_advisor",
        custom_state.ruleset,
        custom_state.num_players,
        simulations,
    );

    let seed = val.get_u64("seed").unwrap_or_else(|| {
        (custom_state.turn_number as u64)
            .wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ (custom_state.draw_pile.len() as u64).wrapping_mul(0xBF58_476D_1CE4_E5B9)
            ^ 0x7AB1_E709_C0AC_4002
    });
    let mut rng = Rng::from_seed(seed);
    let advice = coach.advise(&custom_state, &legal, &mut rng);
    let cfr = build_cfr_guidance(&custom_state, &legal, &advice, &mut rng);

    (
        200,
        "application/json; charset=utf-8",
        serialize_custom_advice(&custom_state, &legal, &advice, &ckpts_used, &cfr),
    )
}

fn serialize_custom_advice(
    state: &GameState,
    legal: &[Action],
    advice: &ApexAdvice,
    checkpoints_loaded: &[String],
    cfr: &CfrGuidanceReport,
) -> String {
    let ckpts: Vec<String> = checkpoints_loaded.iter().map(|s| json_str(s)).collect();
    let (phase, banner) = describe_decision(state);

    let moves_json: Vec<String> = advice
        .top_moves
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let meta = describe_action(state, m.action);
            let act_idx = legal
                .iter()
                .position(|&a| a == m.action)
                .map(|idx| idx.to_string())
                .unwrap_or_else(|| "null".into());
            let delta_wp = m.win_prob - advice.baseline_win_prob;
            format!(
                r#"{{"rank":{},"action_idx":{},"category":{},"label":{},"detail":{},"win_prob":{},"utility":{},"delta_win_prob":{},"delta_vs_baseline":{},"delta_vs_best":{},"visits":{},"is_lethal":{}}}"#,
                i + 1,
                act_idx,
                json_str(meta.category),
                json_str(&meta.label),
                json_str(&meta.detail),
                json_f64(m.win_prob),
                json_f64(m.utility),
                json_f64(delta_wp),
                json_f64(m.delta_vs_baseline),
                json_f64(m.delta_vs_best),
                m.visits,
                m.is_lethal
            )
        })
        .collect();

    let opps_json: Vec<String> = advice
        .opponents
        .iter()
        .map(|o| {
            format!(
                r#"{{"seat":{},"hand_len":{},"p_jsn":{},"p_deal_breaker":{},"p_super_sly":{},"p_market_crash":{},"p_repossession":{}}}"#,
                o.seat,
                o.hand_len,
                json_f64(o.p_jsn),
                json_f64(o.p_deal_breaker),
                json_f64(o.p_super_sly),
                json_f64(o.p_market_crash),
                json_f64(o.p_repossession)
            )
        })
        .collect();

    let cfr_entries_json: Vec<String> = cfr
        .entries
        .iter()
        .map(|e| {
            let probs: Vec<String> = e
                .probs
                .iter()
                .map(|p| format!(r#"{{"label":{},"prob":{}}}"#, json_str(&p.label), json_f64(p.prob)))
                .collect();
            format!(
                r#"{{"subgame":{},"title":{},"recommendation":{},"summary":{},"exploitability":{},"expected_value_note":{},"probs":[{}]}}"#,
                json_str(e.subgame),
                json_str(&e.title),
                json_str(&e.recommendation),
                json_str(&e.summary),
                json_f64(e.exploitability),
                json_str(&e.expected_value_note),
                probs.join(",")
            )
        })
        .collect();

    let mut combined_explanation = advice.explanation.clone();
    if let Some(primary) = cfr.entries.first() {
        if !combined_explanation.is_empty() {
            combined_explanation.push_str(" | ");
        }
        combined_explanation.push_str(&format!("CFR+: {}", primary.summary));
    }

    let board_players: Vec<String> = state
        .players
        .iter()
        .enumerate()
        .map(|(seat, ps)| {
            format!(
                r#"{{"seat":{},"complete_sets":{},"bank_total":{},"hand_count":{},"total_properties":{},"debt_owed_count":{}}}"#,
                seat,
                ps.complete_sets_count(&state.catalog),
                ps.bank_value(&state.catalog),
                ps.hand.len(),
                ps.total_properties(),
                ps.debt_owed_to.len()
            )
        })
        .collect();

    let lethal_json = advice
        .lethal
        .map(json_f64)
        .unwrap_or_else(|| "null".into());
    let cfr_act_json = cfr
        .cfr_bot_action
        .as_deref()
        .map(json_str)
        .unwrap_or_else(|| "null".into());

    format!(
        r#"{{"ruleset":{},"num_players":{},"plays_left":{},"turn_number":{},"decision_player":{},"decision":{{"phase":{},"banner":{}}},"simulations":{},"checkpoints_loaded":[{}],"baseline_win_prob":{},"baseline_utility":{},"lethal_prob":{},"top_moves":[{}],"threats":{{"unseen_count":{},"jsn_remaining":{},"deal_breaker_remaining":{},"super_sly_remaining":{},"market_crash_remaining":{},"repossession_remaining":{},"tough_luck_remaining":{},"p_any_jsn":{},"p_any_deal_breaker":{},"p_any_super_sly":{},"p_any_market_crash":{},"p_any_repossession":{},"opponents":[{}]}},"cfr_guidance":{{"active":{},"primary_subgame":{},"cfr_bot_action":{},"entries":[{}]}},"board_summary":{{"draw_pile_count":{},"discard_pile_count":{},"legal_actions_count":{},"players":[{}]}},"explanation":{}}}"#,
        json_str(state.ruleset.name()),
        state.num_players,
        state.plays_left,
        state.turn_number,
        state.decision_player(),
        json_str(phase),
        json_str(&banner),
        advice.simulations,
        ckpts.join(","),
        json_f64(advice.baseline_win_prob),
        json_f64(advice.baseline_utility),
        lethal_json,
        moves_json.join(","),
        advice.unseen_count,
        advice.threats.just_say_no,
        advice.threats.deal_breaker,
        advice.threats.super_sly_deal,
        advice.threats.market_crash,
        advice.threats.repossession,
        advice.threats.tough_luck,
        json_f64(advice.p_any_jsn),
        json_f64(advice.p_any_deal_breaker),
        json_f64(advice.p_any_super_sly),
        json_f64(advice.p_any_market_crash),
        json_f64(advice.p_any_repossession),
        opps_json.join(","),
        !cfr.entries.is_empty(),
        json_str(cfr.primary_subgame),
        cfr_act_json,
        cfr_entries_json.join(","),
        state.draw_pile.len(),
        state.discard_pile.len(),
        legal.len(),
        board_players.join(","),
        json_str(&combined_explanation)
    )
}

fn default_seed() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(20_261_225);
    nanos ^ 0xA5A5_5A5A_F0F0_0F0F
}

// ---------------------------------------------------------------------------
// Card, Action & Decision Human-Readable Descriptions
// ---------------------------------------------------------------------------

struct ActionMeta {
    category: &'static str,
    label: String,
    detail: String,
    card_id: Option<u16>,
    hand_idx: Option<u8>,
    color: Option<Color>,
    target: Option<u8>,
}

fn card_for_hand_slot(state: &GameState, seat: usize, hand_idx: u8) -> Option<u16> {
    if let PendingDecision::DebtCardPlay { card_id, .. } = state.decision {
        return Some(card_id);
    }
    state
        .players
        .get(seat)
        .and_then(|ps| ps.hand.get(hand_idx as usize).copied())
}

fn card_display_name(kind: CardKind) -> String {
    match kind {
        CardKind::Money(v) => format!("${v}M Cash"),
        CardKind::Property(c) => format!("{} Property", c.name()),
        CardKind::DualWild(a, b) => format!("{}/{} Wild", a.name(), b.name()),
        CardKind::RainbowWild => "Rainbow Wild".into(),
        CardKind::DualRent(a, b) => format!("{}/{} Rent", a.name(), b.name()),
        CardKind::WildRent => "Wild Rent".into(),
        CardKind::DualDoubleRent(a, b) => format!("{}/{} 2x Rent", a.name(), b.name()),
        CardKind::WildDoubleRent => "Wild 2x Rent".into(),
        CardKind::DealBreaker => "Deal Breaker".into(),
        CardKind::JustSayNo => "Just Say No".into(),
        CardKind::PassGo => "Pass Go".into(),
        CardKind::DebtCollector => "Debt Collector".into(),
        CardKind::ItsMyBirthday => "It's My Birthday".into(),
        CardKind::SlyDeal => "Sly Deal".into(),
        CardKind::ForcedDeal => "Forced Deal".into(),
        CardKind::House => "House".into(),
        CardKind::Hotel => "Hotel".into(),
        CardKind::DoubleTheRent => "Double The Rent".into(),
        CardKind::PassGoGoGo => "Pass Go Go Go".into(),
        CardKind::GoAgain => "Go Again".into(),
        CardKind::Shack => "Shack".into(),
        CardKind::Yoink => "Yoink!".into(),
        CardKind::ForcedDebt => "Forced Debt".into(),
        CardKind::Heist => "Heist".into(),
        CardKind::UnfairTrade => "Unfair Trade".into(),
        CardKind::TaxCollector => "Tax Collector".into(),
        CardKind::MarketCrash => "Market Crash".into(),
        CardKind::SuperSlyDeal => "Super Sly Deal".into(),
        CardKind::Repossession => "Repossession".into(),
        CardKind::ToughLuck => "Tough Luck".into(),
    }
}

fn card_hint(kind: CardKind) -> &'static str {
    match kind {
        CardKind::Money(_) => "Bank cash to pay debts",
        CardKind::Property(_) => "Build color sets (3 complete wins)",
        CardKind::DualWild(_, _) => "Flippable dual-color wild",
        CardKind::RainbowWild => "Fits any color set (with 1 real prop)",
        CardKind::DualRent(_, _) => "Charge all opponents rent",
        CardKind::WildRent => "Charge rent on any color (Classic: 1 opponent, No Mercy: all)",
        CardKind::DualDoubleRent(_, _) => "Charge all opponents 2x rent",
        CardKind::WildDoubleRent => "Charge ALL opponents 2x rent on any color",
        CardKind::DealBreaker => "Steal an entire complete set",
        CardKind::JustSayNo => "Block an action against you",
        CardKind::PassGo => "Draw 2 cards",
        CardKind::DebtCollector => "Charge 1 opponent $5M",
        CardKind::ItsMyBirthday => "Charge all opponents $2M",
        CardKind::SlyDeal => "Steal 1 incomplete property",
        CardKind::ForcedDeal => "Swap 1 property with opponent",
        CardKind::House => "+$3M rent on a complete set",
        CardKind::Hotel => "+$4M rent on a House set",
        CardKind::DoubleTheRent => "Double a rent charge",
        CardKind::PassGoGoGo => "Draw up to 7 cards in hand",
        CardKind::GoAgain => "End turn and take another turn",
        CardKind::Shack => "+$5M rent on any property set",
        CardKind::Yoink => "Charge 1 opponent $10M",
        CardKind::ForcedDebt => "Force 1 opponent to take a debt chip",
        CardKind::Heist => "Steal 1 card of your choice from each opponent's bank",
        CardKind::UnfairTrade => "Swap banks with 1 opponent",
        CardKind::TaxCollector => "Opponent keeps 1 bank card, gives rest",
        CardKind::MarketCrash => "Take 1 property from every opponent",
        CardKind::SuperSlyDeal => "Sweep all matching-color props on table",
        CardKind::Repossession => "Opponent keeps 1 property, gives rest",
        CardKind::ToughLuck => "Steal all cards of 1 type from opponent's hand",
    }
}

fn card_colors(kind: CardKind) -> Vec<&'static str> {
    match kind {
        CardKind::Property(c) => vec![c.name()],
        CardKind::DualWild(a, b) | CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b) => {
            vec![a.name(), b.name()]
        }
        CardKind::RainbowWild => vec!["Rainbow"],
        _ => Vec::new(),
    }
}

fn seat_label(seat: usize) -> String {
    if seat == 0 {
        "You".into()
    } else {
        format!("Seat {seat}")
    }
}

fn describe_action(state: &GameState, action: Action) -> ActionMeta {
    let me = state.decision_player();
    let cat = &state.catalog;
    let mut meta = ActionMeta {
        category: "action",
        label: String::new(),
        detail: String::new(),
        card_id: None,
        hand_idx: None,
        color: None,
        target: None,
    };

    let card_info = |h: u8| -> (Option<u16>, String, u8) {
        if let Some(id) = card_for_hand_slot(state, me, h) {
            let def = &cat[id as usize];
            (Some(id), card_display_name(def.kind), def.bank_value)
        } else {
            (None, format!("Card #{h}"), 0)
        }
    };

    match action {
        Action::EndTurn => {
            meta.category = "turn";
            meta.label = "End Turn".into();
            meta.detail = if state.plays_left > 0 {
                format!("{} play(s) left", state.plays_left)
            } else {
                "No plays left".into()
            };
        }
        Action::BankCard { hand_idx } => {
            let (id, name, val) = card_info(hand_idx);
            meta.category = "bank";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = format!("Bank {name} (+${val}M)");
            meta.detail = "Add to bank".into();
        }
        Action::PlayProperty { hand_idx, color } => {
            let (id, name, _) = card_info(hand_idx);
            let cur = state.players[me].sets[color.idx()].len();
            let sz = color.set_size();
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Play {name} -> {}", color.name());
            meta.detail = format!("{}/{} set", cur + 1, sz);
        }
        Action::FlipWild {
            from_color,
            card_idx,
            to_color,
        } => {
            let id = state.players[me].sets[from_color.idx()]
                .get(card_idx as usize)
                .copied();
            meta.category = "property";
            meta.card_id = id;
            meta.color = Some(to_color);
            meta.label = format!("Flip Wild: {} -> {}", from_color.name(), to_color.name());
            meta.detail = "Free wild re-assign".into();
        }
        Action::PlayPassGo { hand_idx } => {
            let (id, name, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = format!("Play {name}");
            meta.detail = if state.ruleset == Ruleset::NoMercy {
                "Draw up to 7 cards".into()
            } else {
                "Draw 2 cards".into()
            };
        }
        Action::PlayGoAgain { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Play Go Again".into();
            meta.detail = "Draw 2 & start an extra turn".into();
        }
        Action::PlayHouse { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Build House on {}", color.name());
            meta.detail = "+$3M rent".into();
        }
        Action::PlayHotel { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Build Hotel on {}", color.name());
            meta.detail = "+$4M rent".into();
        }
        Action::PlayShack { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Build Shack on {}", color.name());
            meta.detail = "+$5M rent".into();
        }
        Action::PlayRent {
            hand_idx,
            color,
            target,
            double_count,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let base = state.players[me].rent_for_color(color, state.ruleset, cat);
            let is_built_in_2x = id.is_some_and(|cid| {
                matches!(
                    cat[cid as usize].kind,
                    CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent
                )
            });
            let mult = if is_built_in_2x {
                2u16
            } else {
                1u16 << double_count.min(2)
            };
            let total = base as u16 * mult;
            meta.category = "rent";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.target = target;
            let mult_tag = if mult > 1 { format!("{mult}x ") } else { String::new() };
            let tgt_tag = match target {
                Some(t) => format!("vs {}", seat_label(t as usize)),
                None => "vs All".into(),
            };
            meta.label = format!("{mult_tag}Rent {} (${total}M) {tgt_tag}", color.name());
            meta.detail = if double_count > 0 {
                format!("Uses +{double_count} Double Rent")
            } else {
                format!("Base ${base}M")
            };
        }
        Action::PlayDebtCollector { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Debt Collector ($5M) -> {}", seat_label(target as usize));
            meta.detail = "Collect $5M".into();
        }
        Action::PlayBirthday { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "It's My Birthday ($2M vs All)".into();
            meta.detail = "Collect $2M each".into();
        }
        Action::PlaySlyDeal {
            hand_idx,
            target,
            color,
            card_idx,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let stolen = state.players[target as usize].sets[color.idx()]
                .get(card_idx as usize)
                .map(|&cid| cat[cid as usize].kind.short_name())
                .unwrap_or("Prop");
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.target = Some(target);
            meta.label = format!(
                "Sly Deal: steal {stolen} ({}) from {}",
                color.name(),
                seat_label(target as usize)
            );
            meta.detail = "Steal 1 incomplete property".into();
        }
        Action::PlayForcedDeal {
            hand_idx,
            my_color,
            my_card_idx,
            target,
            target_color,
            target_card_idx,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let mine = state.players[me].sets[my_color.idx()]
                .get(my_card_idx as usize)
                .map(|&cid| cat[cid as usize].kind.short_name())
                .unwrap_or("Prop");
            let theirs = state.players[target as usize].sets[target_color.idx()]
                .get(target_card_idx as usize)
                .map(|&cid| cat[cid as usize].kind.short_name())
                .unwrap_or("Prop");
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(target_color);
            meta.target = Some(target);
            meta.label = format!(
                "Forced Deal: give {mine} ({}) for {theirs} ({}) from {}",
                my_color.name(),
                target_color.name(),
                seat_label(target as usize)
            );
            meta.detail = "Swap properties".into();
        }
        Action::PlayDealBreaker {
            hand_idx,
            target,
            color,
        } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.target = Some(target);
            meta.label = format!(
                "Deal Breaker: steal {} set from {}",
                color.name(),
                seat_label(target as usize)
            );
            meta.detail = "Steals complete set + buildings".into();
        }
        Action::PlayYoink { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Yoink! ($10M) -> {}", seat_label(target as usize));
            meta.detail = "Charge $10M".into();
        }
        Action::PlayForcedDebt { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Forced Debt -> {}", seat_label(target as usize));
            meta.detail = "Force opponent to hand you a Debt Chip".into();
        }
        Action::PlayHeist { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Heist (1 bank card from each opponent)".into();
            meta.detail = "Bank raid".into();
        }
        Action::PlayUnfairTrade { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Unfair Trade: swap banks with {}", seat_label(target as usize));
            meta.detail = format!(
                "Your ${}M <-> their ${}M",
                state.players[me].bank_value(cat),
                state.players[target as usize].bank_value(cat)
            );
        }
        Action::PlayTaxCollector { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Tax Collector -> {}", seat_label(target as usize));
            meta.detail = "Target keeps 1 bank card, surrenders rest".into();
        }
        Action::PlayMarketCrash { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Market Crash (take 1 prop from each opp)".into();
            meta.detail = "Works even on complete sets".into();
        }
        Action::PlaySuperSlyDeal { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Super Sly Deal: sweep all {}", color.name());
            meta.detail = "Steals matching cards + wilds from every opp".into();
        }
        Action::PlayRepossession { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Repossession -> {}", seat_label(target as usize));
            meta.detail = "Target keeps 1 property, surrenders rest".into();
        }
        Action::PlayToughLuck {
            hand_idx,
            target,
            category,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let cat_name = match category {
                CardCategory::Money => "Money",
                CardCategory::Property => "Property",
                CardCategory::Action => "Action",
            };
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!(
                "Tough Luck ({cat_name}) -> {}",
                seat_label(target as usize)
            );
            meta.detail = format!("Steal all {cat_name} cards from hand");
        }
        Action::SettleDebt { hand_idx, debt_idx } => {
            let (id, name, _) = card_info(hand_idx);
            let cred = state.players[me]
                .debt_owed_to
                .get(debt_idx as usize)
                .copied()
                .unwrap_or(1);
            meta.category = "settle";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(cred);
            meta.label = format!("Give {name} to {} (settle debt chip)", seat_label(cred as usize));
            meta.detail = "Creditor must immediately play this card".into();
        }
        Action::AcceptEffect => {
            meta.category = "jsn";
            meta.label = "Accept Effect (Hold JSN)".into();
            meta.detail = "Allow action to resolve".into();
        }
        Action::PlayJsn { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "jsn";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Play Just Say No!".into();
            meta.detail = "Cancel or counter the effect".into();
        }
        Action::PayBank { bank_idx } => {
            let id = state.players[me].bank.get(bank_idx as usize).copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| (format!("Bank #{bank_idx}"), 0));
            meta.category = "pay";
            meta.card_id = id;
            meta.label = format!("Pay {name} (${val}M) from Bank");
            meta.detail = "Bank payment".into();
        }
        Action::PayProp { color, prop_idx } => {
            let id = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| ("Property".into(), 0));
            meta.category = "pay";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Pay {name} (${val}M) from {}", color.name());
            meta.detail = "Property payment".into();
        }
        Action::PayBuilding { color, bld_idx } => {
            let id = state.players[me].buildings[color.idx()]
                .get(bld_idx as usize)
                .copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| ("Building".into(), 0));
            meta.category = "pay";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Pay {name} (${val}M) from {}", color.name());
            meta.detail = "Building payment".into();
        }
        Action::PickMarketCrashProp { color, prop_idx } => {
            let victim = match state.decision {
                PendingDecision::ChooseMarketCrashPick { victim, .. } => victim,
                _ => 0,
            };
            let id = state.players[victim].sets[color.idx()]
                .get(prop_idx as usize)
                .copied();
            let name = id
                .map(|cid| card_display_name(cat[cid as usize].kind))
                .unwrap_or_else(|| "Property".into());
            meta.category = "choice";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Take {name} ({}) from {}", color.name(), seat_label(victim));
            meta.detail = "Market Crash pick".into();
        }
        Action::PickHeistCard { bank_idx } => {
            if let PendingDecision::ChooseHeistPick { victim, .. } = state.decision {
                let id = state.players[victim].bank[bank_idx as usize];
                let def = &cat[id as usize];
                meta.card_id = Some(id);
                meta.label =
                    format!("Take {} (${}M) from {}", card_display_name(def.kind), def.bank_value, seat_label(victim));
            }
            meta.category = "choice";
            meta.detail = "Heist pick".into();
        }
        Action::AssignWithoutShack { target } => {
            meta.category = "choice";
            meta.target = Some(target);
            meta.label = format!("Give card to {} without its Shack", seat_label(target as usize));
            meta.detail = "The Shack goes with a later card of this set".into();
        }
        Action::KeepTaxBank { bank_idx } => {
            let id = state.players[me].bank.get(bank_idx as usize).copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| ("Bank card".into(), 0));
            meta.category = "choice";
            meta.card_id = id;
            meta.label = format!("Keep {name} (${val}M)");
            meta.detail = "Tax Collector — surrender all other bank cards".into();
        }
        Action::KeepRepossessionProp { color, prop_idx } => {
            let id = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .copied();
            let name = id
                .map(|cid| card_display_name(cat[cid as usize].kind))
                .unwrap_or_else(|| "Property".into());
            meta.category = "choice";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Keep {name} ({})", color.name());
            meta.detail = "Repossession — surrender all other properties".into();
        }
        Action::AssignToPlayer { target } => {
            meta.category = "choice";
            meta.target = Some(target);
            meta.label = format!("Give card to {}", seat_label(target as usize));
            meta.detail = "Assign surrendered card".into();
        }
        Action::DiscardCard { hand_idx } => {
            let (id, name, val) = card_info(hand_idx);
            meta.category = "discard";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = format!("Discard {name} (${val}M)");
            meta.detail = "Trim hand down to 7 cards".into();
        }
    }
    meta
}

fn describe_effect(effect: &PendingEffect, cat: &[CardDef]) -> String {
    match effect {
        PendingEffect::ChargeRent { amount } => format!("${amount}M Rent"),
        PendingEffect::DebtCollector { amount } => format!("Debt Collector (${amount}M)"),
        PendingEffect::Birthday { amount } => format!("It's My Birthday (${amount}M)"),
        PendingEffect::SlyDeal { color, card_id } => format!(
            "Sly Deal on {} ({})",
            cat[*card_id as usize].kind.short_name(),
            color.name()
        ),
        PendingEffect::ForcedDeal {
            my_color,
            target_color,
            ..
        } => format!("Forced Deal ({} <-> {})", my_color.name(), target_color.name()),
        PendingEffect::DealBreaker { color } => format!("Deal Breaker on {} set", color.name()),
        PendingEffect::Yoink { amount } => format!("Yoink! (${amount}M)"),
        PendingEffect::ForcedDebt => "Forced Debt (hand over Debt Chip)".into(),
        PendingEffect::Heist => "Heist (1 bank card)".into(),
        PendingEffect::UnfairTrade => "Unfair Trade (swap banks)".into(),
        PendingEffect::TaxCollector => "Tax Collector (keep only 1 bank card)".into(),
        PendingEffect::MarketCrash => "Market Crash (lose 1 property)".into(),
        PendingEffect::SuperSlyDeal { color } => format!("Super Sly Deal ({})", color.name()),
        PendingEffect::Repossession => "Repossession (keep only 1 property)".into(),
        PendingEffect::ToughLuck { category } => format!("Tough Luck ({category:?})"),
    }
}

fn describe_decision(state: &GameState) -> (&'static str, String) {
    if let Some(w) = state.winner {
        return (
            "GameOver",
            if w == 0 {
                "Victory! You completed 3 full property sets!".into()
            } else {
                format!("Seat {w} completed 3 full property sets and won the match.")
            },
        );
    }
    if state.is_draw {
        return ("GameOver", "Draw — turn limit reached.".into());
    }
    match &state.decision {
        PendingDecision::MainTurn => {
            if state.ruleset == Ruleset::NoMercy
                && state.active_player == 0
                && !state.players[0].debt_owed_to.is_empty()
                && state.plays_left > 0
                && !state.players[0].hand.is_empty()
            {
                (
                    "SettleDebt",
                    format!(
                        "Mandatory No Mercy Debt Settlement: hand 1 card to settle a debt chip ({} play(s) left).",
                        state.plays_left
                    ),
                )
            } else {
                (
                    "MainTurn",
                    format!(
                        "Your Turn (Turn {}) — {} play(s) remaining.",
                        state.turn_number, state.plays_left
                    ),
                )
            }
        }
        PendingDecision::RespondJsn {
            attacker,
            defender,
            jsn_count,
            effect,
            ..
        } => {
            let eff = describe_effect(effect, &state.catalog);
            if *jsn_count % 2 == 0 {
                (
                    "RespondJsn",
                    format!(
                        "{} played {eff} against {} — Play Just Say No or Accept?",
                        seat_label(*attacker),
                        seat_label(*defender)
                    ),
                )
            } else {
                (
                    "RespondJsn",
                    format!(
                        "{} blocked {eff} with Just Say No (stack={jsn_count}) — Counter with Just Say No?",
                        seat_label(*defender)
                    ),
                )
            }
        }
        PendingDecision::PayDebt {
            creditor,
            amount,
            paid,
            ..
        } => {
            let rem = amount.saturating_sub(*paid);
            (
                "PayDebt",
                format!(
                    "Pay Debt: You owe ${rem}M remaining (of ${amount}M) to {}.",
                    seat_label(*creditor)
                ),
            )
        }
        PendingDecision::ChooseMarketCrashPick { victim, .. } => (
            "ChooseMarketCrashPick",
            format!("Market Crash: pick 1 property to take from {}.", seat_label(*victim)),
        ),
        PendingDecision::ChooseHeistPick { victim, .. } => (
            "ChooseHeistPick",
            format!("Heist: pick 1 bank card to take from {}.", seat_label(*victim)),
        ),
        PendingDecision::ChooseTaxKeep { attacker, .. } => (
            "ChooseTaxKeep",
            format!(
                "Tax Collector ({}): choose 1 bank card to keep; the rest are surrendered.",
                seat_label(*attacker)
            ),
        ),
        PendingDecision::AssignTaxCard { card_id, .. } => (
            "AssignTaxCard",
            format!(
                "Tax Collector: choose which opponent receives {}.",
                card_display_name(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::ChooseRepossessionKeep { attacker, .. } => (
            "ChooseRepossessionKeep",
            format!(
                "Repossession ({}): choose 1 property to keep; the rest are surrendered.",
                seat_label(*attacker)
            ),
        ),
        PendingDecision::AssignRepossessionCard { card_id, .. } => (
            "AssignRepossessionCard",
            format!(
                "Repossession: choose which opponent receives {}.",
                card_display_name(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::DebtCardPlay {
            debtor, card_id, ..
        } => (
            "DebtCardPlay",
            format!(
                "Debt Settled! {} gave you {} — play it immediately!",
                seat_label(*debtor),
                card_display_name(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::Discard { player } => (
            "Discard",
            format!(
                "Hand limit (7): discard {} card(s) to end your turn.",
                state.players[*player].hand.len().saturating_sub(7)
            ),
        ),
    }
}

// ---------------------------------------------------------------------------
// JSON Serialization (Zero Dependencies)
// ---------------------------------------------------------------------------

fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{:.5}", v)
    } else {
        "0.0".into()
    }
}

fn serialize_card(def: &CardDef) -> String {
    let cat = match def.kind.category() {
        CardCategory::Money => "Money",
        CardCategory::Property => "Property",
        CardCategory::Action => "Action",
    };
    let colors: Vec<String> = card_colors(def.kind).into_iter().map(json_str).collect();
    format!(
        r#"{{"id":{},"name":{},"short_name":{},"bank_value":{},"category":{},"colors":[{}],"hint":{}}}"#,
        def.id,
        json_str(&card_display_name(def.kind)),
        json_str(def.kind.short_name()),
        def.bank_value,
        json_str(cat),
        colors.join(","),
        json_str(card_hint(def.kind))
    )
}

fn serialize_session(sess: &GameSession) -> String {
    let s = &sess.state;
    let cat = &s.catalog;
    let (phase, banner) = describe_decision(s);

    // Precompute which debtors' chips each seat is holding
    let mut held_from: Vec<Vec<usize>> = vec![Vec::new(); s.num_players];
    for (debtor, ps) in s.players.iter().enumerate() {
        for &cred in &ps.debt_owed_to {
            if let Some(v) = held_from.get_mut(cred as usize) {
                v.push(debtor);
            }
        }
    }

    let mut players_json = Vec::with_capacity(s.num_players);
    for (seat, ps) in s.players.iter().enumerate() {
        let spec = &sess.seats[seat];
        let mut sets_json = Vec::with_capacity(Color::ALL.len());
        for c in Color::ALL {
            let cards: Vec<String> = ps.sets[c.idx()]
                .iter()
                .map(|&id| serialize_card(&cat[id as usize]))
                .collect();
            let bldgs: Vec<String> = ps.buildings[c.idx()]
                .iter()
                .map(|&id| json_str(cat[id as usize].kind.short_name()))
                .collect();
            sets_json.push(format!(
                r#"{{"color":{},"count":{},"set_size":{},"is_complete":{},"rent":{},"cards":[{}],"buildings":[{}]}}"#,
                json_str(c.name()),
                ps.sets[c.idx()].len(),
                c.set_size(),
                ps.is_complete_set(c, cat),
                ps.rent_for_color(c, s.ruleset, cat),
                cards.join(","),
                bldgs.join(",")
            ));
        }

        let bank_cards: Vec<String> = ps
            .bank
            .iter()
            .map(|&id| serialize_card(&cat[id as usize]))
            .collect();

        // Information-set safe: only Seat 0's hand is sent during live play.
        let hand_json = if seat == 0 {
            let hc: Vec<String> = ps
                .hand
                .iter()
                .map(|&id| serialize_card(&cat[id as usize]))
                .collect();
            format!("[{}]", hc.join(","))
        } else {
            "null".into()
        };

        let owed: Vec<String> = ps.debt_owed_to.iter().map(|c| c.to_string()).collect();
        let held: Vec<String> = held_from[seat].iter().map(|d| d.to_string()).collect();

        players_json.push(format!(
            r#"{{"seat":{},"name":{},"bot_id":{},"complete_sets":{},"bank_total":{},"hand_count":{},"hand":{},"bank":[{}],"sets":[{}],"debt_chips_available":{},"debt_owed_to":[{}],"debt_held_from":[{}]}}"#,
            seat,
            json_str(&spec.name),
            json_str(&spec.bot_id),
            ps.complete_sets_count(cat),
            ps.bank_value(cat),
            ps.hand.len(),
            hand_json,
            bank_cards.join(","),
            sets_json.join(","),
            ps.debt_chips_available,
            owed.join(","),
            held.join(",")
        ));
    }

    let legal = if s.is_terminal() || s.decision_player() != 0 {
        Vec::new()
    } else {
        s.legal_actions()
    };
    let legal_json: Vec<String> = legal
        .iter()
        .enumerate()
        .map(|(idx, &a)| {
            let m = describe_action(s, a);
            format!(
                r#"{{"idx":{},"category":{},"label":{},"detail":{},"card_id":{},"hand_idx":{},"color":{},"target":{}}}"#,
                idx,
                json_str(m.category),
                json_str(&m.label),
                json_str(&m.detail),
                m.card_id.map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
                m.hand_idx.map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
                m.color.map(|c| json_str(c.name())).unwrap_or_else(|| "null".into()),
                m.target.map(|t| t.to_string()).unwrap_or_else(|| "null".into())
            )
        })
        .collect();

    let log_json: Vec<String> = sess
        .log
        .iter()
        .map(|e| {
            format!(
                r#"{{"id":{},"turn":{},"seat":{},"actor":{},"text":{},"kind":{}}}"#,
                e.id,
                e.turn,
                e.seat,
                json_str(&e.actor),
                json_str(&e.text),
                json_str(e.kind)
            )
        })
        .collect();

    let top_discard = s
        .discard_pile
        .last()
        .map(|&id| serialize_card(&cat[id as usize]))
        .unwrap_or_else(|| "null".into());

    let winner = s
        .winner
        .map(|w| w.to_string())
        .unwrap_or_else(|| "null".into());

    format!(
        r#"{{"game_id":{},"ruleset":{},"num_players":{},"turn_number":{},"active_player":{},"decision_player":{},"plays_left":{},"flips_left":{},"draw_pile_count":{},"discard_pile_count":{},"top_discard":{},"is_terminal":{},"is_draw":{},"winner":{},"decision":{{"phase":{},"banner":{}}},"players":[{}],"legal_actions":[{}],"log":[{}]}}"#,
        json_str(&sess.game_id),
        json_str(s.ruleset.name()),
        s.num_players,
        s.turn_number,
        s.active_player,
        s.decision_player(),
        s.plays_left,
        s.flips_left,
        s.draw_pile.len(),
        s.discard_pile.len(),
        top_discard,
        s.is_terminal(),
        s.is_draw,
        winner,
        json_str(phase),
        json_str(&banner),
        players_json.join(","),
        legal_json.join(","),
        log_json.join(",")
    )
}

fn serialize_advice(
    game_id: &str,
    state: &GameState,
    legal: &[Action],
    advice: &ApexAdvice,
    checkpoints_loaded: &[String],
) -> String {
    let ckpts: Vec<String> = checkpoints_loaded.iter().map(|s| json_str(s)).collect();
    let moves_json: Vec<String> = advice
        .top_moves
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let meta = describe_action(state, m.action);
            let act_idx = legal
                .iter()
                .position(|&a| a == m.action)
                .map(|idx| idx.to_string())
                .unwrap_or_else(|| "null".into());
            let delta_wp = m.win_prob - advice.baseline_win_prob;
            format!(
                r#"{{"rank":{},"action_idx":{},"category":{},"label":{},"detail":{},"win_prob":{},"utility":{},"delta_win_prob":{},"delta_vs_baseline":{},"delta_vs_best":{},"visits":{},"is_lethal":{}}}"#,
                i + 1,
                act_idx,
                json_str(meta.category),
                json_str(&meta.label),
                json_str(&meta.detail),
                json_f64(m.win_prob),
                json_f64(m.utility),
                json_f64(delta_wp),
                json_f64(m.delta_vs_baseline),
                json_f64(m.delta_vs_best),
                m.visits,
                m.is_lethal
            )
        })
        .collect();

    let opps_json: Vec<String> = advice
        .opponents
        .iter()
        .map(|o| {
            format!(
                r#"{{"seat":{},"hand_len":{},"p_jsn":{},"p_deal_breaker":{},"p_super_sly":{},"p_market_crash":{},"p_repossession":{}}}"#,
                o.seat,
                o.hand_len,
                json_f64(o.p_jsn),
                json_f64(o.p_deal_breaker),
                json_f64(o.p_super_sly),
                json_f64(o.p_market_crash),
                json_f64(o.p_repossession)
            )
        })
        .collect();

    let lethal_json = advice
        .lethal
        .map(json_f64)
        .unwrap_or_else(|| "null".into());

    format!(
        r#"{{"game_id":{},"decision_player":{},"simulations":{},"checkpoints_loaded":[{}],"baseline_win_prob":{},"baseline_utility":{},"lethal_prob":{},"top_moves":[{}],"threats":{{"unseen_count":{},"jsn_remaining":{},"deal_breaker_remaining":{},"super_sly_remaining":{},"market_crash_remaining":{},"repossession_remaining":{},"tough_luck_remaining":{},"p_any_jsn":{},"p_any_deal_breaker":{},"p_any_super_sly":{},"p_any_market_crash":{},"p_any_repossession":{},"opponents":[{}]}},"explanation":{}}}"#,
        json_str(game_id),
        state.decision_player(),
        advice.simulations,
        ckpts.join(","),
        json_f64(advice.baseline_win_prob),
        json_f64(advice.baseline_utility),
        lethal_json,
        moves_json.join(","),
        advice.unseen_count,
        advice.threats.just_say_no,
        advice.threats.deal_breaker,
        advice.threats.super_sly_deal,
        advice.threats.market_crash,
        advice.threats.repossession,
        advice.threats.tough_luck,
        json_f64(advice.p_any_jsn),
        json_f64(advice.p_any_deal_breaker),
        json_f64(advice.p_any_super_sly),
        json_f64(advice.p_any_market_crash),
        json_f64(advice.p_any_repossession),
        opps_json.join(","),
        json_str(&advice.explanation)
    )
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency JSON Parser (for API requests & test validation)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Array(Vec<JsonVal>),
    Object(HashMap<String, JsonVal>),
}

impl JsonVal {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            JsonVal::Num(n) if *n >= 0.0 && n.is_finite() => Some(*n as u64),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Array(a) => Some(a),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&HashMap<String, JsonVal>> {
        match self {
            JsonVal::Object(m) => Some(m),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Object(m) => m.get(key),
            _ => None,
        }
    }

    pub fn get_object(&self, key: &str) -> Option<&HashMap<String, JsonVal>> {
        self.get(key).and_then(JsonVal::as_object)
    }

    pub fn get_str(&self, key: &str) -> Option<&str> {
        self.get(key).and_then(JsonVal::as_str)
    }

    pub fn get_u64(&self, key: &str) -> Option<u64> {
        self.get(key).and_then(JsonVal::as_u64)
    }

    pub fn get_array(&self, key: &str) -> Option<&[JsonVal]> {
        self.get(key).and_then(JsonVal::as_array)
    }
}

pub fn parse_json(input: &str) -> Result<JsonVal, String> {
    let mut p = JsonParser {
        bytes: input.as_bytes(),
        pos: 0,
    };
    let v = p.parse_value(0)?;
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return Err(format!("trailing bytes at offset {}", p.pos));
    }
    Ok(v)
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonVal, String> {
        if depth > 64 {
            return Err("json nesting too deep".into());
        }
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(depth + 1),
            Some(b'[') => self.parse_array(depth + 1),
            Some(b'"') => self.parse_string().map(JsonVal::Str),
            Some(b't') => self.expect_lit(b"true", JsonVal::Bool(true)),
            Some(b'f') => self.expect_lit(b"false", JsonVal::Bool(false)),
            Some(b'n') => self.expect_lit(b"null", JsonVal::Null),
            Some(b'-') | Some(b'0'..=b'9') => self.parse_number(),
            Some(c) => Err(format!("unexpected byte '{}' at {}", c as char, self.pos)),
            None => Err("unexpected end of json".into()),
        }
    }

    fn expect_lit(&mut self, lit: &[u8], val: JsonVal) -> Result<JsonVal, String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err(format!("invalid literal at {}", self.pos))
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err(format!("expected '\"' at {}", self.pos));
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            match b {
                b'"' => return Ok(out),
                b'\\' => {
                    if self.pos >= self.bytes.len() {
                        return Err("unterminated escape".into());
                    }
                    let esc = self.bytes[self.pos];
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'b' => out.push('\x08'),
                        b'f' => out.push('\x0c'),
                        b'u' => {
                            if self.pos + 4 > self.bytes.len() {
                                return Err("truncated \\u escape".into());
                            }
                            let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                                .map_err(|_| "bad utf8 in \\u")?;
                            let code = u32::from_str_radix(hex, 16)
                                .map_err(|_| "bad hex in \\u")?;
                            self.pos += 4;
                            if let Some(ch) = char::from_u32(code) {
                                out.push(ch);
                            }
                        }
                        _ => return Err(format!("unknown escape \\{}", esc as char)),
                    }
                }
                _ => {
                    // Decode UTF-8 multi-byte sequences cleanly
                    let start = self.pos - 1;
                    let width = if b < 0x80 {
                        1
                    } else if b & 0xE0 == 0xC0 {
                        2
                    } else if b & 0xF0 == 0xE0 {
                        3
                    } else if b & 0xF8 == 0xF0 {
                        4
                    } else {
                        return Err("invalid utf8 byte in string".into());
                    };
                    if start + width > self.bytes.len() {
                        return Err("truncated utf8 sequence".into());
                    }
                    let s = std::str::from_utf8(&self.bytes[start..start + width])
                        .map_err(|_| "invalid utf8 in string")?;
                    out.push_str(s);
                    self.pos = start + width;
                }
            }
        }
        Err("unterminated string".into())
    }

    fn parse_number(&mut self) -> Result<JsonVal, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while let Some(b) = self.peek() {
            if matches!(b, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid utf8 in number")?;
        let n: f64 = s.parse().map_err(|_| format!("invalid number '{s}'"))?;
        Ok(JsonVal::Num(n))
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.pos += 1; // '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Array(items));
                }
                _ => return Err(format!("expected ',' or ']' at {}", self.pos)),
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.pos += 1; // '{'
        let mut map = HashMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Object(map));
        }
        loop {
            self.skip_ws();
            let k = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(format!("expected ':' at {}", self.pos));
            }
            self.pos += 1;
            let v = self.parse_value(depth)?;
            map.insert(k, v);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Object(map));
                }
                _ => return Err(format!("expected ',' or '}}' at {}", self.pos)),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Integration Tests (Real TCP HTTP Routes + Full Game Completion)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn http_request(
        addr: SocketAddr,
        method: &str,
        path: &str,
        body: Option<&str>,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).expect("connect to test server");
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        let body_str = body.unwrap_or("");
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
            body_str.len()
        );
        stream.write_all(req.as_bytes()).unwrap();
        stream.flush().unwrap();

        let mut resp = String::new();
        stream.read_to_string(&mut resp).unwrap();
        let (head, payload) = resp.split_once("\r\n\r\n").expect("valid HTTP response");
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, payload.to_string())
    }

    #[test]
    fn web_server_serves_index_and_health() {
        let server = spawn_server("127.0.0.1:0", None).expect("spawn server");

        let (status, html) = http_request(server.addr, "GET", "/", None);
        assert_eq!(status, 200);
        assert!(html.contains("Monopoly Deal"));
        assert!(html.contains("/api/advise"));
        assert!(html.contains("/api/advise-custom"));
        assert!(html.contains("Tabletop Advisor"));
        assert!(html.contains("/api/step"));

        let (h_status, h_body) = http_request(server.addr, "GET", "/api/health", None);
        assert_eq!(h_status, 200);
        let parsed = parse_json(&h_body).expect("valid health json");
        assert_eq!(parsed.get("ok").and_then(JsonVal::as_bool), Some(true));
        let ckpts = parsed.get_array("checkpoints").expect("checkpoints array");
        assert!(
            !ckpts.is_empty(),
            "expected repo checkpoints (.mdn1/.mdl1) to be loaded"
        );

        server.stop();
    }

    #[test]
    fn web_server_advise_returns_top3_and_bayesian_threats() {
        let server = spawn_server("127.0.0.1:0", None).expect("spawn server");

        for (ruleset, num_players) in [("classic", 2), ("no_mercy", 4)] {
            let new_body = format!(
                r#"{{"ruleset":"{ruleset}","num_players":{num_players},"opponents":["apex_rl_48","grandmaster","no_mercy_predator"],"seed":4242}}"#
            );
            let (st, resp) = http_request(server.addr, "POST", "/api/new", Some(&new_body));
            assert_eq!(st, 200);
            let state_json = parse_json(&resp).expect("valid /api/new json");
            let game_id = state_json.get_str("game_id").expect("game_id").to_string();
            assert_eq!(state_json.get_str("ruleset"), Some(ruleset));
            assert_eq!(state_json.get_u64("num_players"), Some(num_players));

            // Opponent hands must stay redacted
            let players = state_json.get_array("players").unwrap();
            assert_eq!(players.len(), num_players as usize);
            assert!(players[0].get("hand").unwrap().as_array().is_some());
            assert_eq!(players[1].get("hand"), Some(&JsonVal::Null));

            let adv_req = format!(r#"{{"game_id":"{game_id}","simulations":8}}"#);
            let (ast, aresp) = http_request(server.addr, "POST", "/api/advise", Some(&adv_req));
            assert_eq!(ast, 200);
            let adv = parse_json(&aresp).expect("valid /api/advise json");
            let top = adv.get_array("top_moves").expect("top_moves array");
            assert!(!top.is_empty() && top.len() <= 3);
            let best_idx = top[0].get_u64("action_idx").expect("valid action_idx");
            let legal_len = state_json.get_array("legal_actions").unwrap().len() as u64;
            assert!(best_idx < legal_len);

            let threats = adv.get("threats").expect("threats obj");
            let p_jsn = threats.get("p_any_jsn").and_then(JsonVal::as_f64).unwrap();
            let p_db = threats
                .get("p_any_deal_breaker")
                .and_then(JsonVal::as_f64)
                .unwrap();
            let p_ss = threats
                .get("p_any_super_sly")
                .and_then(JsonVal::as_f64)
                .unwrap();
            assert!((0.0..=1.0).contains(&p_jsn));
            assert!((0.0..=1.0).contains(&p_db));
            assert!((0.0..=1.0).contains(&p_ss));
            assert!(!adv.get_str("explanation").unwrap_or("").is_empty());

            let ckpts = adv.get_array("checkpoints_loaded").unwrap();
            assert!(
                !ckpts.is_empty(),
                "expected Apex Coach to load PPO/Linear checkpoints"
            );
        }

        server.stop();
    }

    #[test]
    fn web_server_completes_full_classic_and_no_mercy_games_via_http() {
        let server = spawn_server("127.0.0.1:0", None).expect("spawn server");

        for (ruleset, opp, seed) in [
            ("classic", "greedy", 101u64),
            ("no_mercy", "no_mercy_predator", 202u64),
        ] {
            let new_body = format!(
                r#"{{"ruleset":"{ruleset}","num_players":2,"opponent":"{opp}","seed":{seed}}}"#
            );
            let (st, resp) = http_request(server.addr, "POST", "/api/new", Some(&new_body));
            assert_eq!(st, 200);
            let mut cur = parse_json(&resp).expect("valid /api/new json");
            let game_id = cur.get_str("game_id").unwrap().to_string();

            let mut steps = 0usize;
            while cur.get("is_terminal").and_then(JsonVal::as_bool) != Some(true) && steps < 600 {
                let legal = cur.get_array("legal_actions").unwrap();
                assert!(!legal.is_empty(), "non-terminal human turn must have legal actions");

                // Periodically exercise /api/advise mid-game and follow its #1 pick!
                let action_idx = if steps % 12 == 0 {
                    let adv_req = format!(r#"{{"game_id":"{game_id}","simulations":4}}"#);
                    let (ast, aresp) =
                        http_request(server.addr, "POST", "/api/advise", Some(&adv_req));
                    assert_eq!(ast, 200);
                    let adv = parse_json(&aresp).expect("valid mid-game /api/advise json");
                    adv.get_array("top_moves")
                        .and_then(|arr| arr.first())
                        .and_then(|m| m.get_u64("action_idx"))
                        .unwrap_or(0)
                } else {
                    0
                };

                let step_req = format!(r#"{{"game_id":"{game_id}","action_idx":{action_idx}}}"#);
                let (sst, sresp) =
                    http_request(server.addr, "POST", "/api/step", Some(&step_req));
                assert_eq!(sst, 200);
                cur = parse_json(&sresp).expect("valid /api/step json");
                steps += 1;
            }

            assert_eq!(
                cur.get("is_terminal").and_then(JsonVal::as_bool),
                Some(true),
                "{ruleset} game should reach terminal state cleanly (steps={steps})"
            );
        }

        // Verify error handling (bad json, bad route, unknown game_id) never panics
        let (st404, b404) = http_request(server.addr, "GET", "/api/nope", None);
        assert_eq!(st404, 404);
        assert!(parse_json(&b404).is_ok());

        let (st400, b400) = http_request(server.addr, "POST", "/api/step", Some("{bad json"));
        assert_eq!(st400, 400);
        assert!(parse_json(&b400).is_ok());

        let (st_unk, b_unk) = http_request(
            server.addr,
            "POST",
            "/api/advise",
            Some(r#"{"game_id":"missing"}"#),
        );
        assert_eq!(st_unk, 404);
        assert!(parse_json(&b_unk).is_ok());

        server.stop();
    }

    #[test]
    fn web_server_all_selectable_ai_opponents_and_3p_4p_tables() {
        let server = spawn_server("127.0.0.1:0", None).expect("spawn server");

        // 4P table combining distinct opponents
        let body = r#"{"ruleset":"no_mercy","num_players":4,"opponents":["apex_rl_48","apex_48","ppo_pfsp"],"seed":777}"#;
        let (st, resp) = http_request(server.addr, "POST", "/api/new", Some(body));
        assert_eq!(st, 200);
        let parsed = parse_json(&resp).expect("valid 4P json");
        let game_id = parsed.get_str("game_id").unwrap().to_string();
        let players = parsed.get_array("players").unwrap();
        assert_eq!(players.len(), 4);
        assert_eq!(players[1].get_str("bot_id"), Some("apex_rl_48"));
        assert_eq!(players[2].get_str("bot_id"), Some("apex_48"));
        assert_eq!(players[3].get_str("bot_id"), Some("ppo_pfsp"));

        // Verify GET /api/state works cleanly
        let (gst, gresp) = http_request(
            server.addr,
            "GET",
            &format!("/api/state?game_id={game_id}"),
            None,
        );
        assert_eq!(gst, 200);
        assert_eq!(
            parse_json(&gresp).unwrap().get_str("game_id"),
            Some(game_id.as_str())
        );

        // Exercise remaining bots in a 3P Classic table and step through one full round
        let body3 = r#"{"ruleset":"classic","num_players":3,"opponents":["grandmaster","no_mercy_predator"],"seed":888}"#;
        let (st3, resp3) = http_request(server.addr, "POST", "/api/new", Some(body3));
        assert_eq!(st3, 200);
        let p3 = parse_json(&resp3).expect("valid 3P json");
        let gid3 = p3.get_str("game_id").unwrap().to_string();
        let legal = p3.get_array("legal_actions").unwrap();
        // Pick EndTurn (always last or find category == "turn") to let all AI seats play a turn!
        let end_idx = legal
            .iter()
            .find(|a| a.get_str("category") == Some("turn"))
            .and_then(|a| a.get_u64("idx"))
            .unwrap_or(0);
        let (sst, sresp) = http_request(
            server.addr,
            "POST",
            "/api/step",
            Some(&format!(r#"{{"game_id":"{gid3}","action_idx":{end_idx}}}"#)),
        );
        assert_eq!(sst, 200);
        let after = parse_json(&sresp).expect("valid json after 3P AI round");
        assert!(after.get_u64("turn_number").unwrap() >= 2);
        assert!(!after.get_array("log").unwrap().is_empty());

        server.stop();
    }

    #[test]
    fn web_server_advise_custom_tabletop_scenarios_and_cfr_guidance() {
        let server = spawn_server("127.0.0.1:0", None).expect("spawn server");

        // 1. No Mercy Debt Trap + Tough Luck + ppo_v2 + linear_es + apex_profile checkpoints
        let debt_req = r#"{
            "ruleset": "no_mercy",
            "num_players": 2,
            "plays_left": 3,
            "simulations": 8,
            "my_hand": ["DealBreaker", "JustSayNo", "DarkBlue", "Shack", "$5M", "ToughLuck"],
            "players": [
                {
                    "bank": ["$2M"],
                    "sets": { "DarkBlue": ["DarkBlue"], "Brown": ["Brown", "Brown"] },
                    "buildings": { "DarkBlue": ["Shack"] },
                    "debt_owed_to": [1]
                },
                {
                    "bank": ["$10M", "$3M"],
                    "sets": { "Green": ["Green", "Green", "Green"] },
                    "buildings": {},
                    "hand_size": 5,
                    "debt_owed_to": []
                }
            ],
            "pending": "main"
        }"#;
        let (st, resp) = http_request(server.addr, "POST", "/api/advise-custom", Some(debt_req));
        assert_eq!(st, 200, "unexpected error: {resp}");
        let parsed = parse_json(&resp).expect("valid custom debt json");
        assert_eq!(parsed.get_str("ruleset"), Some("no_mercy"));
        assert_eq!(parsed.get_u64("num_players"), Some(2));
        assert_eq!(
            parsed.get("decision").and_then(|d| d.get_str("phase")),
            Some("SettleDebt")
        );
        let top = parsed.get_array("top_moves").expect("top_moves");
        assert!(!top.is_empty() && top.len() <= 3);
        assert_eq!(top[0].get_str("category"), Some("settle"));

        // Verify ppo_v2 + linear_es + apex_profile loaded
        let ckpts: Vec<&str> = parsed
            .get_array("checkpoints_loaded")
            .unwrap()
            .iter()
            .filter_map(JsonVal::as_str)
            .collect();
        assert!(
            ckpts.iter().any(|c| c.contains("ppo_v2_no_mercy")),
            "expected ppo_v2 checkpoint, got {ckpts:?}"
        );
        assert!(
            ckpts.iter().any(|c| c.contains("linear_no_mercy")),
            "expected linear_es checkpoint, got {ckpts:?}"
        );
        assert!(
            ckpts.iter().any(|c| c.contains("apex_profile_no_mercy")),
            "expected apex_profile checkpoint, got {ckpts:?}"
        );

        // Verify CFR+ guidance includes both Tough Luck and Debt Settlement
        let cfr = parsed.get("cfr_guidance").expect("cfr_guidance");
        assert_eq!(cfr.get("active").and_then(JsonVal::as_bool), Some(true));
        let entries = cfr.get_array("entries").expect("cfr entries");
        assert!(entries.iter().any(|e| e.get_str("subgame") == Some("tough_luck")));
        assert!(entries
            .iter()
            .any(|e| e.get_str("subgame") == Some("debt_settlement")));

        // Verify exact unseen count conservation: 115 No Mercy cards - (6 hand + 1 bank + 3 props + 1 bld + 2 bank + 3 props) = 99 unseen
        let threats = parsed.get("threats").expect("threats");
        assert_eq!(threats.get_u64("unseen_count"), Some(99));
        let p_jsn = threats.get("p_any_jsn").and_then(JsonVal::as_f64).unwrap();
        assert!((0.0..=1.0).contains(&p_jsn));

        // 2. JSN Bait Dilemma (No Mercy RespondJsn on MarketCrash with attacker plays_left=2)
        let jsn_req = r#"{
            "ruleset": "no_mercy",
            "num_players": 3,
            "plays_left": 2,
            "simulations": 6,
            "my_hand": ["JustSayNo", "DarkBlue", "$5M", "PassGoGoGo"],
            "players": [
                {
                    "bank": ["$3M"],
                    "sets": { "DarkBlue": ["DarkBlue", "Green/DarkBlue Wild"], "Brown": ["Brown"] },
                    "buildings": { "DarkBlue": ["Shack"] },
                    "debt_owed_to": []
                },
                {
                    "bank": ["$4M"],
                    "sets": { "Pink": ["Pink", "Pink", "Pink"], "Utility": ["Utility", "Utility"] },
                    "buildings": {},
                    "hand_size": 5,
                    "debt_owed_to": []
                },
                {
                    "bank": ["$1M"],
                    "sets": {},
                    "buildings": {},
                    "hand_size": 4,
                    "debt_owed_to": []
                }
            ],
            "pending": { "type": "respond_jsn", "effect": "MarketCrash", "attacker": 1 }
        }"#;
        let (st2, resp2) = http_request(server.addr, "POST", "/api/advise-custom", Some(jsn_req));
        assert_eq!(st2, 200, "unexpected error: {resp2}");
        let p2 = parse_json(&resp2).expect("valid jsn json");
        assert_eq!(
            p2.get("decision").and_then(|d| d.get_str("phase")),
            Some("RespondJsn")
        );
        let cfr2 = p2.get("cfr_guidance").unwrap();
        assert_eq!(cfr2.get_str("primary_subgame"), Some("jsn"));
        assert!(cfr2.get_str("cfr_bot_action").is_some());

        // 3. Pay Debt pending decision (Classic 2P)
        let pay_req = r#"{
            "ruleset": "classic",
            "num_players": 2,
            "plays_left": 2,
            "simulations": 6,
            "my_hand": ["DealBreaker", "PassGo"],
            "players": [
                {
                    "bank": ["$5M", "$3M", "$2M"],
                    "sets": { "DarkBlue": ["DarkBlue", "DarkBlue"] },
                    "buildings": { "DarkBlue": ["House"] },
                    "debt_owed_to": []
                },
                {
                    "bank": ["$4M"],
                    "sets": { "Red": ["Red", "Red"] },
                    "buildings": {},
                    "hand_size": 5,
                    "debt_owed_to": []
                }
            ],
            "pending": { "type": "pay_debt", "amount": 10 }
        }"#;
        let (st3, resp3) = http_request(server.addr, "POST", "/api/advise-custom", Some(pay_req));
        assert_eq!(st3, 200, "unexpected error: {resp3}");
        let p3 = parse_json(&resp3).expect("valid pay_debt json");
        assert_eq!(
            p3.get("decision").and_then(|d| d.get_str("phase")),
            Some("PayDebt")
        );
        assert_eq!(
            p3.get_array("top_moves").unwrap()[0].get_str("category"),
            Some("pay")
        );
        let ckpts3: Vec<&str> = p3
            .get_array("checkpoints_loaded")
            .unwrap()
            .iter()
            .filter_map(JsonVal::as_str)
            .collect();
        assert!(ckpts3.iter().any(|c| c.contains("ppo_v2_classic")));
        assert!(ckpts3.iter().any(|c| c.contains("apex_profile_classic")));

        // 4. Invalid card for ruleset & catalog overflow return 400 cleanly
        let bad_req = r#"{"ruleset":"classic","num_players":2,"my_hand":["Shack"]}"#;
        let (st_bad, resp_bad) =
            http_request(server.addr, "POST", "/api/advise-custom", Some(bad_req));
        assert_eq!(st_bad, 400);
        assert!(parse_json(&resp_bad).unwrap().get_str("error").is_some());

        let dup_req = r#"{"ruleset":"classic","num_players":2,"my_hand":["DarkBlue","DarkBlue","DarkBlue"]}"#;
        let (st_dup, resp_dup) =
            http_request(server.addr, "POST", "/api/advise-custom", Some(dup_req));
        assert_eq!(st_dup, 400);
        assert!(parse_json(&resp_dup).unwrap().get_str("error").is_some());

        server.stop();
    }

    #[test]
    fn web_server_hides_accept_effect_and_enforces_http_header_limits() {
        // 1. Verify AcceptEffect is never logged (prevents hidden JSN oracle leak).
        let state_arc = Arc::new(ServerState::new(None));
        let sess = state_arc
            .create_session(Ruleset::Classic, 2, &["greedy".into()], 42)
            .unwrap();
        {
            let mut guard = sess.lock().unwrap();
            let before_len = guard.log.len();
            let before_id = guard.next_log_id;
            // Construct a synthetic RespondJsn decision where Seat 1 accepts effect.
            guard.state.decision = PendingDecision::RespondJsn {
                attacker: 0,
                defender: 1,
                whose_turn: 1,
                jsn_count: 0,
                passed: 0,
                effect: PendingEffect::DebtCollector { amount: 5 },
            };
            guard.apply_action(Action::AcceptEffect);
            assert_eq!(guard.log.len(), before_len, "AcceptEffect must not append to public log");
            assert_eq!(guard.next_log_id, before_id, "AcceptEffect must not increment next_log_id");
        }

        // 2. Verify oversized headers and invalid Content-Length are rejected with 431 / 400.
        let server = spawn_server("127.0.0.1:0", None).expect("spawn");
        let mut s1 = TcpStream::connect(server.addr).unwrap();
        let huge = format!("GET /api/health HTTP/1.1\r\nX-Pad: {}\r\n\r\n", "a".repeat(MAX_HEADER_BYTES + 256));
        s1.write_all(huge.as_bytes()).unwrap();
        let mut out1 = String::new();
        let _ = s1.read_to_string(&mut out1);
        assert!(out1.starts_with("HTTP/1.1 431 "), "expected 431, got: {out1}");

        let mut s2 = TcpStream::connect(server.addr).unwrap();
        s2.write_all(b"POST /api/new HTTP/1.1\r\nContent-Length: nope\r\n\r\n").unwrap();
        let mut out2 = String::new();
        let _ = s2.read_to_string(&mut out2);
        assert!(out2.starts_with("HTTP/1.1 400 "), "expected 400, got: {out2}");
        assert!(!out2.contains("Access-Control-Allow-Origin: *"));

        server.stop();
    }
}
