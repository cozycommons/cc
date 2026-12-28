//! Round-robin matrix reports and controlled strategy ablations, serialized to JSON.
//!
//! All results are deterministic for a given seed and independent of the thread count.

use crate::bots::{Bot, GenomeBot, StrategyGenome};
use crate::cards::{CardKind, Color, Ruleset, NUM_COLORS};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision};
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_STEPS: u32 = 4000;
const Z95: f64 = 1.959_963_985;
const MIN_TIER_SAMPLES: u32 = 30;

const MATRIX_NOTES: [&str; 4] = [
    "wins_matrix[i][j] counts games won by bot i against bot j; draws are in draws_matrix.",
    "Card and color lifts pool every bot, so they mix card strength with the skill of the bots that use each card.",
    "Wilson intervals treat games as independent although duplicate deals are correlated.",
    "Cards such as House and Hotel need a strong position first, so their lift is partly the effect of already winning.",
];

const ABLATION_NOTES: [&str; 5] = [
    "Each arm plays one variant seat against reference bots on identical deals, rotated through every seat.",
    "delta is the variant's score minus 1/players (draws score 1/players); delta_ci95 is clustered by deal.",
    "Results describe the 1-ply GenomeBot heuristic, not optimal play. Intervals are not corrected for multiple comparisons.",
    "Card and color lifts come from reference-only 2P games and are correlations, not causal effects.",
    "Cards such as House and Hotel need a strong position first, so their lift is partly the effect of already winning.",
];

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

enum Json {
    Bool(bool),
    Int(u64),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(&'static str, Json)>),
    Null,
}

impl Json {
    fn str(s: impl Into<String>) -> Json {
        Json::Str(s.into())
    }

    fn arr<T>(items: impl IntoIterator<Item = T>, f: impl FnMut(T) -> Json) -> Json {
        Json::Arr(items.into_iter().map(f).collect())
    }

    fn interval(ci: (f64, f64)) -> Json {
        Json::Arr(vec![Json::Num(ci.0), Json::Num(ci.1)])
    }

