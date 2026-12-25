//! Pure-stdlib HTTP web server & interactive Monopoly Deal + Grandmaster Coach API (`md-arena serve`).
//!
//! Serves a single-file Cozy Wabi HTML/CSS/JS table (`web/index.html`) and JSON routes:
//! - `GET  /`            — Interactive playable Classic + No Mercy UI
//! - `GET  /api/health`  — Server health and loaded RL checkpoint inventory
//! - `POST /api/new`     — Start a new 2P-4P Classic or No Mercy game (Human Seat 0 vs selected AI)
//! - `POST /api/step`    — Apply human move at `action_idx` and auto-advance AI seats
//! - `POST /api/advise`  — Ask Apex Grandmaster Coach (PPO+Linear RL + IS-MCTS + Bayesian Belief)

use crate::apex::{ApexAdvice, ApexBot};
use crate::bots::{Bot, GenomeBot, GreedyBot, MlpPolicyBot, StrategyGenome};
use crate::cards::{CardCategory, CardDef, CardKind, Color, Ruleset};
use crate::rl_trainer::LinearPolicyBot;
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use crate::state::{Action, GameState, PendingDecision, PendingEffect};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const INDEX_HTML: &str = include_str!("../web/index.html");
const MAX_BODY_BYTES: usize = 512 * 1024;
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
    pub ppo_classic_2p: Option<MlpPolicyBot>,
    pub ppo_classic_4p: Option<MlpPolicyBot>,
    pub ppo_no_mercy_2p: Option<MlpPolicyBot>,
    pub ppo_no_mercy_4p: Option<MlpPolicyBot>,
    pub linear_classic_2p: Option<LinearPolicyBot>,
    pub linear_no_mercy_2p: Option<LinearPolicyBot>,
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

        let mut loaded = Vec::new();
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
        bank.loaded_files = loaded;
        bank
    }

    fn mlp_for(&self, ruleset: Ruleset, num_players: usize) -> Option<(MlpPolicyBot, &'static str)> {
        match (ruleset, num_players <= 2) {
            (Ruleset::Classic, true) => self
                .ppo_classic_2p
                .clone()
                .map(|m| (m, "ppo_classic_2p_best.mdn1"))
                .or_else(|| {
                    self.ppo_classic_4p
                        .clone()
                        .map(|m| (m, "ppo_classic_4p_best.mdn1"))
                }),
            (Ruleset::Classic, false) => self
                .ppo_classic_4p
                .clone()
                .map(|m| (m, "ppo_classic_4p_best.mdn1"))
                .or_else(|| {
                    self.ppo_classic_2p
                        .clone()
                        .map(|m| (m, "ppo_classic_2p_best.mdn1"))
                }),
            (Ruleset::NoMercy, true) => self
                .ppo_no_mercy_2p
                .clone()
                .map(|m| (m, "ppo_no_mercy_2p_best.mdn1"))
                .or_else(|| {
                    self.ppo_no_mercy_4p
                        .clone()
                        .map(|m| (m, "ppo_no_mercy_4p_best.mdn1"))
                }),
            (Ruleset::NoMercy, false) => self
                .ppo_no_mercy_4p
                .clone()
                .map(|m| (m, "ppo_no_mercy_4p_best.mdn1"))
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

pub struct ServerState {
    pub checkpoints: CheckpointBank,
    sessions: Mutex<HashMap<String, Arc<Mutex<GameSession>>>>,
    session_order: Mutex<Vec<String>>,
    next_id: AtomicU64,
}

impl ServerState {
    pub fn new(checkpoints_dir: Option<PathBuf>) -> Self {
        Self {
            checkpoints: CheckpointBank::discover(checkpoints_dir),
            sessions: Mutex::new(HashMap::new()),
            session_order: Mutex::new(Vec::new()),
            next_id: AtomicU64::new(1),
        }
    }

    fn create_session(
        &self,
        ruleset: Ruleset,
        num_players: usize,
        opponents: &[String],
        seed: u64,
    ) -> Arc<Mutex<GameSession>> {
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
            let mut map = self.sessions.lock().unwrap();
            let mut order = self.session_order.lock().unwrap();
            map.insert(game_id.clone(), Arc::clone(&arc));
            order.push(game_id);
            while order.len() > MAX_SESSIONS {
                let oldest = order.remove(0);
                map.remove(&oldest);
            }
        }
        arc
    }

    fn get_session(&self, game_id: &str) -> Option<Arc<Mutex<GameSession>>> {
        self.sessions.lock().unwrap().get(game_id).cloned()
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
                    let st = Arc::clone(&state);
                    thread::spawn(move || {
                        let _ = handle_connection(stream, &st);
                    });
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
    println!("Routes: GET / | GET /api/health | POST /api/new | POST /api/step | POST /api/advise");

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let st = Arc::clone(&state);
                thread::spawn(move || {
                    let _ = handle_connection(stream, &st);
                });
            }
            Err(e) => eprintln!("Accept error: {e}"),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// HTTP Parsing & Routing
// ---------------------------------------------------------------------------

fn handle_connection(mut stream: TcpStream, state: &Arc<ServerState>) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(stream.try_clone()?);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line)? == 0 {
        return Ok(());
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

    let mut content_len: usize = 0;
    let mut header_line = String::new();
    for _ in 0..64 {
        header_line.clear();
        let n = reader.read_line(&mut header_line)?;
        if n == 0 || header_line == "\r\n" || header_line == "\n" {
            break;
        }
        if let Some((k, v)) = header_line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse().unwrap_or(0);
            }
        }
    }

    if content_len > MAX_BODY_BYTES {
        return write_http(
            &mut stream,
            413,
            "application/json; charset=utf-8",
            r#"{"error":"request body too large"}"#,
        );
    }

    let mut body_bytes = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body_bytes)?;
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
        _ => "Internal Server Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n",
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
            let Some(sess) = state.get_session(game_id) else {
                return err_json(404, "unknown game_id");
            };
            let guard = sess.lock().unwrap();
            (200, "application/json; charset=utf-8", serialize_session(&guard))
        }
        ("POST", "/api/new") => handle_new(state, body),
        ("POST", "/api/step") => handle_step(state, body),
        ("POST", "/api/advise") => handle_advise(state, body),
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
    let sess = state.create_session(ruleset, num_players, &opponents, seed);
    let guard = sess.lock().unwrap();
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
    let Some(sess) = state.get_session(game_id) else {
        return err_json(404, "unknown game_id");
    };

    let mut guard = sess.lock().unwrap();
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
    let Some(sess) = state.get_session(game_id) else {
        return err_json(404, "unknown game_id");
    };

    // Clone the current GameState quickly so we don't hold the session lock during search.
    let (snapshot, seed) = {
        let guard = sess.lock().unwrap();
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
        CardKind::WildRent => "Charge 1 opponent rent on any color",
        CardKind::DualDoubleRent(_, _) => "Charge all opponents 2x rent",
        CardKind::WildDoubleRent => "Charge 1 opponent 2x rent",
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
        CardKind::PassGoGoGo => "Draw 3 cards",
        CardKind::GoAgain => "End turn and take another turn",
        CardKind::Shack => "+$5M rent on any property set",
        CardKind::Yoink => "Charge 1 opponent $10M",
        CardKind::ForcedDebt => "Force 1 opponent to take a debt chip",
        CardKind::Heist => "Steal $2M from every opponent's bank",
        CardKind::UnfairTrade => "Swap banks with 1 opponent",
        CardKind::TaxCollector => "Opponent keeps 1 bank card, gives rest",
        CardKind::MarketCrash => "Take 1 property from every opponent",
        CardKind::SuperSlyDeal => "Sweep all matching-color props on table",
        CardKind::Repossession => "Opponent keeps 1 property, gives rest",
        CardKind::ToughLuck => "Force opponent to discard 1 card type",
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
                "Draw 3 cards".into()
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
            meta.label = "Heist (steal $2M bank vs All)".into();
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
            meta.detail = format!("Discard all {cat_name} cards from hand");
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
        PendingEffect::Heist => "Heist ($2M bank raid)".into(),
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

    pub fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Object(m) => m.get(key),
            _ => None,
        }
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
}