    fn render(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Int(v) => out.push_str(&v.to_string()),
            Json::Num(v) if v.is_finite() => out.push_str(&v.to_string()),
            Json::Num(_) => out.push_str("null"),
            Json::Str(s) => write_json_str(s, out),
            Json::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Json::Obj(fields) => {
                out.push('{');
                for (i, (key, value)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_json_str(key, out);
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

fn write_json_str(s: &str, out: &mut String) {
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
}

// ---------------------------------------------------------------------------
// Statistics & parallelism
// ---------------------------------------------------------------------------

/// Wilson score 95% interval for `successes` out of `n` trials; `(0, 1)` when `n == 0`.
pub fn wilson_ci95(successes: u32, n: u32) -> (f64, f64) {
    if n == 0 {
        return (0.0, 1.0);
    }
    let n = n as f64;
    let p = successes as f64 / n;
    let z2 = Z95 * Z95;
    let denom = 1.0 + z2 / n;
    let center = (p + z2 / (2.0 * n)) / denom;
    let half = Z95 * (p * (1.0 - p) / n + z2 / (4.0 * n * n)).sqrt() / denom;
    ((center - half).max(0.0), (center + half).min(1.0))
}

fn mean_ci95(samples: &[f64]) -> (f64, Option<(f64, f64)>) {
    let n = samples.len() as f64;
    let mean = samples.iter().sum::<f64>() / n.max(1.0);
    if samples.len() < 2 {
        return (mean, None);
    }
    let var = samples.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0);
    let half = Z95 * (var / n).sqrt();
    (mean, Some((mean - half, mean + half)))
}

/// Order-independent Bradley-Terry ratings (draws count half), centered on 1500.
/// One virtual drawn game against an anchor keeps unbeaten or winless bots finite.
fn bradley_terry_elo(wins: &[Vec<u32>], draws: &[Vec<u32>], games: &[Vec<u32>]) -> Vec<f64> {
    let n = wins.len();
    let mut r = vec![1.0f64; n];
    for _ in 0..1000 {
        r = (0..n)
            .map(|i| {
                let mut score = 0.5;
                let mut denom = 1.0 / (r[i] + 1.0);
                for j in 0..n {
                    if i != j {
                        score += wins[i][j] as f64 + 0.5 * draws[i][j] as f64;
                        denom += games[i][j] as f64 / (r[i] + r[j]);
                    }
                }
                score / denom
            })
            .collect();
    }
    let logs: Vec<f64> = r.iter().map(|x| 400.0 * x.log10()).collect();
    let mean = logs.iter().sum::<f64>() / n.max(1) as f64;
    logs.iter().map(|x| 1500.0 + x - mean).collect()
}

fn parallel_map<T: Send>(jobs: usize, num_threads: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let threads = num_threads.clamp(1, jobs.max(1));
    let chunk = jobs.div_ceil(threads);
    let f = &f;
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                s.spawn(move || {
                    (t * chunk..((t + 1) * chunk).min(jobs))
                        .map(f)
                        .collect::<Vec<T>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().expect("analytics worker panicked"))
            .collect()
    })
}

fn deal_seed(base_seed: u64, deal: usize) -> u64 {
    base_seed.wrapping_add((deal as u64).wrapping_mul(104_729))
}

// ---------------------------------------------------------------------------
// Traced game
// ---------------------------------------------------------------------------

#[derive(Default)]
struct SeatTrace {
    used: BTreeMap<&'static str, u32>,
    banked: BTreeMap<&'static str, u32>,
    invested_colors: u16,
    complete_colors: u16,
    final_bank: u32,
}

struct GameTrace {
    winner: Option<usize>,
    turns: u32,
    seats: Vec<SeatTrace>,
    counters: [u32; COUNTERS.len()],
}

const COUNTERS: [&str; 11] = [
    "jsn",
    "debt_chips_given",
    "debt_chips_settled",
    "deal_breakers_landed",
    "super_sly_landed",
    "market_crash_landed",
    "repossession_landed",
    "tough_luck_landed",
    "go_again_played",
    "double_rents_played",
    "deck_reshuffles",
];

/// Same seeding and step cap as `arena::play_game`, but attributes every card to a seat and
/// separates banking an action card from actually using it, which engine telemetry does not.
fn play_traced(ruleset: Ruleset, bots: &[&dyn Bot], seed: u64) -> GameTrace {
    let n = bots.len();
    let mut state = GameState::new(ruleset, n, seed);
    let mut rngs: Vec<Rng> = (0..n)
        .map(|i| Rng::from_seed(seed ^ ((i as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15))))
        .collect();
    let mut seats: Vec<SeatTrace> = (0..n).map(|_| SeatTrace::default()).collect();

    let mut steps = 0u32;
    while !state.is_terminal() && steps < MAX_STEPS {
        steps += 1;
        let p = state.decision_player();
        let legal = state.legal_actions();
        if legal.is_empty() {
            state.is_draw = true;
            break;
        }
        let action = bots[p].choose_action(&state, &legal, &mut rngs[p]);
        record_action(&state, p, action, &mut seats[p]);
        state.step(action);
    }

    for (p, seat) in seats.iter_mut().enumerate() {
        let ps = &state.players[p];
        seat.final_bank = ps.bank_value(&state.catalog);
        for c in Color::ALL {
            if ps.is_complete_set(c, &state.catalog) {
                seat.complete_colors |= 1 << c.idx();
            }
        }
    }

    let t = &state.telemetry;
    GameTrace {
        winner: state.winner,
        turns: state.turn_number,
        seats,
        counters: [
            t.jsn_played,
            t.debt_chips_given,
            t.debt_chips_settled,
            t.deal_breakers_landed,
            t.super_sly_landed,
            t.market_crash_landed,
            t.repossession_landed,
            t.tough_luck_landed,
            t.go_again_played,
            t.double_rents_played,
            t.deck_reshuffles,
        ],
    }
}

fn record_action(state: &GameState, p: usize, action: Action, seat: &mut SeatTrace) {
    let hand_idx = match action {
        Action::BankCard { hand_idx }
        | Action::PlayProperty { hand_idx, .. }
        | Action::PlayPassGo { hand_idx }
        | Action::PlayGoAgain { hand_idx }
        | Action::PlayHouse { hand_idx, .. }
        | Action::PlayHotel { hand_idx, .. }
        | Action::PlayShack { hand_idx, .. }
        | Action::PlayRent { hand_idx, .. }
        | Action::PlayDebtCollector { hand_idx, .. }
        | Action::PlayBirthday { hand_idx }
        | Action::PlaySlyDeal { hand_idx, .. }
        | Action::PlayForcedDeal { hand_idx, .. }
        | Action::PlayDealBreaker { hand_idx, .. }
        | Action::PlayYoink { hand_idx, .. }
        | Action::PlayForcedDebt { hand_idx, .. }
        | Action::PlayHeist { hand_idx }
        | Action::PlayUnfairTrade { hand_idx, .. }
        | Action::PlayTaxCollector { hand_idx, .. }
        | Action::PlayMarketCrash { hand_idx }
        | Action::PlaySuperSlyDeal { hand_idx, .. }
        | Action::PlayRepossession { hand_idx, .. }
        | Action::PlayToughLuck { hand_idx, .. }
        | Action::PlayJsn { hand_idx } => hand_idx,
        _ => return,
    };
    let card_id = match state.decision {
        PendingDecision::DebtCardPlay { card_id, .. } => card_id,
        _ => state.players[p].hand[hand_idx as usize],
    };
    let kind = state.catalog[card_id as usize].kind;

    if matches!(action, Action::BankCard { .. }) && !matches!(kind, CardKind::Money(_)) {
        *seat.banked.entry(kind.short_name()).or_insert(0) += 1;
        return;
    }
    *seat.used.entry(kind.short_name()).or_insert(0) += 1;

    match action {
        Action::PlayProperty { color, .. } => seat.invested_colors |= 1 << color.idx(),
        Action::PlayRent { double_count, .. }
            if double_count > 0 && matches!(kind, CardKind::DualRent(..) | CardKind::WildRent) =>
        {
            *seat
                .used
                .entry(CardKind::DoubleTheRent.short_name())
                .or_insert(0) += double_count as u32;
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Telemetry, card and color aggregation
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct TelemetrySummary {
    pub total_games: u32,
    pub draws: u32,
    pub avg_turns: f64,
    pub seat0_wins: u32,
    pub seat0_win_rate: f64,
    /// `seat0_win_rate - 1 / players`.
    pub seat0_advantage: f64,
    pub seat0_ci95: (f64, f64),
    pub avg_winner_bank: f64,
    pub avg_loser_bank: f64,
    /// Per-game averages of the engine's event counters.
    pub events_per_game: Vec<(&'static str, f64)>,
}

impl TelemetrySummary {
    fn from_traces<'a>(players: usize, traces: impl Iterator<Item = &'a GameTrace>) -> Self {
        let (mut games, mut draws, mut seat0, mut turns) = (0u32, 0u32, 0u32, 0u64);
        let (mut winner_bank, mut loser_bank, mut losers) = (0u64, 0u64, 0u64);
        let mut counters = [0u64; COUNTERS.len()];
        for t in traces {
            games += 1;
            turns += t.turns as u64;
            for (sum, &v) in counters.iter_mut().zip(&t.counters) {
                *sum += v as u64;
            }
            let Some(w) = t.winner else {
                draws += 1;
                continue;
            };
            seat0 += (w == 0) as u32;
            for (p, seat) in t.seats.iter().enumerate() {
                if p == w {
                    winner_bank += seat.final_bank as u64;
                } else {
                    loser_bank += seat.final_bank as u64;
                    losers += 1;
                }
            }
        }
        let n = games.max(1) as f64;
        let seat0_win_rate = seat0 as f64 / n;
        Self {
            total_games: games,
            draws,
            avg_turns: turns as f64 / n,
            seat0_wins: seat0,
            seat0_win_rate,
            seat0_advantage: seat0_win_rate - 1.0 / players as f64,
            seat0_ci95: wilson_ci95(seat0, games),
            avg_winner_bank: winner_bank as f64 / (games - draws).max(1) as f64,
            avg_loser_bank: loser_bank as f64 / losers.max(1) as f64,
            events_per_game: COUNTERS
                .iter()
                .zip(counters)
                .map(|(&name, v)| (name, v as f64 / n))
                .collect(),
        }
    }

    fn to_json(&self) -> Json {
        let mut fields = vec![
            ("total_games", Json::Int(self.total_games as u64)),
            ("draws", Json::Int(self.draws as u64)),
            ("avg_turns", Json::Num(self.avg_turns)),
            ("seat0_wins", Json::Int(self.seat0_wins as u64)),
            ("seat0_win_rate", Json::Num(self.seat0_win_rate)),
            ("seat0_advantage", Json::Num(self.seat0_advantage)),
            ("seat0_ci95", Json::interval(self.seat0_ci95)),
            ("avg_winner_bank", Json::Num(self.avg_winner_bank)),
            ("avg_loser_bank", Json::Num(self.avg_loser_bank)),
        ];
        fields.extend(
            self.events_per_game
                .iter()
                .map(|&(name, v)| (name, Json::Num(v))),
        );
        Json::Obj(fields)
    }
}

/// Win rate of the seats that met a condition, among decided games.
#[derive(Clone, Copy, Debug, Default)]
pub struct ConditionalWinRate {
    pub seat_games: u32,
    pub wins: u32,
    pub win_rate: f64,
    /// `win_rate - 1 / players`; zero when there are no samples.
    pub lift: f64,
    pub ci95: (f64, f64),
}

impl ConditionalWinRate {
    fn new(wins: u32, seat_games: u32, players: usize) -> Self {
        let win_rate = wins as f64 / seat_games.max(1) as f64;
        Self {
            seat_games,
            wins,
            win_rate,
            lift: if seat_games == 0 {
                0.0
            } else {
                win_rate - 1.0 / players as f64
            },
            ci95: wilson_ci95(wins, seat_games),
        }
    }

    fn to_json(self) -> Json {
        Json::Obj(vec![
            ("seat_games", Json::Int(self.seat_games as u64)),
            ("wins", Json::Int(self.wins as u64)),
            ("win_rate", Json::Num(self.win_rate)),
            ("lift", Json::Num(self.lift)),
            ("ci95", Json::interval(self.ci95)),
        ])
    }
}

#[derive(Clone, Debug)]
pub struct CardStat {
    pub card: &'static str,
    /// `S`, `A`, `B`, `C`, `D` by lift, or `?` with too few samples.
    pub tier: &'static str,
    pub when_used: ConditionalWinRate,
    pub times_used: u32,
    /// Times an action or rent card was banked as money instead of used.
    pub times_banked: u32,
}

#[derive(Clone, Debug)]
pub struct ColorStat {
    pub color: Color,
    /// Fraction of decided games whose winner ended with this color complete.
    pub share_of_wins: f64,
    /// Seats that ended the game holding this color complete.
    pub when_completed: ConditionalWinRate,
    /// Seats that played at least one property or wildcard onto this color from hand.
    pub when_invested: ConditionalWinRate,
}

#[derive(Clone, Debug)]
pub struct CardColorReport {
    pub colors: Vec<ColorStat>,
    /// Sorted by tier sample sufficiency, then lift.
    pub cards: Vec<CardStat>,
}

impl CardColorReport {
    fn from_traces<'a>(players: usize, traces: impl Iterator<Item = &'a GameTrace>) -> Self {
        #[derive(Default)]
        struct Card {
            seat_games: u32,
            wins: u32,
            used: u32,
            banked: u32,
        }
        let mut cards: BTreeMap<&'static str, Card> = BTreeMap::new();
        // [completed seats, completed wins, invested seats, invested wins]
        let mut colors = [[0u32; 4]; NUM_COLORS];
        let mut decided = 0u32;

        for t in traces {
            let Some(w) = t.winner else { continue };
            decided += 1;
            for (p, seat) in t.seats.iter().enumerate() {
                let won = (p == w) as u32;
                for (&name, &count) in &seat.used {
                    let card = cards.entry(name).or_default();
                    card.seat_games += 1;
                    card.wins += won;
                    card.used += count;
                }
                for (&name, &count) in &seat.banked {
                    cards.entry(name).or_default().banked += count;
                }
                for (i, tally) in colors.iter_mut().enumerate() {
                    if seat.complete_colors & (1 << i) != 0 {
                        tally[0] += 1;
                        tally[1] += won;
                    }
                    if seat.invested_colors & (1 << i) != 0 {
                        tally[2] += 1;
                        tally[3] += won;
                    }
                }
            }
        }

        let colors = Color::ALL
            .iter()
            .map(|&color| {
                let t = colors[color.idx()];
                ColorStat {
                    color,
                    share_of_wins: t[1] as f64 / decided.max(1) as f64,
                    when_completed: ConditionalWinRate::new(t[1], t[0], players),
                    when_invested: ConditionalWinRate::new(t[3], t[2], players),
                }
            })
            .collect();

        let mut cards: Vec<CardStat> = cards
            .into_iter()
            .map(|(card, c)| {
                let when_used = ConditionalWinRate::new(c.wins, c.seat_games, players);
                CardStat {
                    card,
                    tier: tier(&when_used),
                    when_used,
                    times_used: c.used,
                    times_banked: c.banked,
                }
            })
            .collect();
        cards.sort_by(|a, b| {
            (a.tier == "?")
                .cmp(&(b.tier == "?"))
                .then(b.when_used.lift.total_cmp(&a.when_used.lift))
        });

        Self { colors, cards }
    }

    fn colors_json(&self) -> Json {
        Json::arr(&self.colors, |c| {
            Json::Obj(vec![
                ("color", Json::str(c.color.name())),
                ("set_size", Json::Int(c.color.set_size() as u64)),
                ("share_of_wins", Json::Num(c.share_of_wins)),
                ("when_completed", c.when_completed.to_json()),
                ("when_invested", c.when_invested.to_json()),
            ])
        })
    }

    fn cards_json(&self) -> Json {
        Json::arr(&self.cards, |c| {
            Json::Obj(vec![
                ("card", Json::str(c.card)),
                ("tier", Json::str(c.tier)),
                ("when_used", c.when_used.to_json()),
                ("times_used", Json::Int(c.times_used as u64)),
                ("times_banked", Json::Int(c.times_banked as u64)),
            ])
        })
    }
}

fn tier(rate: &ConditionalWinRate) -> &'static str {
    match rate.lift {
        _ if rate.seat_games < MIN_TIER_SAMPLES => "?",
        l if l >= 0.10 => "S",
        l if l >= 0.04 => "A",
        l if l > -0.04 => "B",
        l if l > -0.10 => "C",
        _ => "D",
    }
}

// ---------------------------------------------------------------------------
// 1. Pairwise matrix report
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub struct MatrixConfig {
    pub ruleset: Ruleset,
    /// 2..=5. Above 2, the two bots of a matchup alternate around the table.
    pub num_players: usize,
    /// Duplicate deals per matchup; each is played twice with the two bots swapped.
    pub pairs: usize,
    pub base_seed: u64,
    pub num_threads: usize,
}

#[derive(Clone, Debug)]
pub struct Matchup {
    pub a: usize,
    pub b: usize,
    pub wins_a: u32,
    pub wins_b: u32,
    pub draws: u32,
    pub seat0_wins: u32,
    /// Bot a's score (draws half) with a 95% interval clustered by deal.
    pub score_a: f64,
    pub score_a_ci95: Option<(f64, f64)>,
}

#[derive(Clone, Debug)]
pub struct RatedStanding {
    pub name: String,
    pub elo: f64,
    pub wins: u32,
    pub games: u32,
    pub win_rate: f64,
    pub ci95: (f64, f64),
}

#[derive(Clone, Debug)]
pub struct PairwiseMatrixReport {
    pub bots: Vec<String>,
    pub config: MatrixConfig,
    pub wins_matrix: Vec<Vec<u32>>,
    pub draws_matrix: Vec<Vec<u32>>,
    pub games_matrix: Vec<Vec<u32>>,
    pub matchups: Vec<Matchup>,
    /// Sorted by Elo, best first.
    pub standings: Vec<RatedStanding>,
    pub telemetry: TelemetrySummary,
    pub card_colors: CardColorReport,
}

/// Plays every pair of `bots` on a shared set of duplicate deals.
/// Panics unless there are at least two bots and `num_players` is 2..=5.
pub fn run_full_matrix_report(bots: &[Arc<dyn Bot>], config: MatrixConfig) -> PairwiseMatrixReport {
    let n = bots.len();
    let players = config.num_players;
    assert!(n >= 2, "a matrix report needs at least two bots");
    let pairs: Vec<(usize, usize)> = (0..n)
        .flat_map(|i| (i + 1..n).map(move |j| (i, j)))
        .collect();

    let games = parallel_map(pairs.len() * config.pairs * 2, config.num_threads, |job| {
        let (matchup, deal, swapped) = (job / (config.pairs * 2), job / 2 % config.pairs, job % 2);
        let (i, j) = pairs[matchup];
        let table: Vec<usize> = (0..players)
            .map(|s| if s % 2 == swapped { i } else { j })
            .collect();
        let refs: Vec<&dyn Bot> = table.iter().map(|&b| bots[b].as_ref()).collect();
        let trace = play_traced(config.ruleset, &refs, deal_seed(config.base_seed, deal));
        (table, trace)
    });

    let mut wins = vec![vec![0u32; n]; n];
    let mut draws = vec![vec![0u32; n]; n];
    let mut played = vec![vec![0u32; n]; n];
    let mut matchups = Vec::with_capacity(pairs.len());
    for (m, &(a, b)) in pairs.iter().enumerate() {
        let block = &games[m * config.pairs * 2..(m + 1) * config.pairs * 2];
        let mut seat0_wins = 0;
        let mut deal_scores = Vec::with_capacity(config.pairs);
        for deal in block.chunks(2) {
            let mut score_a = 0.0;
            for (table, trace) in deal {
                played[a][b] += 1;
                played[b][a] += 1;
                match trace.winner {
                    Some(seat) => {
                        seat0_wins += (seat == 0) as u32;
                        let (w, l) = if table[seat] == a { (a, b) } else { (b, a) };
                        wins[w][l] += 1;
                        score_a += (w == a) as u32 as f64;
                    }
                    None => {
                        draws[a][b] += 1;
                        draws[b][a] += 1;
                        score_a += 0.5;
                    }
                }
            }
            deal_scores.push(score_a / deal.len() as f64);
        }
        let (score_a, score_a_ci95) = mean_ci95(&deal_scores);
        matchups.push(Matchup {
            a,
            b,
            wins_a: wins[a][b],
            wins_b: wins[b][a],
            draws: draws[a][b],
            seat0_wins,
            score_a,
            score_a_ci95,
        });
    }

    let elo = bradley_terry_elo(&wins, &draws, &played);
    let mut standings: Vec<RatedStanding> = (0..n)
        .map(|i| {
            let w: u32 = wins[i].iter().sum();
            let g: u32 = played[i].iter().sum();
            RatedStanding {
                name: bots[i].name().to_string(),
                elo: elo[i],
                wins: w,
                games: g,
                win_rate: w as f64 / g.max(1) as f64,
                ci95: wilson_ci95(w, g),
            }
        })
        .collect();
    standings.sort_by(|a, b| b.elo.total_cmp(&a.elo));

    PairwiseMatrixReport {
        bots: bots.iter().map(|b| b.name().to_string()).collect(),
        config,
        wins_matrix: wins,
        draws_matrix: draws,
        games_matrix: played,
        matchups,
        standings,
        telemetry: TelemetrySummary::from_traces(players, games.iter().map(|g| &g.1)),
        card_colors: CardColorReport::from_traces(players, games.iter().map(|g| &g.1)),
    }
}

impl PairwiseMatrixReport {
    /// JSON accepted by `python/nash_meta.py`.
    pub fn to_json(&self) -> String {
        let matrix = |m: &[Vec<u32>]| Json::arr(m, |row| Json::arr(row, |&v| Json::Int(v as u64)));
        Json::Obj(vec![
            ("bots", Json::arr(&self.bots, Json::str)),
            ("ruleset", Json::str(self.config.ruleset.name())),
            ("players", Json::Int(self.config.num_players as u64)),
            ("pairs_per_matchup", Json::Int(self.config.pairs as u64)),
            ("base_seed", Json::Int(self.config.base_seed)),
            ("wins_matrix", matrix(&self.wins_matrix)),
            ("draws_matrix", matrix(&self.draws_matrix)),
            ("games_matrix", matrix(&self.games_matrix)),
            (
                "pairwise",
                Json::arr(&self.matchups, |m| {
                    Json::Obj(vec![
                        ("bot_a", Json::str(self.bots[m.a].as_str())),
                        ("bot_b", Json::str(self.bots[m.b].as_str())),
                        ("wins_a", Json::Int(m.wins_a as u64)),
                        ("wins_b", Json::Int(m.wins_b as u64)),
                        ("draws", Json::Int(m.draws as u64)),
                        ("seat0_wins", Json::Int(m.seat0_wins as u64)),
                        ("score_a", Json::Num(m.score_a)),
                        (
                            "score_a_ci95",
                            m.score_a_ci95.map_or(Json::Null, Json::interval),
                        ),
                    ])
                }),
            ),
            (
                "standings",
                Json::arr(&self.standings, |s| {
                    Json::Obj(vec![
                        ("name", Json::str(s.name.as_str())),
                        ("elo", Json::Num(s.elo)),
                        ("wins", Json::Int(s.wins as u64)),
                        ("games", Json::Int(s.games as u64)),
                        ("win_rate", Json::Num(s.win_rate)),
                        ("ci95", Json::interval(s.ci95)),
                    ])
                }),
            ),
            ("telemetry", self.telemetry.to_json()),
            ("color_win_rates", self.card_colors.colors_json()),
            ("card_tier_list", self.card_colors.cards_json()),
            ("notes", Json::arr(MATRIX_NOTES, Json::str)),
        ])
        .render()
    }
}

// ---------------------------------------------------------------------------
// 2. Strategy ablations
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct AblationConfig {
    /// Table size for the parameter curves; seat-order runs always cover 2..=5.
    pub num_players: usize,
    /// Deals per arm; each arm plays `pairs * num_players` games.
    pub pairs: usize,
    pub base_seed: u64,
    pub num_threads: usize,
    /// Opponent genome, and the baseline each variant is derived from, in both rulesets.
    pub reference: StrategyGenome,
}

impl AblationConfig {
    pub fn new(pairs: usize, num_threads: usize) -> Self {
        Self {
            num_players: 2,
            pairs,
            base_seed: 20_261_225,
            num_threads,
            reference: StrategyGenome::balanced(),
        }
    }
}

#[derive(Clone, Copy)]
pub struct Sweep {
    pub id: &'static str,
    pub parameter: &'static str,
    pub values: &'static [f64],
    pub read: fn(&StrategyGenome) -> f64,
    pub apply: fn(&mut StrategyGenome, f64),
    pub no_mercy_only: bool,
}

pub const SWEEPS: [Sweep; 6] = [
    Sweep {
        id: "bank_cap",
        parameter: "w_bank_cap",
        values: &[4.0, 8.0, 12.0, 18.0, 26.0],
        read: |g| g.w_bank_cap,
        apply: |g, v| g.w_bank_cap = v,
        no_mercy_only: false,
    },
    Sweep {
        id: "stealth_ambush",
        parameter: "w_stealth_hold_set",
        values: &[0.0, 5.0, 12.0, 22.0],
        read: |g| g.w_stealth_hold_set,
        apply: |g, v| g.w_stealth_hold_set = v,
        no_mercy_only: false,
    },
    Sweep {
        id: "jsn_conservation",
        parameter: "jsn_defense_threshold",
        values: &[0.35, 0.50, 0.65, 0.80],
        read: |g| g.jsn_defense_threshold,
        apply: |g, v| g.jsn_defense_threshold = v,
        no_mercy_only: false,
    },
    Sweep {
        id: "debt_chip_aggression",
        parameter: "w_debt_held_bonus",
        values: &[0.0, 5.0, 10.0, 18.0, 30.0],
        read: |g| g.w_debt_held_bonus,
        apply: |g, v| g.w_debt_held_bonus = v,
        no_mercy_only: true,
    },
    Sweep {
        id: "debt_avoidance",
        parameter: "w_debt_owed_penalty",
        values: &[0.0, 6.0, 12.0, 22.0, 36.0],
        read: |g| g.w_debt_owed_penalty,
        apply: |g, v| g.w_debt_owed_penalty = v,
        no_mercy_only: true,
    },
    Sweep {
        id: "two_card_set_priority",
        parameter: "w_two_card_color_bonus",
        values: &[0.0, 4.0, 10.0, 18.0],
        read: |g| g.w_two_card_color_bonus,
        apply: |g, v| g.w_two_card_color_bonus = v,
        no_mercy_only: false,
    },
];

#[derive(Clone, Debug)]
pub struct AblationArm {
    pub value: f64,
    pub games: u32,
    pub wins: u32,
    pub draws: u32,
    pub win_rate: f64,
    pub ci95: (f64, f64),
    pub delta: f64,
    pub delta_ci95: Option<(f64, f64)>,
    /// `delta_ci95` excludes zero.
    pub significant: bool,
    pub avg_turns: f64,
    pub avg_final_bank: f64,
}

#[derive(Clone, Debug)]
pub struct AblationCurve {
    pub id: &'static str,
    pub parameter: &'static str,
    pub ruleset: Ruleset,
    pub reference_value: f64,
    pub arms: Vec<AblationArm>,
}

impl AblationCurve {
    /// Arm with the highest delta. Check `significant` before reading it as a real optimum.
    pub fn best(&self) -> Option<&AblationArm> {
        self.arms.iter().max_by(|a, b| a.delta.total_cmp(&b.delta))
    }
}

pub fn run_ablation_curve(
    ruleset: Ruleset,
    sweep: Sweep,
    config: &AblationConfig,
) -> AblationCurve {
    let players = config.num_players;
    let fair = 1.0 / players as f64;
    let reference = GenomeBot::new("reference", config.reference.clone());

    let arms = sweep
        .values
        .iter()
        .map(|&value| {
            let mut genome = config.reference.clone();
            (sweep.apply)(&mut genome, value);
            let variant = GenomeBot::new("variant", genome);
            let traces = parallel_map(config.pairs * players, config.num_threads, |job| {
                let (deal, seat) = (job / players, job % players);
                let mut table: Vec<&dyn Bot> = vec![&reference; players];
                table[seat] = &variant;
                play_traced(ruleset, &table, deal_seed(config.base_seed, deal))
            });

            let (mut wins, mut draws, mut turns, mut bank) = (0u32, 0u32, 0u64, 0u64);
            let deal_deltas: Vec<f64> = traces
                .chunks(players)
                .map(|deal| {
                    let mut score = 0.0;
                    for (seat, t) in deal.iter().enumerate() {
                        turns += t.turns as u64;
                        bank += t.seats[seat].final_bank as u64;
                        match t.winner {
                            Some(w) if w == seat => {
                                wins += 1;
                                score += 1.0;
                            }
                            Some(_) => {}
                            None => {
                                draws += 1;
                                score += fair;
                            }
                        }
                    }
                    score / players as f64 - fair
                })
                .collect();
            let (delta, delta_ci95) = mean_ci95(&deal_deltas);
            let games = traces.len() as u32;
            let n = games.max(1) as f64;
            AblationArm {
                value,
                games,
                wins,
                draws,
                win_rate: wins as f64 / n,
                ci95: wilson_ci95(wins, games),
                delta,
                delta_ci95,
                significant: delta_ci95.is_some_and(|(lo, hi)| lo > 1e-12 || hi < -1e-12),
                avg_turns: turns as f64 / n,
                avg_final_bank: bank as f64 / n,
            }
        })
        .collect();

    AblationCurve {
        id: sweep.id,
        parameter: sweep.parameter,
        ruleset,
        reference_value: (sweep.read)(&config.reference),
        arms,
    }
}

#[derive(Clone, Debug)]
pub struct SeatOrderResult {
    pub ruleset: Ruleset,
    pub players: usize,
    pub games: u32,
    pub draws: u32,
    pub avg_turns: f64,
    /// Win rate per seat over all games, with a Wilson 95% interval.
    pub seats: Vec<(f64, (f64, f64))>,
}

#[derive(Clone, Debug)]
pub struct StrategyAblationReport {
    pub config: AblationConfig,
    pub curves: Vec<AblationCurve>,
    pub seat_order: Vec<SeatOrderResult>,
    pub card_colors: Vec<(Ruleset, CardColorReport)>,
}

/// Runs every sweep in `SWEEPS` for both rulesets, then reference-only seat-order games.
pub fn run_strategy_ablations(config: &AblationConfig) -> StrategyAblationReport {
    let mut curves = Vec::new();
    let mut seat_order = Vec::new();
    let mut card_colors = Vec::new();
    let reference = GenomeBot::new("reference", config.reference.clone());

    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        for sweep in SWEEPS {
            if !sweep.no_mercy_only || ruleset == Ruleset::NoMercy {
                curves.push(run_ablation_curve(ruleset, sweep, config));
            }
        }
        for players in 2..=5 {
            let traces = parallel_map(config.pairs * 2, config.num_threads, |deal| {
                let table: Vec<&dyn Bot> = vec![&reference; players];
                play_traced(ruleset, &table, deal_seed(config.base_seed, deal))
            });
            let games = traces.len() as u32;
            let seats = (0..players)
                .map(|seat| {
                    let w = traces.iter().filter(|t| t.winner == Some(seat)).count() as u32;
                    (w as f64 / games.max(1) as f64, wilson_ci95(w, games))
                })
                .collect();
            seat_order.push(SeatOrderResult {
                ruleset,
                players,
                games,
                draws: traces.iter().filter(|t| t.winner.is_none()).count() as u32,
                avg_turns: traces.iter().map(|t| t.turns as f64).sum::<f64>() / games.max(1) as f64,
                seats,
            });
            if players == 2 {
                card_colors.push((ruleset, CardColorReport::from_traces(2, traces.iter())));
            }
        }
    }

    StrategyAblationReport {
        config: config.clone(),
        curves,
        seat_order,
        card_colors,
    }
}

impl StrategyAblationReport {
    pub fn to_json(&self) -> String {
        let curves = Json::arr(&self.curves, |c| {
            Json::Obj(vec![
                ("id", Json::str(c.id)),
                ("parameter", Json::str(c.parameter)),
                ("ruleset", Json::str(c.ruleset.name())),
                ("reference_value", Json::Num(c.reference_value)),
                (
                    "best_value",
                    c.best().map_or(Json::Null, |a| Json::Num(a.value)),
                ),
                (
                    "best_is_significant",
                    Json::Bool(c.best().is_some_and(|a| a.significant && a.delta > 0.0)),
                ),
                (
                    "arms",
                    Json::arr(&c.arms, |a| {
                        Json::Obj(vec![
                            ("value", Json::Num(a.value)),
                            ("games", Json::Int(a.games as u64)),
                            ("wins", Json::Int(a.wins as u64)),
                            ("draws", Json::Int(a.draws as u64)),
                            ("win_rate", Json::Num(a.win_rate)),
                            ("ci95", Json::interval(a.ci95)),
                            ("delta", Json::Num(a.delta)),
                            (
                                "delta_ci95",
                                a.delta_ci95.map_or(Json::Null, Json::interval),
                            ),
                            ("significant", Json::Bool(a.significant)),
                            ("avg_turns", Json::Num(a.avg_turns)),
                            ("avg_final_bank", Json::Num(a.avg_final_bank)),
                        ])
                    }),
                ),
            ])
        });
        let seat_order = Json::arr(&self.seat_order, |s| {
            Json::Obj(vec![
                ("ruleset", Json::str(s.ruleset.name())),
                ("players", Json::Int(s.players as u64)),
                ("games", Json::Int(s.games as u64)),
                ("draws", Json::Int(s.draws as u64)),
                ("avg_turns", Json::Num(s.avg_turns)),
                (
                    "seats",
                    Json::arr(s.seats.iter().enumerate(), |(seat, &(rate, ci))| {
                        Json::Obj(vec![
                            ("seat", Json::Int(seat as u64)),
                            ("win_rate", Json::Num(rate)),
                            ("ci95", Json::interval(ci)),
                            ("advantage", Json::Num(rate - 1.0 / s.players as f64)),
                        ])
                    }),
                ),
            ])
        });
        let card_colors = Json::arr(&self.card_colors, |(ruleset, report)| {
            Json::Obj(vec![
                ("ruleset", Json::str(ruleset.name())),
                ("color_win_rates", report.colors_json()),
                ("card_tier_list", report.cards_json()),
            ])
        });
        Json::Obj(vec![
            ("players", Json::Int(self.config.num_players as u64)),
            ("pairs_per_arm", Json::Int(self.config.pairs as u64)),
            ("base_seed", Json::Int(self.config.base_seed)),
            (
                "reference_genome",
                Json::arr(self.config.reference.to_vec(), Json::Num),
            ),
            ("ablations", curves),
            ("seat_order", seat_order),
            ("cards_and_colors", card_colors),
            ("notes", Json::arr(ABLATION_NOTES, Json::str)),
        ])
        .render()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arena::play_game;
    use crate::bots::{GreedyBot, RandomBot};

    /// Minimal strict JSON recognizer; returns the rest of the input after one value.
    fn skip_value(s: &[u8]) -> Option<&[u8]> {
        match *s.first()? {
            open @ (b'{' | b'[') => {
                let close = if open == b'{' { b'}' } else { b']' };
                let mut s = &s[1..];
                if s.first() == Some(&close) {
                    return Some(&s[1..]);
                }
                loop {
                    if open == b'{' {
                        if s.first() != Some(&b'"') {
                            return None;
                        }
                        s = skip_value(s)?.strip_prefix(b":")?;
                    }
                    s = skip_value(s)?;
                    match *s.first()? {
                        b',' => s = &s[1..],
                        c if c == close => return Some(&s[1..]),
                        _ => return None,
                    }
                }
            }
            b'"' => {
                let mut i = 1;
                loop {
                    match *s.get(i)? {
                        b'"' => return Some(&s[i + 1..]),
                        b'\\' => i += 2,
                        c if c < 0x20 => return None,
                        _ => i += 1,
                    }
                }
            }
            _ => {
                for lit in ["true", "false", "null"] {
                    if let Some(rest) = s.strip_prefix(lit.as_bytes()) {
                        return Some(rest);
                    }
                }
                let end = s
                    .iter()
                    .position(|c| !b"0123456789+-.eE".contains(c))
                    .unwrap_or(s.len());
                std::str::from_utf8(&s[..end]).ok()?.parse::<f64>().ok()?;
                Some(&s[end..])
            }
        }
    }

    fn assert_valid_json(json: &str) {
        assert_eq!(skip_value(json.as_bytes()), Some(&b""[..]), "{json}");
    }

    #[test]
    fn json_escapes_strings_and_nulls_non_finite_numbers() {
        let json = Json::Obj(vec![
            ("s", Json::str("a\"b\\c\n\u{1}")),
            ("n", Json::Num(f64::NAN)),
        ])
        .render();
        assert_eq!(json, r#"{"s":"a\"b\\c\n\u0001","n":null}"#);
        assert_valid_json(&json);
    }

    #[test]
    fn traced_game_matches_arena() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            for seed in 0..3 {
                let a = play_game(ruleset, &[&GreedyBot, &RandomBot], seed);
                let b = play_traced(ruleset, &[&GreedyBot, &RandomBot], seed);
                assert_eq!((a.winner, a.turns), (b.winner, b.turns));
                assert_eq!(a.jsn_played, b.counters[0]);
            }
        }
    }

    #[test]
    fn matrix_report_is_consistent_and_thread_independent() {
        let bots: Vec<Arc<dyn Bot>> = vec![Arc::new(RandomBot), Arc::new(GreedyBot)];
        let mut config = MatrixConfig {
            ruleset: Ruleset::NoMercy,
            num_players: 3,
            pairs: 3,
            base_seed: 7,
            num_threads: 1,
        };
        let report = run_full_matrix_report(&bots, config);
        assert_eq!(report.games_matrix[0][1], 6);
        assert_eq!(
            report.wins_matrix[0][1] + report.wins_matrix[1][0] + report.draws_matrix[0][1],
            6
        );
        let json = report.to_json();
        assert_valid_json(&json);

        config.num_threads = 4;
        assert_eq!(run_full_matrix_report(&bots, config).to_json(), json);
    }

    #[test]
    fn ablation_report_serializes_and_reference_arm_is_neutral() {
        let report = run_strategy_ablations(&AblationConfig::new(1, 4));
        assert_eq!(report.curves.len(), 10);
        assert_eq!(report.seat_order.len(), 8);
        for curve in &report.curves {
            for arm in curve
                .arms
                .iter()
                .filter(|a| a.value == curve.reference_value)
            {
                assert_eq!(arm.delta, 0.0, "{}", curve.id);
            }
        }
        assert!(report
            .curves
            .iter()
            .any(|c| c.arms.iter().any(|a| a.value == c.reference_value)));
        assert_valid_json(&report.to_json());
    }
}
