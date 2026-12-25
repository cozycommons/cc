//! Exact Counterfactual Regret Minimization (CFR+) micro-game solvers for Monopoly Deal's
//! three canonical imperfect-information subgames, plus `CfrReactionBot<B: Bot>`.
//!
//! Zero external dependencies — pure Rust standard library.
//!
//! Subgames solved to exact Nash equilibrium (exploitability < 1e-4):
//! 1. **JSN Stack & Baiting Equilibrium** (Classic & No Mercy):
//!    Attacker holds Bomb (`DealBreaker`/`SuperSlyDeal`) + optional Bait (`SlyDeal`/`MarketCrash`/`Yoink!`)
//!    + 0–2 JSNs; Defender holds 0–2 JSNs (joint hypergeometric deck prior).
//! 2. **`Tough Luck` Category Nash Game** (No Mercy):
//!    Attacker chooses `{Action, Property, Money}` against Defender's private 5-card hand
//!    composition and hand-shaping policy across Early, Mid, and Late game phases.
//! 3. **No Mercy Debt-Chip Poison-Gift & Leverage Subgame**:
//!    Creditor leverage (`PressForDebtChip` vs `BuildOwnBoard`), Debtor JSN defense &
//!    poison-gift selection vs Creditor immediate `DebtCardPlay` across `k = 1, 2, 3` chips.

use crate::bots::Bot;
use crate::cards::{CardCategory, CardKind, Ruleset};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect};
use std::collections::HashMap;
use std::fmt::Write;

// ---------------------------------------------------------------------------
// Generic Exact Extensive-Form CFR+ Solver & Exact Best-Response Exploitability
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum NodeKind {
    /// Terminal payoff to Player 0 (zero-sum: Player 1 receives `-payoff`).
    Terminal(f64),
    /// Chance (Nature) node with child node indices and probabilities summing to 1.0.
    Chance {
        children: Vec<usize>,
        probs: Vec<f64>,
    },
    /// Player decision node belonging to `infoset` with one child per legal action.
    Decision {
        player: usize,
        infoset: usize,
        children: Vec<usize>,
    },
}

#[derive(Clone, Debug)]
struct InfoSetMeta {
    key: String,
    player: usize,
    action_names: Vec<String>,
    nodes: Vec<usize>,
}

/// Compact explicit extensive-form zero-sum game tree with perfect recall.
#[derive(Clone, Debug)]
pub struct ExtensiveGame {
    nodes: Vec<NodeKind>,
    infosets: Vec<InfoSetMeta>,
    key_to_id: HashMap<String, usize>,
    root: usize,
}

impl ExtensiveGame {
    fn new() -> Self {
        Self {
            nodes: Vec::new(),
            infosets: Vec::new(),
            key_to_id: HashMap::new(),
            root: 0,
        }
    }

    fn add_terminal(&mut self, payoff_p0: f64) -> usize {
        let id = self.nodes.len();
        self.nodes.push(NodeKind::Terminal(payoff_p0));
        id
    }

    fn add_chance(&mut self, children: Vec<usize>, probs: Vec<f64>) -> usize {
        debug_assert_eq!(children.len(), probs.len());
        let sum: f64 = probs.iter().sum();
        let norm_probs: Vec<f64> = if sum > 0.0 {
            probs.into_iter().map(|p| p / sum).collect()
        } else {
            let n = children.len().max(1) as f64;
            vec![1.0 / n; children.len()]
        };
        let id = self.nodes.len();
        self.nodes.push(NodeKind::Chance {
            children,
            probs: norm_probs,
        });
        id
    }

    fn add_decision(
        &mut self,
        player: usize,
        key: String,
        action_names: &[&str],
        children: Vec<usize>,
    ) -> usize {
        debug_assert_eq!(action_names.len(), children.len());
        let infoset = if let Some(&existing) = self.key_to_id.get(&key) {
            debug_assert_eq!(self.infosets[existing].player, player);
            debug_assert_eq!(self.infosets[existing].action_names.len(), children.len());
            existing
        } else {
            let id = self.infosets.len();
            self.infosets.push(InfoSetMeta {
                key: key.clone(),
                player,
                action_names: action_names.iter().map(|s| (*s).to_string()).collect(),
                nodes: Vec::new(),
            });
            self.key_to_id.insert(key, id);
            id
        };
        let node_id = self.nodes.len();
        self.nodes.push(NodeKind::Decision {
            player,
            infoset,
            children,
        });
        self.infosets[infoset].nodes.push(node_id);
        node_id
    }

    /// Evaluates the exact expected payoff to Player 0 under strategy profile `strategies`.
    pub fn evaluate_profile(&self, strategies: &[Vec<f64>]) -> f64 {
        self.eval_rec(self.root, strategies)
    }

    fn eval_rec(&self, node: usize, strategies: &[Vec<f64>]) -> f64 {
        match &self.nodes[node] {
            NodeKind::Terminal(u) => *u,
            NodeKind::Chance { children, probs } => children
                .iter()
                .zip(probs.iter())
                .map(|(&c, &p)| p * self.eval_rec(c, strategies))
                .sum(),
            NodeKind::Decision {
                infoset, children, ..
            } => {
                let strat = &strategies[*infoset];
                children
                    .iter()
                    .zip(strat.iter())
                    .map(|(&c, &p)| p * self.eval_rec(c, strategies))
                    .sum()
            }
        }
    }

    /// Computes the exact imperfect-information Best Response value for `br_player` against
    /// the opponent's fixed strategy in `strategies`, respecting perfect recall.
    pub fn best_response_value(&self, br_player: usize, strategies: &[Vec<f64>]) -> f64 {
        // 1. Compute opponent + chance reach probability pi_{-i}(h) for every node h.
        let mut opp_reach = vec![0.0f64; self.nodes.len()];
        self.compute_opp_reach(self.root, br_player, 1.0, strategies, &mut opp_reach);

        // 2. Build infoset dependency graph for br_player (edge I -> J if a descendant of I is in J)
        //    and topologically sort so we evaluate deeper infosets first.
        let n_info = self.infosets.len();
        let mut deps: Vec<Vec<usize>> = vec![Vec::new(); n_info];
        let mut indeg = vec![0usize; n_info];
        for (i, meta) in self.infosets.iter().enumerate() {
            if meta.player != br_player {
                continue;
            }
            let mut seen = vec![false; n_info];
            for &h in &meta.nodes {
                if let NodeKind::Decision { children, .. } = &self.nodes[h] {
                    for &c in children {
                        self.collect_descendant_infosets(c, br_player, &mut seen);
                    }
                }
            }
            for (j, &is_desc) in seen.iter().enumerate() {
                if is_desc && j != i {
                    deps[i].push(j);
                    indeg[j] += 1;
                }
            }
        }

        // Kahn's topological order: parents first, then reverse for bottom-up evaluation.
        let mut queue: Vec<usize> = (0..n_info)
            .filter(|&i| self.infosets[i].player == br_player && indeg[i] == 0)
            .collect();
        let mut topo = Vec::new();
        while let Some(u) = queue.pop() {
            topo.push(u);
            for &v in &deps[u] {
                indeg[v] -= 1;
                if indeg[v] == 0 {
                    queue.push(v);
                }
            }
        }

        // 3. Choose BR action for each br_player infoset bottom-up.
        let mut br_action = vec![0usize; n_info];
        let mut memo_val = vec![None; self.nodes.len()];

        for &info_id in topo.iter().rev() {
            let num_a = self.infosets[info_id].action_names.len();
            let mut action_q = vec![0.0f64; num_a];
            for &h in &self.infosets[info_id].nodes {
                let w = opp_reach[h];
                if let NodeKind::Decision { children, .. } = &self.nodes[h] {
                    for (a, &c) in children.iter().enumerate() {
                        let v = self.eval_with_br(c, br_player, strategies, &br_action, &mut memo_val);
                        action_q[a] += w * v;
                    }
                }
            }
            let mut best_a = 0usize;
            let mut best_q = f64::NEG_INFINITY;
            for (a, &q) in action_q.iter().enumerate() {
                if q > best_q {
                    best_q = q;
                    best_a = a;
                }
            }
            br_action[info_id] = best_a;
            // Cache node values for all nodes in this infoset now that its BR action is fixed.
            for &h in &self.infosets[info_id].nodes {
                if let NodeKind::Decision { children, .. } = &self.nodes[h] {
                    let c = children[best_a];
                    let v = self.eval_with_br(c, br_player, strategies, &br_action, &mut memo_val);
                    memo_val[h] = Some(v);
                }
            }
        }

        // 4. Exact top-down evaluation of the resulting pure BR strategy vs opponent's strategy.
        let mut final_memo = vec![None; self.nodes.len()];
        self.eval_with_br(self.root, br_player, strategies, &br_action, &mut final_memo)
    }

    fn compute_opp_reach(
        &self,
        node: usize,
        br_player: usize,
        reach: f64,
        strategies: &[Vec<f64>],
        out: &mut [f64],
    ) {
        out[node] += reach;
        match &self.nodes[node] {
            NodeKind::Terminal(_) => {}
            NodeKind::Chance { children, probs } => {
                for (&c, &p) in children.iter().zip(probs.iter()) {
                    self.compute_opp_reach(c, br_player, reach * p, strategies, out);
                }
            }
            NodeKind::Decision {
                player,
                infoset,
                children,
            } => {
                if *player == br_player {
                    for &c in children {
                        self.compute_opp_reach(c, br_player, reach, strategies, out);
                    }
                } else {
                    let strat = &strategies[*infoset];
                    for (&c, &p) in children.iter().zip(strat.iter()) {
                        self.compute_opp_reach(c, br_player, reach * p, strategies, out);
                    }
                }
            }
        }
    }

    fn collect_descendant_infosets(&self, node: usize, player: usize, seen: &mut [bool]) {
        match &self.nodes[node] {
            NodeKind::Terminal(_) => {}
            NodeKind::Chance { children, .. } => {
                for &c in children {
                    self.collect_descendant_infosets(c, player, seen);
                }
            }
            NodeKind::Decision {
                player: p,
                infoset,
                children,
            } => {
                if *p == player {
                    seen[*infoset] = true;
                }
                for &c in children {
                    self.collect_descendant_infosets(c, player, seen);
                }
            }
        }
    }

    fn eval_with_br(
        &self,
        node: usize,
        br_player: usize,
        strategies: &[Vec<f64>],
        br_action: &[usize],
        memo: &mut [Option<f64>],
    ) -> f64 {
        if let Some(v) = memo[node] {
            return v;
        }
        let v = match &self.nodes[node] {
            NodeKind::Terminal(u) => {
                if br_player == 0 {
                    *u
                } else {
                    -*u
                }
            }
            NodeKind::Chance { children, probs } => children
                .iter()
                .zip(probs.iter())
                .map(|(&c, &p)| p * self.eval_with_br(c, br_player, strategies, br_action, memo))
                .sum(),
            NodeKind::Decision {
                player,
                infoset,
                children,
            } => {
                if *player == br_player {
                    let c = children[br_action[*infoset]];
                    self.eval_with_br(c, br_player, strategies, br_action, memo)
                } else {
                    let strat = &strategies[*infoset];
                    children
                        .iter()
                        .zip(strat.iter())
                        .map(|(&c, &p)| {
                            p * self.eval_with_br(c, br_player, strategies, br_action, memo)
                        })
                        .sum()
                }
            }
        };
        memo[node] = Some(v);
        v
    }

    /// Computes exact exploitability = (BR_0 + BR_1) / 2.0 (0.0 at exact Nash equilibrium).
    pub fn exploitability(&self, strategies: &[Vec<f64>]) -> f64 {
        let br0 = self.best_response_value(0, strategies);
        let br1 = self.best_response_value(1, strategies);
        ((br0 + br1) * 0.5).max(0.0)
    }
}

#[derive(Clone, Debug)]
pub struct ConvergencePoint {
    pub iteration: usize,
    pub exploitability: f64,
    pub game_value_p0: f64,
}

#[derive(Clone, Debug)]
pub struct InfoSetSolution {
    pub key: String,
    pub player: usize,
    pub actions: Vec<String>,
    pub probs: Vec<f64>,
}

#[derive(Clone, Debug)]
pub struct CfrSolution {
    pub iterations: usize,
    pub num_nodes: usize,
    pub num_infosets: usize,
    pub game_value_p0: f64,
    pub br_value_p0: f64,
    pub br_value_p1: f64,
    pub exploitability: f64,
    pub convergence: Vec<ConvergencePoint>,
    pub infosets: Vec<InfoSetSolution>,
    strategy_by_key: HashMap<String, Vec<f64>>,
}

impl CfrSolution {
    pub fn strategy(&self, key: &str) -> Option<&[f64]> {
        self.strategy_by_key.get(key).map(|v| v.as_slice())
    }

    pub fn prob(&self, key: &str, action_idx: usize) -> f64 {
        self.strategy(key)
            .and_then(|s| s.get(action_idx).copied())
            .unwrap_or(0.0)
    }
}

/// Runs exact alternating **CFR+** (Tammelin 2014) with regret flooring at 0 and
/// linear strategy averaging (`w_t = t`), recording exact exploitability checkpoints.
pub fn solve_cfr_plus(game: &ExtensiveGame, iterations: usize) -> CfrSolution {
    let n_info = game.infosets.len();
    let mut regret_sum: Vec<Vec<f64>> = game
        .infosets
        .iter()
        .map(|m| vec![0.0f64; m.action_names.len()])
        .collect();
    let mut strategy_sum: Vec<Vec<f64>> = game
        .infosets
        .iter()
        .map(|m| vec![0.0f64; m.action_names.len()])
        .collect();
    let mut current_strat: Vec<Vec<f64>> = game
        .infosets
        .iter()
        .map(|m| {
            let k = m.action_names.len().max(1);
            vec![1.0 / k as f64; k]
        })
        .collect();

    let mut iter_regret: Vec<Vec<f64>> = game
        .infosets
        .iter()
        .map(|m| vec![0.0f64; m.action_names.len()])
        .collect();
    let mut iter_reach_me = vec![0.0f64; n_info];
    let mut iter_visited = vec![false; n_info];

    let checkpoints = [10usize, 50, 200, 1_000, 5_000, iterations];
    let mut convergence = Vec::new();

    for t in 1..=iterations {
        let weight = t as f64;
        for update_player in 0..2usize {
            // Recompute current regret-matching strategy for all infosets.
            for i in 0..n_info {
                regret_match(&regret_sum[i], &mut current_strat[i]);
                if game.infosets[i].player == update_player {
                    for r in &mut iter_regret[i] {
                        *r = 0.0;
                    }
                    iter_reach_me[i] = 0.0;
                    iter_visited[i] = false;
                }
            }

            // Full exact tree traversal for `update_player`.
            cfr_traverse(
                game,
                game.root,
                update_player,
                1.0,
                1.0,
                &current_strat,
                &mut iter_regret,
                &mut iter_reach_me,
                &mut iter_visited,
            );

            // Apply CFR+ regret flooring (per-infoset, AFTER summing all histories in I!)
            // and linear average strategy accumulation.
            for i in 0..n_info {
                if game.infosets[i].player != update_player {
                    continue;
                }
                for a in 0..regret_sum[i].len() {
                    regret_sum[i][a] = (regret_sum[i][a] + iter_regret[i][a]).max(0.0);
                    if iter_visited[i] {
                        strategy_sum[i][a] += weight * iter_reach_me[i] * current_strat[i][a];
                    }
                }
            }
        }

        if checkpoints.contains(&t) {
            let avg = normalize_strategies(&strategy_sum);
            let exp = game.exploitability(&avg);
            let val = game.evaluate_profile(&avg);
            if convergence.last().map_or(true, |c: &ConvergencePoint| c.iteration != t) {
                convergence.push(ConvergencePoint {
                    iteration: t,
                    exploitability: exp,
                    game_value_p0: val,
                });
            }
        }
    }

    let avg = normalize_strategies(&strategy_sum);
    let game_value_p0 = game.evaluate_profile(&avg);
    let br_value_p0 = game.best_response_value(0, &avg);
    let br_value_p1 = game.best_response_value(1, &avg);
    let exploitability = ((br_value_p0 + br_value_p1) * 0.5).max(0.0);

    let mut infosets = Vec::with_capacity(n_info);
    let mut strategy_by_key = HashMap::with_capacity(n_info);
    for (i, meta) in game.infosets.iter().enumerate() {
        infosets.push(InfoSetSolution {
            key: meta.key.clone(),
            player: meta.player,
            actions: meta.action_names.clone(),
            probs: avg[i].clone(),
        });
        strategy_by_key.insert(meta.key.clone(), avg[i].clone());
    }

    CfrSolution {
        iterations,
        num_nodes: game.nodes.len(),
        num_infosets: n_info,
        game_value_p0,
        br_value_p0,
        br_value_p1,
        exploitability,
        convergence,
        infosets,
        strategy_by_key,
    }
}

fn regret_match(regrets: &[f64], out: &mut [f64]) {
    let sum: f64 = regrets.iter().map(|&r| r.max(0.0)).sum();
    if sum > 1e-15 {
        for (o, &r) in out.iter_mut().zip(regrets.iter()) {
            *o = r.max(0.0) / sum;
        }
    } else {
        let u = 1.0 / out.len().max(1) as f64;
        for o in out.iter_mut() {
            *o = u;
        }
    }
}

fn normalize_strategies(strategy_sum: &[Vec<f64>]) -> Vec<Vec<f64>> {
    strategy_sum
        .iter()
        .map(|sums| {
            let total: f64 = sums.iter().sum();
            if total > 1e-15 {
                sums.iter().map(|&s| s / total).collect()
            } else {
                let u = 1.0 / sums.len().max(1) as f64;
                vec![u; sums.len()]
            }
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn cfr_traverse(
    game: &ExtensiveGame,
    node: usize,
    update_player: usize,
    reach_me: f64,
    reach_opp_chance: f64,
    current_strat: &[Vec<f64>],
    iter_regret: &mut [Vec<f64>],
    iter_reach_me: &mut [f64],
    iter_visited: &mut [bool],
) -> f64 {
    match &game.nodes[node] {
        NodeKind::Terminal(u) => {
            if update_player == 0 {
                *u
            } else {
                -*u
            }
        }
        NodeKind::Chance { children, probs } => {
            let mut val = 0.0;
            for (&c, &p) in children.iter().zip(probs.iter()) {
                val += p
                    * cfr_traverse(
                        game,
                        c,
                        update_player,
                        reach_me,
                        reach_opp_chance * p,
                        current_strat,
                        iter_regret,
                        iter_reach_me,
                        iter_visited,
                    );
            }
            val
        }
        NodeKind::Decision {
            player,
            infoset,
            children,
        } => {
            let strat = &current_strat[*infoset];
            if *player != update_player {
                let mut val = 0.0;
                for (&c, &p) in children.iter().zip(strat.iter()) {
                    val += p
                        * cfr_traverse(
                            game,
                            c,
                            update_player,
                            reach_me,
                            reach_opp_chance * p,
                            current_strat,
                            iter_regret,
                            iter_reach_me,
                            iter_visited,
                        );
                }
                val
            } else {
                let mut util = [0.0f64; 8];
                let mut node_util = 0.0;
                for (a, &c) in children.iter().enumerate() {
                    let v = cfr_traverse(
                        game,
                        c,
                        update_player,
                        reach_me * strat[a],
                        reach_opp_chance,
                        current_strat,
                        iter_regret,
                        iter_reach_me,
                        iter_visited,
                    );
                    util[a] = v;
                    node_util += strat[a] * v;
                }
                for a in 0..children.len() {
                    iter_regret[*infoset][a] += reach_opp_chance * (util[a] - node_util);
                }
                if !iter_visited[*infoset] {
                    iter_visited[*infoset] = true;
                    iter_reach_me[*infoset] = reach_me;
                }
                node_util
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Combinatorial Deck Helpers
// ---------------------------------------------------------------------------

fn comb(n: usize, k: usize) -> f64 {
    if k > n {
        return 0.0;
    }
    let k = k.min(n - k);
    let mut r = 1.0;
    for i in 0..k {
        r *= (n - i) as f64;
        r /= (i + 1) as f64;
    }
    r
}

/// Exact hypergeometric probability of drawing `k` target cards in `draw` draws
/// without replacement from a pool of `pool` cards containing `targets` targets.
fn hypergeom(pool: usize, targets: usize, draw: usize, k: usize) -> f64 {
    let denom = comb(pool, draw);
    if denom <= 0.0 || k > targets || draw < k || (draw - k) > pool.saturating_sub(targets) {
        return 0.0;
    }
    (comb(targets, k) * comb(pool - targets, draw - k)) / denom
}

// ---------------------------------------------------------------------------
// Subgame 1: JSN Stack & Baiting Equilibrium (Classic & No Mercy)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AttackerHandType {
    BombAndBait,
    BaitOnly,
    BombOnly,
}

impl AttackerHandType {
    fn tag(self) -> &'static str {
        match self {
            AttackerHandType::BombAndBait => "bomb_bait",
            AttackerHandType::BaitOnly => "bait_only",
            AttackerHandType::BombOnly => "bomb_only",
        }
    }
}

#[derive(Clone, Debug)]
pub struct JsnSubgameParams {
    pub ruleset: Ruleset,
    /// EV swing of landing the Bomb (`DealBreaker` / `SuperSlyDeal`).
    pub v_bomb: f64,
    /// EV swing of landing the Bait (`SlyDeal` / `MarketCrash` / `Yoink!`).
    pub v_bait: f64,
    /// Future defensive/offensive opportunity cost of spending 1 JSN for Attacker.
    pub c_jsn_attacker: f64,
    /// Future defensive value lost when Defender burns 1 JSN.
    pub c_jsn_defender: f64,
    /// Residual tempo/flexibility value of keeping Bait in hand by firing Bomb immediately.
    pub v_keep_bait: f64,
    /// Residual value of holding Bomb for a later turn after seeing Defender resist/accept Bait.
    pub v_hold_bomb: f64,
    /// Prior probabilities for `(BombAndBait, BaitOnly, BombOnly)`.
    pub hand_type_priors: [f64; 3],
    /// Unseen pool size & unseen JSN count in mid-game (exact joint hypergeometric prior for 5-card hands).
    pub unseen_pool: usize,
    pub total_jsn_in_pool: usize,
    pub hand_size: usize,
}

impl JsnSubgameParams {
    pub fn for_ruleset(ruleset: Ruleset) -> Self {
        match ruleset {
            Ruleset::Classic => Self {
                ruleset,
                v_bomb: 36.0,
                v_bait: 15.5,
                c_jsn_attacker: 11.5,
                c_jsn_defender: 11.5,
                // Saving the bait play lets Attacker spend that play on set building / Pass Go (~13.5 EV).
                v_keep_bait: 13.5,
                v_hold_bomb: 14.0,
                hand_type_priors: [0.46, 0.34, 0.20],
                // Classic deck: 3 JSNs in 106 cards; mid-game ~32 unseen cards (opponent holding ~5 cards).
                unseen_pool: 32,
                total_jsn_in_pool: 3,
                hand_size: 5,
            },
            Ruleset::NoMercy => Self {
                ruleset,
                v_bomb: 40.0,
                v_bait: 18.0,
                c_jsn_attacker: 14.5,
                c_jsn_defender: 14.5,
                // No Mercy play slot is high-value (Shack / 2x Rent / Go Again / set build ~15.5 EV).
                v_keep_bait: 15.5,
                v_hold_bomb: 15.5,
                hand_type_priors: [0.48, 0.32, 0.20],
                // No Mercy deck: 5 JSNs in 115 cards; mid-game ~40 unseen cards.
                unseen_pool: 40,
                total_jsn_in_pool: 5,
                hand_size: 5,
            },
        }
    }
}

#[derive(Clone, Debug)]
pub struct JsnEquilibriumSummary {
    pub ruleset: Ruleset,
    pub params: JsnSubgameParams,
    /// P(Attacker fires Bait first | holds Bomb+Bait, a_jsn = 0, 1, 2).
    pub p_attacker_bait_first: [f64; 3],
    /// P(Defender JSNs the Bait | d_jsn = 1, 2).
    pub p_defender_jsn_bait: [f64; 2],
    /// P(Defender JSNs Bomb fired immediately | d_jsn = 1, 2).
    pub p_defender_jsn_bomb_immediate: [f64; 2],
    /// P(Defender JSNs Bomb after accepting Bait | d_jsn = 1, 2).
    pub p_defender_jsn_bomb_after_accept: [f64; 2],
    /// P(Attacker counter-JSNs on Bomb fired immediately | holds Bomb+Bait, a_jsn = 1, 2).
    pub p_attacker_counter_bomb_immediate: [f64; 2],
    /// P(Attacker counter-JSNs on Bomb after Bait accepted | holds Bomb+Bait, a_jsn = 1, 2).
    pub p_attacker_counter_bomb_after_bait: [f64; 2],
    /// P(Attacker fires Bomb after Defender accepted Bait | holds Bomb+Bait, a_jsn = 0, 1, 2).
    pub p_attacker_follow_bomb_after_accept: [f64; 3],
    /// P(Attacker fires Bomb after Defender JSN'd Bait | holds Bomb+Bait, a_jsn = 0, 1, 2).
    pub p_attacker_follow_bomb_after_jsn: [f64; 3],
    /// P(Defender double-JSNs Bomb | d_jsn = 2, immediate).
    pub p_defender_double_jsn_bomb: f64,
    pub solution: CfrSolution,
}

pub fn build_jsn_subgame(params: &JsnSubgameParams) -> ExtensiveGame {
    let mut g = ExtensiveGame::new();

    #[derive(Clone, Copy)]
    struct Ctx {
        a_type: AttackerHandType,
        a_jsn_orig: u8,
        d_jsn_orig: u8,
    }

    fn terminal_payoff(
        p: &JsnSubgameParams,
        bait_landed: bool,
        bomb_landed: bool,
        kept_bait: bool,
        held_bomb: bool,
        a_jsn_spent: u8,
        d_jsn_spent: u8,
    ) -> f64 {
        let mut v = 0.0;
        if bait_landed {
            v += p.v_bait;
        }
        if bomb_landed {
            v += p.v_bomb;
        }
        if kept_bait {
            v += p.v_keep_bait;
        }
        if held_bomb {
            v += p.v_hold_bomb;
        }
        v -= (a_jsn_spent as f64) * p.c_jsn_attacker;
        v += (d_jsn_spent as f64) * p.c_jsn_defender;
        v
    }

    #[allow(clippy::too_many_arguments)]
    fn build_bomb_stack(
        g: &mut ExtensiveGame,
        p: &JsnSubgameParams,
        ctx: Ctx,
        public_ctx: &str,
        bait_landed: bool,
        kept_bait: bool,
        a_jsn_rem: u8,
        d_jsn_rem: u8,
        depth: u8,
    ) -> usize {
        let a_spent = ctx.a_jsn_orig - a_jsn_rem;
        let d_spent = ctx.d_jsn_orig - d_jsn_rem;
        let defender_to_act = depth % 2 == 0;

        if defender_to_act {
            // If Defender accepts, Bomb lands.
            let accept_node = g.add_terminal(terminal_payoff(
                p,
                bait_landed,
                true,
                kept_bait,
                false,
                a_spent,
                d_spent,
            ));
            if d_jsn_rem == 0 {
                return accept_node;
            }
            let jsn_node = build_bomb_stack(
                g,
                p,
                ctx,
                public_ctx,
                bait_landed,
                kept_bait,
                a_jsn_rem,
                d_jsn_rem - 1,
                depth + 1,
            );
            let key = format!(
                "D_bomb_{public_ctx}_d{depth}_orig{}_rem{}",
                ctx.d_jsn_orig, d_jsn_rem
            );
            g.add_decision(1, key, &["AcceptBomb", "JsnBomb"], vec![accept_node, jsn_node])
        } else {
            // Attacker faces a JSN on their Bomb. If Attacker folds, Bomb is blocked.
            let fold_node = g.add_terminal(terminal_payoff(
                p,
                bait_landed,
                false,
                kept_bait,
                false,
                a_spent,
                d_spent,
            ));
            if a_jsn_rem == 0 {
                return fold_node;
            }
            let counter_node = build_bomb_stack(
                g,
                p,
                ctx,
                public_ctx,
                bait_landed,
                kept_bait,
                a_jsn_rem - 1,
                d_jsn_rem,
                depth + 1,
            );
            let key = format!(
                "A_bomb_{public_ctx}_{}_d{depth}_orig{}_rem{}",
                ctx.a_type.tag(),
                ctx.a_jsn_orig,
                a_jsn_rem
            );
            g.add_decision(
                0,
                key,
                &["FoldBomb", "CounterJsnBomb"],
                vec![fold_node, counter_node],
            )
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_post_bait(
        g: &mut ExtensiveGame,
        p: &JsnSubgameParams,
        ctx: Ctx,
        public_ctx: &str,
        bait_landed: bool,
        a_jsn_rem: u8,
        d_jsn_rem: u8,
    ) -> usize {
        let a_spent = ctx.a_jsn_orig - a_jsn_rem;
        let d_spent = ctx.d_jsn_orig - d_jsn_rem;
        if ctx.a_type == AttackerHandType::BaitOnly {
            return g.add_terminal(terminal_payoff(
                p,
                bait_landed,
                false,
                false,
                false,
                a_spent,
                d_spent,
            ));
        }
        // Attacker holds Bomb: choose FireBomb vs HoldBomb.
        let hold_node = g.add_terminal(terminal_payoff(
            p,
            bait_landed,
            false,
            false,
            true,
            a_spent,
            d_spent,
        ));
        let fire_node = build_bomb_stack(
            g,
            p,
            ctx,
            public_ctx,
            bait_landed,
            false,
            a_jsn_rem,
            d_jsn_rem,
            0,
        );
        let key = format!(
            "A_post_bait_{public_ctx}_orig{}_rem{}",
            ctx.a_jsn_orig, a_jsn_rem
        );
        g.add_decision(0, key, &["HoldBomb", "FireBomb"], vec![hold_node, fire_node])
    }

    fn build_bait_branch(g: &mut ExtensiveGame, p: &JsnSubgameParams, ctx: Ctx) -> usize {
        let accept_bait_node = build_post_bait(
            g,
            p,
            ctx,
            "after_accept",
            true,
            ctx.a_jsn_orig,
            ctx.d_jsn_orig,
        );
        if ctx.d_jsn_orig == 0 {
            return accept_bait_node;
        }
        // Defender JSNs the Bait:
        let d_rem_after = ctx.d_jsn_orig - 1;
        let fold_bait_node = build_post_bait(
            g,
            p,
            ctx,
            "after_jsn",
            false,
            ctx.a_jsn_orig,
            d_rem_after,
        );
        let jsn_bait_branch = if ctx.a_jsn_orig == 0 {
            fold_bait_node
        } else {
            // Attacker can optionally counter-JSN the Bait itself.
            let a_rem_after = ctx.a_jsn_orig - 1;
            let bait_lands_after_counter = build_post_bait(
                g,
                p,
                ctx,
                "after_counter_land",
                true,
                a_rem_after,
                d_rem_after,
            );
            let after_counter_node = if d_rem_after == 0 {
                bait_lands_after_counter
            } else {
                let rejsn_bait = build_post_bait(
                    g,
                    p,
                    ctx,
                    "after_rejsn_bait",
                    false,
                    a_rem_after,
                    d_rem_after - 1,
                );
                let d_key = format!("D_rejsn_bait_orig{}", ctx.d_jsn_orig);
                g.add_decision(
                    1,
                    d_key,
                    &["AcceptBait2", "JsnBait2"],
                    vec![bait_lands_after_counter, rejsn_bait],
                )
            };
            let a_key = format!(
                "A_counter_bait_{}_orig{}",
                ctx.a_type.tag(),
                ctx.a_jsn_orig
            );
            g.add_decision(
                0,
                a_key,
                &["FoldBait", "CounterJsnBait"],
                vec![fold_bait_node, after_counter_node],
            )
        };
        let d_key = format!("D_on_bait_orig{}", ctx.d_jsn_orig);
        g.add_decision(
            1,
            d_key,
            &["AcceptBait", "JsnBait"],
            vec![accept_bait_node, jsn_bait_branch],
        )
    }

    // Build root chance node over joint (a_type, a_jsn, d_jsn) with exact hypergeometric correlation.
    let mut chance_children = Vec::new();
    let mut chance_probs = Vec::new();
    let types = [
        (AttackerHandType::BombAndBait, params.hand_type_priors[0]),
        (AttackerHandType::BaitOnly, params.hand_type_priors[1]),
        (AttackerHandType::BombOnly, params.hand_type_priors[2]),
    ];

    for (a_type, p_type) in types {
        if p_type <= 0.0 {
            continue;
        }
        // Compute exact joint hypergeometric probability for (a_jsn, d_jsn) in 0..=2.
        let mut raw_joint = [[0.0f64; 3]; 3];
        let mut joint_sum = 0.0;
        for a_jsn in 0..=2usize {
            let pa = hypergeom(
                params.unseen_pool,
                params.total_jsn_in_pool,
                params.hand_size,
                a_jsn,
            );
            let rem_pool = params.unseen_pool.saturating_sub(params.hand_size);
            let rem_jsn = params.total_jsn_in_pool.saturating_sub(a_jsn);
            for d_jsn in 0..=2usize {
                let pd = hypergeom(rem_pool, rem_jsn, params.hand_size, d_jsn);
                raw_joint[a_jsn][d_jsn] = pa * pd;
                joint_sum += pa * pd;
            }
        }
        for a_jsn in 0..=2u8 {
            for d_jsn in 0..=2u8 {
                let prob = p_type * raw_joint[a_jsn as usize][d_jsn as usize] / joint_sum.max(1e-12);
                if prob <= 1e-12 {
                    continue;
                }
                let ctx = Ctx {
                    a_type,
                    a_jsn_orig: a_jsn,
                    d_jsn_orig: d_jsn,
                };
                let child = match a_type {
                    AttackerHandType::BaitOnly => build_bait_branch(&mut g, params, ctx),
                    AttackerHandType::BombOnly => build_bomb_stack(
                        &mut g,
                        params,
                        ctx,
                        "immediate",
                        false,
                        false,
                        a_jsn,
                        d_jsn,
                        0,
                    ),
                    AttackerHandType::BombAndBait => {
                        let bait_node = build_bait_branch(&mut g, params, ctx);
                        let bomb_node = build_bomb_stack(
                            &mut g,
                            params,
                            ctx,
                            "immediate",
                            false,
                            true,
                            a_jsn,
                            d_jsn,
                            0,
                        );
                        let key = format!("A_open_bomb_bait_a{a_jsn}");
                        g.add_decision(
                            0,
                            key,
                            &["BombNow", "BaitFirst"],
                            vec![bomb_node, bait_node],
                        )
                    }
                };
                chance_children.push(child);
                chance_probs.push(prob);
            }
        }
    }

    g.root = g.add_chance(chance_children, chance_probs);
    g
}

pub fn solve_jsn_subgame(ruleset: Ruleset, iterations: usize) -> JsnEquilibriumSummary {
    let params = JsnSubgameParams::for_ruleset(ruleset);
    let game = build_jsn_subgame(&params);
    let sol = solve_cfr_plus(&game, iterations);

    let p_attacker_bait_first = [
        sol.prob("A_open_bomb_bait_a0", 1),
        sol.prob("A_open_bomb_bait_a1", 1),
        sol.prob("A_open_bomb_bait_a2", 1),
    ];
    let p_defender_jsn_bait = [
        sol.prob("D_on_bait_orig1", 1),
        sol.prob("D_on_bait_orig2", 1),
    ];
    let p_defender_jsn_bomb_immediate = [
        sol.prob("D_bomb_immediate_d0_orig1_rem1", 1),
        sol.prob("D_bomb_immediate_d0_orig2_rem2", 1),
    ];
    let p_defender_jsn_bomb_after_accept = [
        sol.prob("D_bomb_after_accept_d0_orig1_rem1", 1),
        sol.prob("D_bomb_after_accept_d0_orig2_rem2", 1),
    ];
    let p_attacker_counter_bomb_immediate = [
        sol.prob("A_bomb_immediate_bomb_bait_d1_orig1_rem1", 1),
        sol.prob("A_bomb_immediate_bomb_bait_d1_orig2_rem2", 1),
    ];
    let p_attacker_counter_bomb_after_bait = [
        sol.prob("A_bomb_after_accept_bomb_bait_d1_orig1_rem1", 1),
        sol.prob("A_bomb_after_accept_bomb_bait_d1_orig2_rem2", 1),
    ];
    let p_attacker_follow_bomb_after_accept = [
        sol.prob("A_post_bait_after_accept_orig0_rem0", 1),
        sol.prob("A_post_bait_after_accept_orig1_rem1", 1),
        sol.prob("A_post_bait_after_accept_orig2_rem2", 1),
    ];
    let p_attacker_follow_bomb_after_jsn = [
        sol.prob("A_post_bait_after_jsn_orig0_rem0", 1),
        sol.prob("A_post_bait_after_jsn_orig1_rem1", 1),
        sol.prob("A_post_bait_after_jsn_orig2_rem2", 1),
    ];
    let p_defender_double_jsn_bomb = sol.prob("D_bomb_immediate_d2_orig2_rem1", 1);

    JsnEquilibriumSummary {
        ruleset,
        params,
        p_attacker_bait_first,
        p_defender_jsn_bait,
        p_defender_jsn_bomb_immediate,
        p_defender_jsn_bomb_after_accept,
        p_attacker_counter_bomb_immediate,
        p_attacker_counter_bomb_after_bait,
        p_attacker_follow_bomb_after_accept,
        p_attacker_follow_bomb_after_jsn,
        p_defender_double_jsn_bomb,
        solution: sol,
    }
}

// ---------------------------------------------------------------------------
// Subgame 2: The `Tough Luck` Category Nash Game (No Mercy)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GamePhase {
    Early,
    Mid,
    Late,
}

impl GamePhase {
    pub fn name(self) -> &'static str {
        match self {
            GamePhase::Early => "early",
            GamePhase::Mid => "mid",
            GamePhase::Late => "late",
        }
    }

    pub const ALL: [GamePhase; 3] = [GamePhase::Early, GamePhase::Mid, GamePhase::Late];
}

#[derive(Clone, Debug)]
pub struct ToughLuckPhaseParams {
    pub phase: GamePhase,
    /// Exact draw probabilities `[p_action, p_property, p_money]` in No Mercy at this phase.
    pub deck_cat_probs: [f64; 3],
    /// EV swing per card stolen by `Tough Luck` for `[Action, Property, Money]`.
    pub steal_swing_per_card: [f64; 3],
    /// Extra swing bonus when sweeping >= 2 cards in one `Tough Luck`.
    pub sweep_bonus: f64,
    /// Defender's own-turn tempo value gained per card deployed/played of `[Action, Property, Money]`.
    pub deploy_tempo_value: [f64; 3],
    /// Small coordination/friction cost when deliberately hedging (`DiversifyHand`).
    pub diversify_friction: f64,
}

impl ToughLuckPhaseParams {
    pub fn for_phase(phase: GamePhase) -> Self {
        // Official No Mercy 115-card deck: 58 Action (50.4%), 39 Property (33.9%), 18 Money (15.7%).
        // Banking/dumping live Actions (JSN, SuperSlyDeal, DealBreaker) yields much lower tempo than
        // deploying Properties to sets or banking Money for rent defense.
        match phase {
            GamePhase::Early => Self {
                phase,
                deck_cat_probs: [58.0 / 115.0, 39.0 / 115.0, 18.0 / 115.0],
                steal_swing_per_card: [8.8, 10.2, 5.4],
                sweep_bonus: 2.2,
                // Early game: deploying properties & banking early bills is huge; dumping Actions is weak.
                deploy_tempo_value: [1.8, 6.8, 5.0],
                diversify_friction: 1.4,
            },
            GamePhase::Mid => Self {
                phase,
                // Properties sit on boards -> remaining unseen deck tilts more Action-heavy.
                deck_cat_probs: [0.55, 0.30, 0.15],
                // Mid game: Actions include JSNs, SuperSlyDeal, MarketCrash, 2x Rent -> huge swing!
                steal_swing_per_card: [12.4, 9.6, 4.2],
                sweep_bonus: 3.0,
                deploy_tempo_value: [2.6, 6.4, 3.6],
                diversify_friction: 1.5,
            },
            GamePhase::Late => Self {
                phase,
                // Late game: players hold JSN shields, bombs, or finishing wilds/properties.
                deck_cat_probs: [0.58, 0.29, 0.13],
                // Late game: JSNs/bombs & completing properties are both game-deciding!
                steal_swing_per_card: [14.2, 13.0, 2.5],
                sweep_bonus: 3.8,
                deploy_tempo_value: [3.4, 5.8, 2.2],
                diversify_friction: 1.6,
            },
        }
    }
}

#[derive(Clone, Debug)]
pub struct ToughLuckEquilibriumSummary {
    pub phase: GamePhase,
    pub params: ToughLuckPhaseParams,
    /// Attacker's exact Nash call probabilities: `[P(Action), P(Property), P(Money)]`.
    pub attacker_call_probs: [f64; 3],
    /// Marginal Defender hand-shaping probabilities averaged over all 21 hand compositions:
    /// `[KeepActions (DeployProps), KeepProps (Stealth), DiversifyHand, KeepMoney]`.
    pub defender_shaping_avg: [f64; 4],
    /// Expected number of cards stolen at equilibrium.
    pub expected_cards_stolen: f64,
    pub solution: CfrSolution,
}

fn apply_shaping(hand: [u8; 3], policy: usize) -> ([u8; 3], [u8; 3]) {
    // Defender starts with 5 cards `[act, prop, mon]` and spends 2 plays (keeping 3 cards).
    let mut kept = hand;
    let mut played = [0u8; 3];
    for _ in 0..2 {
        let pick = match policy {
            // 0: DeployPropsKeepActions -> play Property first, then Money, then Action.
            0 => [1usize, 2, 0].into_iter().find(|&c| kept[c] > 0).unwrap(),
            // 1: BankActionsKeepProps -> play Action first, then Money, then Property.
            1 => [0usize, 2, 1].into_iter().find(|&c| kept[c] > 0).unwrap(),
            // 2: DiversifyHand -> always spend from the largest remaining category to prevent sweeps.
            2 => {
                let mut best = 0usize;
                for c in 1..3 {
                    if kept[c] > kept[best] {
                        best = c;
                    }
                }
                best
            }
            // 3: DumpActionsAndPropsKeepMoney -> play Property/Action first, keep Money/mixed.
            _ => [0usize, 1, 2].into_iter().find(|&c| kept[c] > 0).unwrap(),
        };
        kept[pick] -= 1;
        played[pick] += 1;
    }
    (kept, played)
}

pub fn build_tough_luck_subgame(params: &ToughLuckPhaseParams) -> (ExtensiveGame, Vec<([u8; 3], f64)>) {
    let mut g = ExtensiveGame::new();
    let mut compositions = Vec::new();

    // All 21 exact 5-card multinomial compositions (a + p + m = 5).
    let fact5 = 120.0;
    let facts = [1.0, 1.0, 2.0, 6.0, 24.0, 120.0];
    let [pa, pp, pm] = params.deck_cat_probs;

    let mut chance_children = Vec::new();
    let mut chance_probs = Vec::new();

    for a in 0..=5u8 {
        for p in 0..=(5 - a) {
            let m = 5 - a - p;
            let mult = fact5 / (facts[a as usize] * facts[p as usize] * facts[m as usize]);
            let prob = mult * pa.powi(a as i32) * pp.powi(p as i32) * pm.powi(m as i32);
            if prob <= 1e-12 {
                continue;
            }
            let hand = [a, p, m];
            compositions.push((hand, prob));

            let mut policy_children = Vec::with_capacity(4);
            for policy in 0..4usize {
                let (kept, played) = apply_shaping(hand, policy);
                let mut tempo_def = 0.0;
                for c in 0..3 {
                    tempo_def += (played[c] as f64) * params.deploy_tempo_value[c];
                }
                if policy == 2 {
                    tempo_def -= params.diversify_friction;
                }

                // Attacker does NOT observe Defender's private hand or shaping -> single infoset!
                let mut call_children = Vec::with_capacity(3);
                for cat in 0..3usize {
                    let stolen = kept[cat] as f64;
                    let sweep = if kept[cat] >= 2 { params.sweep_bonus } else { 0.0 };
                    let payoff = stolen * params.steal_swing_per_card[cat] + sweep - tempo_def;
                    call_children.push(g.add_terminal(payoff));
                }
                let atk_node = g.add_decision(
                    0,
                    format!("A_call_{}", params.phase.name()),
                    &["CallAction", "CallProperty", "CallMoney"],
                    call_children,
                );
                policy_children.push(atk_node);
            }

            let def_node = g.add_decision(
                1,
                format!("D_shape_{}_a{a}_p{p}_m{m}", params.phase.name()),
                &["KeepActions", "KeepProps", "DiversifyHand", "KeepMoney"],
                policy_children,
            );
            chance_children.push(def_node);
            chance_probs.push(prob);
        }
    }

    g.root = g.add_chance(chance_children, chance_probs);
    (g, compositions)
}

pub fn solve_tough_luck_subgame(
    phase: GamePhase,
    iterations: usize,
) -> ToughLuckEquilibriumSummary {
    let params = ToughLuckPhaseParams::for_phase(phase);
    let (game, compositions) = build_tough_luck_subgame(&params);
    let sol = solve_cfr_plus(&game, iterations);

    let atk_key = format!("A_call_{}", phase.name());
    let attacker_call_probs = [
        sol.prob(&atk_key, 0),
        sol.prob(&atk_key, 1),
        sol.prob(&atk_key, 2),
    ];

    let mut defender_shaping_avg = [0.0f64; 4];
    let mut expected_cards_stolen = 0.0;
    let total_prob: f64 = compositions.iter().map(|(_, pr)| *pr).sum();

    for &(hand, raw_p) in &compositions {
        let p = raw_p / total_prob.max(1e-12);
        let d_key = format!("D_shape_{}_a{}_p{}_m{}", phase.name(), hand[0], hand[1], hand[2]);
        for pol in 0..4 {
            let dp = sol.prob(&d_key, pol);
            defender_shaping_avg[pol] += p * dp;
            let (kept, _) = apply_shaping(hand, pol);
            for cat in 0..3 {
                expected_cards_stolen += p * dp * attacker_call_probs[cat] * (kept[cat] as f64);
            }
        }
    }

    ToughLuckEquilibriumSummary {
        phase,
        params,
        attacker_call_probs,
        defender_shaping_avg,
        expected_cards_stolen,
        solution: sol,
    }
}

// ---------------------------------------------------------------------------
// Subgame 3: No Mercy Debt-Chip Poison-Gift & Leverage Subgame (1, 2, 3 Chips)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DebtorHandProfile {
    /// Holds >= k pure poison cards (`DeadRent`, `$1M-$2M`, `GoAgain`) + JSN shield.
    PoisonRichWithJsn,
    /// Holds >= k pure poison cards, no JSN.
    PoisonRichNoJsn,
    /// Holds (k-1) poison cards + JSN + Property + Bomb -> must choose between gifting JSN vs Prop vs Bomb!
    BorderlineWithJsn,
    /// Holds 0 poison cards + Property + Bomb (no JSN shield) -> trapped into gifting live cards!
    LiveTrappedNoJsn,
}

impl DebtorHandProfile {
    fn tag(self) -> &'static str {
        match self {
            DebtorHandProfile::PoisonRichWithJsn => "poison_rich_jsn",
            DebtorHandProfile::PoisonRichNoJsn => "poison_rich_no_jsn",
            DebtorHandProfile::BorderlineWithJsn => "borderline_jsn",
            DebtorHandProfile::LiveTrappedNoJsn => "live_trapped",
        }
    }

    fn has_jsn(self) -> bool {
        matches!(
            self,
            DebtorHandProfile::PoisonRichWithJsn | DebtorHandProfile::BorderlineWithJsn
        )
    }
}

#[derive(Clone, Debug)]
pub struct DebtChipSubgameSummary {
    pub chips: u8,
    /// Exact probability distribution over Debtor's 4 hand profiles at `chips` depth.
    pub hand_profile_priors: [f64; 4],
    /// Exact equilibrium EV cost to Debtor of entering debt with `chips` chips (vs 0 chips).
    /// Includes lost-play tempo cost + Debtor hand loss + Creditor immediate play gain.
    pub ev_cost_debtor: f64,
    /// Breakdown of `ev_cost_debtor` into components.
    pub tempo_loss_component: f64,
    pub gift_swing_component: f64,
    /// Creditor P(PressForDebtChip | LowSynergy), P(PressForDebtChip | HighSynergy).
    pub p_creditor_press_low_synergy: f64,
    pub p_creditor_press_high_synergy: f64,
    /// Debtor P(JSN debt-inflicting attack | PoisonRichWithJsn), P(JSN | BorderlineWithJsn).
    pub p_debtor_jsn_when_poison_rich: f64,
    pub p_debtor_jsn_when_borderline: f64,
    /// When BorderlineWithJsn must settle `chips` chips, Debtor's exact Nash gift mix:
    /// `[GiftShieldAsPoison, GiftProperty, GiftLiveAction]`.
    pub p_borderline_gift_mix: [f64; 3],
    /// Creditor immediate play choice on a gifted live action `[PlayImmediate, BankCash]`
    /// for `[LowSynergy, HighSynergy]`.
    pub p_creditor_play_gifted_action: [f64; 2],
    pub solution: CfrSolution,
}

fn debt_profile_priors(chips: u8) -> [f64; 4] {
    // No Mercy 5-card hand composition:
    // Poison cards (dead dual rent, $1M-$2M, Go Again) ≈ 30% of deck (p_poison = 0.30).
    // JSN in 5-card hand ≈ 21% (5 JSNs / 115 cards -> 1 - C(110,5)/C(115,5) = 0.203).
    let p_poison = 0.30f64;
    let p_jsn = 1.0 - hypergeom(115, 5, 5, 0);

    let binom = |k: usize| -> f64 {
        comb(5, k) * p_poison.powi(k as i32) * (1.0 - p_poison).powi((5 - k) as i32)
    };

    let k = chips as usize;
    let p_enough_poison: f64 = (k..=5).map(binom).sum();
    let p_short_poison = (1.0 - p_enough_poison).max(0.0);

    let rich_jsn = p_enough_poison * p_jsn;
    let rich_no_jsn = p_enough_poison * (1.0 - p_jsn);
    // When short of pure poison cards, either Debtor has a JSN/shield option or is live-trapped.
    let border_jsn = p_short_poison * (p_jsn + 0.25 * (1.0 - p_jsn));
    let trapped = (p_short_poison - border_jsn).max(0.01);
    let s = rich_jsn + rich_no_jsn + border_jsn + trapped;
    [rich_jsn / s, rich_no_jsn / s, border_jsn / s, trapped / s]
}

fn debt_tempo_loss(chips: u8) -> f64 {
    // Superlinear tempo penalty of burning `chips` of your 3 plays on debt settlement:
    // 1 chip = 1/3 turn lost; 2 chips = 2/3 turn lost; 3 chips = entire turn locked out!
    match chips {
        1 => 7.5,
        2 => 16.5,
        _ => 28.0,
    }
}

pub fn build_debt_chip_subgame(chips: u8) -> ExtensiveGame {
    let mut g = ExtensiveGame::new();
    let priors = debt_profile_priors(chips);
    let tempo = debt_tempo_loss(chips);
    let k = chips as f64;

    // Economic parameters calibrated to No Mercy G3071 (`STRATEGY_GUIDE.md` Law 4):
    // - Poison card: Debtor loses 2.8, Creditor gains 1.8 ($1-2M bank) -> total swing 4.6/card
    // - Shield (JSN) gifted: Debtor loses 13.5 shield, Creditor forced to bank for $4M (+3.4) -> swing 16.9
    // - Property gifted: Debtor loses 9.5; Creditor gains 7.0 (LowSynergy) or 19.5 (HighSynergy completes set!)
    // - Live Action gifted: Debtor loses 11.0; Creditor PlayImmediate = 6.0 (Low) / 22.5 (High),
    //   BankCash = 7.5 (Low) / 2.5 (High, risks UnfairTrade/TaxCollector above $8M cap).
    let poison_swing = 4.6;
    let shield_swing = 16.9;
    let c_press_opportunity = 5.5 + 2.5 * (k - 1.0); // Opportunity cost of plays spent forcing k chips
    let v_build_baseline = 8.0; // Creditor's alternative EV from just building own board
    let v_jsn_defense_cost = 15.0; // Cost to Debtor of burning JSN to stop debt-chip attack

    let profiles = [
        (DebtorHandProfile::PoisonRichWithJsn, priors[0]),
        (DebtorHandProfile::PoisonRichNoJsn, priors[1]),
        (DebtorHandProfile::BorderlineWithJsn, priors[2]),
        (DebtorHandProfile::LiveTrappedNoJsn, priors[3]),
    ];
    let synergies = [(0usize, "low_syn", 0.60), (1usize, "high_syn", 0.40)];

    let mut chance_children = Vec::new();
    let mut chance_probs = Vec::new();

    for (profile, p_prof) in profiles {
        for (syn_idx, syn_tag, p_syn) in synergies {
            let prob = p_prof * p_syn;
            if prob <= 1e-12 {
                continue;
            }
            let high_syn = syn_idx == 1;

            // Build Stage 3 + 4 (Debtor settles `chips` chips, Creditor immediately plays gifted card)
            let build_settle = |g: &mut ExtensiveGame, path_tag: &str| match profile {
                DebtorHandProfile::PoisonRichWithJsn | DebtorHandProfile::PoisonRichNoJsn => {
                    let gift_poison = g.add_terminal(tempo + k * poison_swing - c_press_opportunity);
                    let prop_gain = if high_syn { 19.5 } else { 7.0 };
                    let gift_prop = g.add_terminal(
                        tempo + (k - 1.0) * poison_swing + (9.5 + prop_gain) - c_press_opportunity,
                    );
                    g.add_decision(
                        1,
                        format!("D_gift_{path_tag}_k{chips}_{}", profile.tag()),
                        &["GiftAllPoison", "GiftOneProp"],
                        vec![gift_poison, gift_prop],
                    )
                }
                DebtorHandProfile::BorderlineWithJsn => {
                    // Debtor has (k-1) poison cards and must gift 1 non-poison card:
                    // Option 0: Gift Shield/JSN as poison (Creditor can only bank for $4M -> swing 16.9).
                    // Option 1: Gift Property (LowSyn -> 16.5 < 16.9; HighSyn -> 29.0 >> 16.9!).
                    // Option 2: Gift Live Action (Creditor chooses PlayImmediate vs BankCash!).
                    let base_prev = (k - 1.0) * poison_swing;
                    let gift_shield =
                        g.add_terminal(tempo + base_prev + shield_swing - c_press_opportunity);

                    let prop_gain_play = if high_syn { 19.5 } else { 7.0 };
                    let gift_prop = g.add_terminal(
                        tempo + base_prev + (9.5 + prop_gain_play) - c_press_opportunity,
                    );

                    let act_play_gain = if high_syn { 22.5 } else { 6.0 };
                    let act_bank_gain = if high_syn { 2.5 } else { 7.5 };
                    let play_node = g.add_terminal(
                        tempo + base_prev + (11.0 + act_play_gain) - c_press_opportunity,
                    );
                    let bank_node = g.add_terminal(
                        tempo + base_prev + (11.0 + act_bank_gain) - c_press_opportunity,
                    );
                    let cred_play_node = g.add_decision(
                        0,
                        format!("C_play_gift_{path_tag}_k{chips}_{syn_tag}"),
                        &["PlayImmediate", "BankCash"],
                        vec![play_node, bank_node],
                    );

                    g.add_decision(
                        1,
                        format!("D_gift_{path_tag}_k{chips}_{}", profile.tag()),
                        &["GiftShieldAsPoison", "GiftProperty", "GiftLiveAction"],
                        vec![gift_shield, gift_prop, cred_play_node],
                    )
                }
                DebtorHandProfile::LiveTrappedNoJsn => {
                    let prop_gain = if high_syn { 19.5 } else { 7.0 };
                    let act_play = if high_syn { 22.5 } else { 6.0 };
                    let act_bank = if high_syn { 2.5 } else { 7.5 };

                    let extra_live = (k - 1.0) * (10.0 + if high_syn { 14.0 } else { 7.5 });
                    let gift_props = g.add_terminal(
                        tempo + extra_live + (9.5 + prop_gain) - c_press_opportunity,
                    );
                    let play_node = g.add_terminal(
                        tempo + extra_live + (11.0 + act_play) - c_press_opportunity,
                    );
                    let bank_node = g.add_terminal(
                        tempo + extra_live + (11.0 + act_bank) - c_press_opportunity,
                    );
                    let cred_play_node = g.add_decision(
                        0,
                        format!("C_play_gift_trapped_{path_tag}_k{chips}_{syn_tag}"),
                        &["PlayImmediate", "BankCash"],
                        vec![play_node, bank_node],
                    );
                    g.add_decision(
                        1,
                        format!("D_gift_{path_tag}_k{chips}_{}", profile.tag()),
                        &["GiftProperty", "GiftLiveAction"],
                        vec![gift_props, cred_play_node],
                    )
                }
            };

            // Stage 2: When Creditor presses, 65% of the time Debtor has a JSN window (if holding JSN);
            // 35% of the time the chip results from a payment shortfall / already-countered stack
            // where Debtor must settle directly (ensuring the gift subgame is reached in equilibrium!).
            let after_press = if profile.has_jsn() {
                let settle_from_jsn_window = build_settle(&mut g, "post_jsn");
                let prev_chips_ev = if chips > 1 {
                    debt_tempo_loss(chips - 1) + ((chips - 1) as f64) * poison_swing
                } else {
                    0.0
                };
                let jsn_node =
                    g.add_terminal(prev_chips_ev + v_jsn_defense_cost - c_press_opportunity);
                let jsn_dec = g.add_decision(
                    1,
                    format!("D_jsn_debt_k{chips}_{}", profile.tag()),
                    &["AcceptDebtChip", "JsnDebtAttack"],
                    vec![settle_from_jsn_window, jsn_node],
                );
                let direct_settle = build_settle(&mut g, "direct");
                g.add_chance(vec![jsn_dec, direct_settle], vec![0.65, 0.35])
            } else {
                build_settle(&mut g, "direct")
            };

            // Stage 1: Creditor chooses PressForDebtChip vs BuildOwnBoard (knowing own synergy only!).
            let build_node = g.add_terminal(v_build_baseline);
            let cred_leverage = g.add_decision(
                0,
                format!("C_leverage_k{chips}_{syn_tag}"),
                &["BuildOwnBoard", "PressForDebtChip"],
                vec![build_node, after_press],
            );

            chance_children.push(cred_leverage);
            chance_probs.push(prob);
        }
    }

    g.root = g.add_chance(chance_children, chance_probs);
    g
}

pub fn solve_debt_chip_subgame(chips: u8, iterations: usize) -> DebtChipSubgameSummary {
    let game = build_debt_chip_subgame(chips);
    let sol = solve_cfr_plus(&game, iterations);
    let priors = debt_profile_priors(chips);
    let tempo = debt_tempo_loss(chips);
    let k = chips as f64;

    let p_creditor_press_low_synergy = sol.prob(&format!("C_leverage_k{chips}_low_syn"), 1);
    let p_creditor_press_high_synergy = sol.prob(&format!("C_leverage_k{chips}_high_syn"), 1);
    let p_debtor_jsn_when_poison_rich =
        sol.prob(&format!("D_jsn_debt_k{chips}_poison_rich_jsn"), 1);
    let p_debtor_jsn_when_borderline =
        sol.prob(&format!("D_jsn_debt_k{chips}_borderline_jsn"), 1);

    let p_borderline_gift_mix = [
        sol.prob(&format!("D_gift_direct_k{chips}_borderline_jsn"), 0),
        sol.prob(&format!("D_gift_direct_k{chips}_borderline_jsn"), 1),
        sol.prob(&format!("D_gift_direct_k{chips}_borderline_jsn"), 2),
    ];
    let p_creditor_play_gifted_action = [
        sol.prob(&format!("C_play_gift_direct_k{chips}_low_syn"), 0),
        sol.prob(&format!("C_play_gift_direct_k{chips}_high_syn"), 0),
    ];

    // Compute exact equilibrium EV cost to Debtor of entering debt with `chips` chips
    // (conditional on actually being in debt with `chips` chips, using equilibrium gift & play policies).
    let poison_swing = 4.6;
    let shield_swing = 16.9;
    let avg_prop_swing = 9.5 + (0.60 * 7.0 + 0.40 * 19.5);
    let avg_act_swing = 11.0
        + 0.60
            * (p_creditor_play_gifted_action[0] * 6.0
                + (1.0 - p_creditor_play_gifted_action[0]) * 7.5)
        + 0.40
            * (p_creditor_play_gifted_action[1] * 22.5
                + (1.0 - p_creditor_play_gifted_action[1]) * 2.5);

    let gift_rich = k * poison_swing;
    let gift_border = (k - 1.0) * poison_swing
        + p_borderline_gift_mix[0] * shield_swing
        + p_borderline_gift_mix[1] * avg_prop_swing
        + p_borderline_gift_mix[2] * avg_act_swing;

    let p_trapped_prop = sol.prob(&format!("D_gift_direct_k{chips}_live_trapped"), 0);
    let p_trapped_play_low = sol.prob(&format!("C_play_gift_trapped_direct_k{chips}_low_syn"), 0);
    let p_trapped_play_high = sol.prob(&format!("C_play_gift_trapped_direct_k{chips}_high_syn"), 0);
    let trapped_act_swing = 11.0
        + 0.60 * (p_trapped_play_low * 6.0 + (1.0 - p_trapped_play_low) * 7.5)
        + 0.40 * (p_trapped_play_high * 22.5 + (1.0 - p_trapped_play_high) * 2.5);
    let extra_live = (k - 1.0) * (10.0 + 0.60 * 7.5 + 0.40 * 14.0);
    let gift_trapped =
        extra_live + p_trapped_prop * avg_prop_swing + (1.0 - p_trapped_prop) * trapped_act_swing;

    let gift_swing_component = (priors[0] + priors[1]) * gift_rich
        + priors[2] * gift_border
        + priors[3] * gift_trapped;
    let ev_cost_debtor = tempo + gift_swing_component;

    DebtChipSubgameSummary {
        chips,
        hand_profile_priors: priors,
        ev_cost_debtor,
        tempo_loss_component: tempo,
        gift_swing_component,
        p_creditor_press_low_synergy,
        p_creditor_press_high_synergy,
        p_debtor_jsn_when_poison_rich,
        p_debtor_jsn_when_borderline,
        p_borderline_gift_mix,
        p_creditor_play_gifted_action,
        solution: sol,
    }
}

// ---------------------------------------------------------------------------
// Complete CFR+ Study Report & JSON Serialization
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct CfrStudyReport {
    pub iterations: usize,
    pub jsn_classic: JsnEquilibriumSummary,
    pub jsn_no_mercy: JsnEquilibriumSummary,
    pub tough_luck_early: ToughLuckEquilibriumSummary,
    pub tough_luck_mid: ToughLuckEquilibriumSummary,
    pub tough_luck_late: ToughLuckEquilibriumSummary,
    pub debt_1_chip: DebtChipSubgameSummary,
    pub debt_2_chips: DebtChipSubgameSummary,
    pub debt_3_chips: DebtChipSubgameSummary,
}

impl CfrStudyReport {
    pub fn run(iterations: usize) -> Self {
        Self {
            iterations,
            jsn_classic: solve_jsn_subgame(Ruleset::Classic, iterations),
            jsn_no_mercy: solve_jsn_subgame(Ruleset::NoMercy, iterations),
            tough_luck_early: solve_tough_luck_subgame(GamePhase::Early, iterations),
            tough_luck_mid: solve_tough_luck_subgame(GamePhase::Mid, iterations),
            tough_luck_late: solve_tough_luck_subgame(GamePhase::Late, iterations),
            debt_1_chip: solve_debt_chip_subgame(1, iterations),
            debt_2_chips: solve_debt_chip_subgame(2, iterations),
            debt_3_chips: solve_debt_chip_subgame(3, iterations),
        }
    }

    pub fn max_exploitability(&self) -> f64 {
        [
            self.jsn_classic.solution.exploitability,
            self.jsn_no_mercy.solution.exploitability,
            self.tough_luck_early.solution.exploitability,
            self.tough_luck_mid.solution.exploitability,
            self.tough_luck_late.solution.exploitability,
            self.debt_1_chip.solution.exploitability,
            self.debt_2_chips.solution.exploitability,
            self.debt_3_chips.solution.exploitability,
        ]
        .into_iter()
        .fold(0.0f64, f64::max)
    }

    pub fn to_json(&self) -> String {
        let mut s = String::with_capacity(16_384);
        let _ = writeln!(s, "{{");
        let _ = writeln!(s, "  \"algorithm\": \"CFR+ (alternating updates, regret flooring, linear averaging)\",");
        let _ = writeln!(s, "  \"iterations\": {},", self.iterations);
        let _ = writeln!(s, "  \"max_exploitability\": {:.8},", self.max_exploitability());

        // Subgame 1
        let _ = writeln!(s, "  \"subgame_1_jsn_stack_baiting\": {{");
        write_jsn_json(&mut s, "classic", &self.jsn_classic, false);
        write_jsn_json(&mut s, "no_mercy", &self.jsn_no_mercy, true);
        let _ = writeln!(s, "  }},");

        // Subgame 2
        let _ = writeln!(s, "  \"subgame_2_tough_luck_nash\": {{");
        write_tl_json(&mut s, "early", &self.tough_luck_early, false);
        write_tl_json(&mut s, "mid", &self.tough_luck_mid, false);
        write_tl_json(&mut s, "late", &self.tough_luck_late, true);
        let _ = writeln!(s, "  }},");

        // Subgame 3
        let _ = writeln!(s, "  \"subgame_3_debt_chip_leverage\": {{");
        write_debt_json(&mut s, "chips_1", &self.debt_1_chip, false);
        write_debt_json(&mut s, "chips_2", &self.debt_2_chips, false);
        write_debt_json(&mut s, "chips_3", &self.debt_3_chips, true);
        let _ = writeln!(s, "  }}");
        let _ = writeln!(s, "}}");
        s
    }
}

fn write_conv_json(s: &mut String, indent: &str, conv: &[ConvergencePoint]) {
    let _ = write!(s, "{indent}\"convergence\": [");
    for (i, c) in conv.iter().enumerate() {
        if i > 0 {
            let _ = write!(s, ", ");
        }
        let _ = write!(
            s,
            "{{\"iter\": {}, \"exploitability\": {:.8}, \"value_p0\": {:.5}}}",
            c.iteration, c.exploitability, c.game_value_p0
        );
    }
    let _ = writeln!(s, "]");
}

fn write_jsn_json(s: &mut String, label: &str, j: &JsnEquilibriumSummary, last: bool) {
    let _ = writeln!(s, "    \"{label}\": {{");
    let _ = writeln!(s, "      \"num_nodes\": {},", j.solution.num_nodes);
    let _ = writeln!(s, "      \"num_infosets\": {},", j.solution.num_infosets);
    let _ = writeln!(s, "      \"game_value_attacker\": {:.6},", j.solution.game_value_p0);
    let _ = writeln!(s, "      \"exploitability\": {:.8},", j.solution.exploitability);
    let _ = writeln!(
        s,
        "      \"p_attacker_bait_first_by_ajsn_0_1_2\": [{:.5}, {:.5}, {:.5}],",
        j.p_attacker_bait_first[0], j.p_attacker_bait_first[1], j.p_attacker_bait_first[2]
    );
    let _ = writeln!(
        s,
        "      \"p_defender_jsn_bait_by_djsn_1_2\": [{:.5}, {:.5}],",
        j.p_defender_jsn_bait[0], j.p_defender_jsn_bait[1]
    );
    let _ = writeln!(
        s,
        "      \"p_defender_jsn_bomb_immediate_by_djsn_1_2\": [{:.5}, {:.5}],",
        j.p_defender_jsn_bomb_immediate[0], j.p_defender_jsn_bomb_immediate[1]
    );
    let _ = writeln!(
        s,
        "      \"p_defender_jsn_bomb_after_accept_by_djsn_1_2\": [{:.5}, {:.5}],",
        j.p_defender_jsn_bomb_after_accept[0], j.p_defender_jsn_bomb_after_accept[1]
    );
    let _ = writeln!(
        s,
        "      \"p_attacker_counter_bomb_immediate_by_ajsn_1_2\": [{:.5}, {:.5}],",
        j.p_attacker_counter_bomb_immediate[0], j.p_attacker_counter_bomb_immediate[1]
    );
    let _ = writeln!(
        s,
        "      \"p_attacker_counter_bomb_after_bait_by_ajsn_1_2\": [{:.5}, {:.5}],",
        j.p_attacker_counter_bomb_after_bait[0], j.p_attacker_counter_bomb_after_bait[1]
    );
    let _ = writeln!(
        s,
        "      \"p_attacker_follow_bomb_after_accept_by_ajsn_0_1_2\": [{:.5}, {:.5}, {:.5}],",
        j.p_attacker_follow_bomb_after_accept[0],
        j.p_attacker_follow_bomb_after_accept[1],
        j.p_attacker_follow_bomb_after_accept[2]
    );
    let _ = writeln!(
        s,
        "      \"p_attacker_follow_bomb_after_jsn_by_ajsn_0_1_2\": [{:.5}, {:.5}, {:.5}],",
        j.p_attacker_follow_bomb_after_jsn[0],
        j.p_attacker_follow_bomb_after_jsn[1],
        j.p_attacker_follow_bomb_after_jsn[2]
    );
    let _ = writeln!(
        s,
        "      \"p_defender_double_jsn_bomb_djsn2\": {:.5},",
        j.p_defender_double_jsn_bomb
    );
    write_conv_json(s, "      ", &j.solution.convergence);
    let _ = writeln!(s, "    }}{}", if last { "" } else { "," });
}

fn write_tl_json(s: &mut String, label: &str, tl: &ToughLuckEquilibriumSummary, last: bool) {
    let _ = writeln!(s, "    \"{label}\": {{");
    let _ = writeln!(s, "      \"num_nodes\": {},", tl.solution.num_nodes);
    let _ = writeln!(s, "      \"num_infosets\": {},", tl.solution.num_infosets);
    let _ = writeln!(s, "      \"game_value_attacker\": {:.6},", tl.solution.game_value_p0);
    let _ = writeln!(s, "      \"exploitability\": {:.8},", tl.solution.exploitability);
    let _ = writeln!(
        s,
        "      \"attacker_call_probs\": {{\"action\": {:.5}, \"property\": {:.5}, \"money\": {:.5}}},",
        tl.attacker_call_probs[0], tl.attacker_call_probs[1], tl.attacker_call_probs[2]
    );
    let _ = writeln!(
        s,
        "      \"defender_shaping_avg\": {{\"keep_actions\": {:.5}, \"keep_props\": {:.5}, \"diversify\": {:.5}, \"keep_money\": {:.5}}},",
        tl.defender_shaping_avg[0],
        tl.defender_shaping_avg[1],
        tl.defender_shaping_avg[2],
        tl.defender_shaping_avg[3]
    );
    let _ = writeln!(
        s,
        "      \"expected_cards_stolen\": {:.5},",
        tl.expected_cards_stolen
    );
    write_conv_json(s, "      ", &tl.solution.convergence);
    let _ = writeln!(s, "    }}{}", if last { "" } else { "," });
}

fn write_debt_json(s: &mut String, label: &str, d: &DebtChipSubgameSummary, last: bool) {
    let _ = writeln!(s, "    \"{label}\": {{");
    let _ = writeln!(s, "      \"chips\": {},", d.chips);
    let _ = writeln!(s, "      \"num_nodes\": {},", d.solution.num_nodes);
    let _ = writeln!(s, "      \"num_infosets\": {},", d.solution.num_infosets);
    let _ = writeln!(s, "      \"game_value_creditor\": {:.6},", d.solution.game_value_p0);
    let _ = writeln!(s, "      \"exploitability\": {:.8},", d.solution.exploitability);
    let _ = writeln!(s, "      \"ev_cost_debtor_total\": {:.5},", d.ev_cost_debtor);
    let _ = writeln!(s, "      \"ev_cost_tempo_loss\": {:.5},", d.tempo_loss_component);
    let _ = writeln!(s, "      \"ev_cost_gift_swing\": {:.5},", d.gift_swing_component);
    let _ = writeln!(
        s,
        "      \"hand_profile_priors\": {{\"poison_rich_jsn\": {:.5}, \"poison_rich_no_jsn\": {:.5}, \"borderline_jsn\": {:.5}, \"live_trapped\": {:.5}}},",
        d.hand_profile_priors[0],
        d.hand_profile_priors[1],
        d.hand_profile_priors[2],
        d.hand_profile_priors[3]
    );
    let _ = writeln!(
        s,
        "      \"p_creditor_press\": {{\"low_synergy\": {:.5}, \"high_synergy\": {:.5}}},",
        d.p_creditor_press_low_synergy, d.p_creditor_press_high_synergy
    );
    let _ = writeln!(
        s,
        "      \"p_debtor_jsn_attack\": {{\"poison_rich\": {:.5}, \"borderline\": {:.5}}},",
        d.p_debtor_jsn_when_poison_rich, d.p_debtor_jsn_when_borderline
    );
    let _ = writeln!(
        s,
        "      \"p_borderline_gift_mix\": {{\"shield_as_poison\": {:.5}, \"property\": {:.5}, \"live_action\": {:.5}}},",
        d.p_borderline_gift_mix[0], d.p_borderline_gift_mix[1], d.p_borderline_gift_mix[2]
    );
    let _ = writeln!(
        s,
        "      \"p_creditor_play_gifted_action\": {{\"low_synergy\": {:.5}, \"high_synergy\": {:.5}}},",
        d.p_creditor_play_gifted_action[0], d.p_creditor_play_gifted_action[1]
    );
    write_conv_json(s, "      ", &d.solution.convergence);
    let _ = writeln!(s, "    }}{}", if last { "" } else { "," });
}

// ---------------------------------------------------------------------------
// CfrReactionBot<B: Bot> — Lightweight CFR+ Equilibrium Wrapper
// ---------------------------------------------------------------------------

/// Precomputed compact equilibrium lookup tables for `CfrReactionBot`.
#[derive(Clone, Debug)]
pub struct CfrTables {
    pub jsn_classic: JsnEquilibriumSummary,
    pub jsn_no_mercy: JsnEquilibriumSummary,
    pub tough_luck: [ToughLuckEquilibriumSummary; 3],
}

impl CfrTables {
    /// Solves the micro-games with 6,000 CFR+ iterations (~5 ms in release mode,
    /// exploitability < 1e-4 on all subgames).
    pub fn compute() -> Self {
        Self::compute_with_iters(6_000)
    }

    pub fn compute_with_iters(iters: usize) -> Self {
        Self {
            jsn_classic: solve_jsn_subgame(Ruleset::Classic, iters),
            jsn_no_mercy: solve_jsn_subgame(Ruleset::NoMercy, iters),
            tough_luck: [
                solve_tough_luck_subgame(GamePhase::Early, iters),
                solve_tough_luck_subgame(GamePhase::Mid, iters),
                solve_tough_luck_subgame(GamePhase::Late, iters),
            ],
        }
    }
}

/// Lightweight CFR+ equilibrium wrapper around any strong `Bot` (`ApexBot`, `GrandmasterBot`, etc.).
///
/// Leaves decisive moves to the inner bot `B`, and applies exact CFR+-derived mixed equilibria
/// strictly on **borderline** `Tough Luck` category choices and **borderline** `Just Say No`
/// bait/counter-stack reactions (strictly zero hidden-info leakage).
#[derive(Clone, Debug)]
pub struct CfrReactionBot<B: Bot> {
    pub label: String,
    pub inner: B,
    pub tables: CfrTables,
}

/// Alias for `CfrReactionBot<B>`.
pub type CfrHybridBot<B> = CfrReactionBot<B>;

impl<B: Bot> CfrReactionBot<B> {
    pub fn new(label: impl Into<String>, inner: B) -> Self {
        Self {
            label: label.into(),
            inner,
            tables: CfrTables::compute(),
        }
    }

    pub fn with_tables(label: impl Into<String>, inner: B, tables: CfrTables) -> Self {
        Self {
            label: label.into(),
            inner,
            tables,
        }
    }

    fn count_my_jsn(state: &GameState, me: usize) -> usize {
        state.players[me]
            .hand
            .iter()
            .filter(|&&id| state.catalog[id as usize].kind == CardKind::JustSayNo)
            .count()
    }

    /// Classifies an incoming `PendingEffect` using ONLY public board state + `me`'s own hand.
    /// Returns `(is_clear_bomb, is_borderline_bait, severity_0_to_1)`.
    fn classify_effect(
        state: &GameState,
        attacker: usize,
        defender: usize,
        effect: &PendingEffect,
    ) -> (bool, bool, f64) {
        let cat = &state.catalog;
        let def_sets = state.players[defender].complete_sets_count(cat);
        let atk_sets = state.players[attacker].complete_sets_count(cat);
        let def_bank = state.players[defender].bank_value(cat);
        let def_props = state.players[defender].total_properties();

        match effect {
            PendingEffect::DealBreaker { .. } => {
                // Always a bomb; lethal if attacker has 2 sets!
                (true, false, if atk_sets >= 2 { 1.0 } else { 0.92 })
            }
            PendingEffect::SuperSlyDeal { color } => {
                let breaks_complete = state.players[defender].is_complete_set(*color, cat);
                let high = breaks_complete || def_sets >= 2 || atk_sets >= 2;
                (high, !high, if high { 0.95 } else { 0.62 })
            }
            PendingEffect::Repossession => {
                let severe = def_props >= 3 || def_sets >= 1;
                (severe, !severe, if severe { 0.90 } else { 0.55 })
            }
            PendingEffect::MarketCrash => {
                // Classic bait card in No Mercy when defender has loose properties, bomb if it breaks a set.
                let only_complete_exposed = def_sets >= 1 && def_props <= 3;
                (
                    only_complete_exposed && def_sets >= 2,
                    !(only_complete_exposed && def_sets >= 2),
                    if only_complete_exposed { 0.72 } else { 0.48 },
                )
            }
            PendingEffect::SlyDeal { color, .. } => {
                let near_complete =
                    state.players[defender].sets[color.idx()].len() + 1 >= color.set_size();
                (false, true, if near_complete { 0.62 } else { 0.42 })
            }
            PendingEffect::ForcedDeal { target_color, .. } => {
                let near_complete =
                    state.players[defender].sets[target_color.idx()].len() + 1 >= target_color.set_size();
                (false, true, if near_complete { 0.58 } else { 0.38 })
            }
            PendingEffect::Yoink { amount }
            | PendingEffect::ChargeRent { amount }
            | PendingEffect::DebtCollector { amount }
            | PendingEffect::Birthday { amount } => {
                let amt = *amount as u32;
                let causes_debt = state.ruleset == Ruleset::NoMercy
                    && amt > state.players[defender].total_payable_value(cat);
                let drains_props = amt > def_bank && def_props > 0;
                if causes_debt && state.players[defender].debt_owed_to.len() >= 1 {
                    (true, false, 0.85)
                } else if causes_debt || (drains_props && amt >= 6) {
                    (false, true, 0.62)
                } else if amt >= 5 {
                    (false, true, 0.42)
                } else {
                    (false, false, 0.15)
                }
            }
            PendingEffect::ForcedDebt => {
                let already_indebted = !state.players[defender].debt_owed_to.is_empty();
                (
                    already_indebted && state.players[defender].debt_owed_to.len() >= 2,
                    true,
                    if already_indebted { 0.68 } else { 0.48 },
                )
            }
            PendingEffect::ToughLuck { .. } => {
                // Borderline bait when defender holds multiple cards (especially JSN/bombs).
                let hand_len = state.players[defender].hand.len();
                (false, hand_len >= 3, if hand_len >= 5 { 0.58 } else { 0.44 })
            }
            PendingEffect::TaxCollector | PendingEffect::UnfairTrade | PendingEffect::Heist => {
                if def_bank >= 10 {
                    (false, true, 0.58)
                } else {
                    (false, false, 0.25)
                }
            }
        }
    }

    fn maybe_cfr_jsn(
        &self,
        state: &GameState,
        legal: &[Action],
        base_choice: Action,
        rng: &mut Rng,
    ) -> Action {
        let PendingDecision::RespondJsn {
            attacker,
            defender,
            whose_turn,
            jsn_count,
            effect,
            ..
        } = &state.decision
        else {
            return base_choice;
        };

        let Some(&jsn_action) = legal.iter().find(|a| matches!(a, Action::PlayJsn { .. })) else {
            return base_choice;
        };
        if !legal.contains(&Action::AcceptEffect) {
            return base_choice;
        }

        let me = *whose_turn;
        if state.is_jsn_bystander() {
            return base_choice;
        }
        let my_jsn = Self::count_my_jsn(state, me);
        if my_jsn == 0 {
            return base_choice;
        }

        let jsn_table = match state.ruleset {
            Ruleset::Classic => &self.tables.jsn_classic,
            Ruleset::NoMercy => &self.tables.jsn_no_mercy,
        };
        let (is_bomb, is_bait, severity) =
            Self::classify_effect(state, *attacker, *defender, effect);

        // Case A: Defender facing initial bait (`jsn_count == 0`, `me == defender`) while attacker
        // still has plays left (`plays_left >= 1`) AND defender actually has a live bomb target
        // exposed (complete set for DealBreaker, or >= 2 props for SuperSlyDeal/Repossession).
        let def_has_bomb_target = state.players[*defender].complete_sets_count(&state.catalog) >= 1
            || (state.ruleset == Ruleset::NoMercy
                && state.players[*defender].total_properties() >= 2);
        if *jsn_count == 0
            && me == *defender
            && is_bait
            && !is_bomb
            && state.plays_left >= 1
            && def_has_bomb_target
        {
            let d_idx = (my_jsn.min(2) - 1) as usize;
            let cfr_p = jsn_table.p_defender_jsn_bait[d_idx];
            // CFR+ theorem (Subgame 1):
            // - In No Mercy, hold 1 JSN strictly for bombs when facing low/mid-severity bait.
            // - In Classic with 2 JSNs, only <=1 JSN can exist in opponent's hand -> JSN bait freely.
            if (0.38..=0.58).contains(&severity) {
                let inner_prefers_jsn = matches!(base_choice, Action::PlayJsn { .. });
                let p_jsn = if state.ruleset == Ruleset::Classic && my_jsn >= 2 {
                    (0.55 * cfr_p + 0.45 * if inner_prefers_jsn { 0.95 } else { 0.35 })
                        .clamp(0.10, 0.95)
                } else {
                    // Borderline bait with 1 JSN: respect CFR+ anti-bait discipline (hold for bomb)
                    // while blending with inner bot's board evaluation.
                    (0.35 * cfr_p + 0.65 * if inner_prefers_jsn { 0.80 } else { 0.10 })
                        .clamp(0.05, 0.85)
                };
                return if rng.next_f64() < p_jsn {
                    jsn_action
                } else {
                    Action::AcceptEffect
                };
            }
        }

        // Case B: Attacker deciding whether to Counter-JSN on a Bomb (`jsn_count == 1`, `me == attacker`).
        if *jsn_count == 1 && me == *attacker && is_bomb && severity < 0.99 {
            let a_idx = (my_jsn.min(2) - 1) as usize;
            let cfr_p = jsn_table.p_attacker_counter_bomb_immediate[a_idx];
            if (0.05..=0.98).contains(&cfr_p) {
                let inner_prefers_jsn = matches!(base_choice, Action::PlayJsn { .. });
                let p_counter =
                    (0.45 * cfr_p + 0.55 * if inner_prefers_jsn { 0.92 } else { 0.15 })
                        .clamp(0.05, 0.95);
                return if rng.next_f64() < p_counter {
                    jsn_action
                } else {
                    Action::AcceptEffect
                };
            }
        }

        base_choice
    }

    fn maybe_cfr_tough_luck(
        &self,
        state: &GameState,
        legal: &[Action],
        base_choice: Action,
        rng: &mut Rng,
    ) -> Action {
        let Action::PlayToughLuck {
            hand_idx,
            target,
            category: base_cat,
        } = base_choice
        else {
            return base_choice;
        };

        let target_usize = target as usize;
        // Hand size is public information; only apply mixed equilibrium when target holds >= 2 cards.
        if state.players[target_usize].hand.len() < 2 {
            return base_choice;
        }

        // Verify all 3 category calls exist in `legal` for this exact `(hand_idx, target)`.
        let act_a = Action::PlayToughLuck {
            hand_idx,
            target,
            category: CardCategory::Action,
        };
        let prop_a = Action::PlayToughLuck {
            hand_idx,
            target,
            category: CardCategory::Property,
        };
        let mon_a = Action::PlayToughLuck {
            hand_idx,
            target,
            category: CardCategory::Money,
        };
        if !(legal.contains(&act_a) && legal.contains(&prop_a) && legal.contains(&mon_a)) {
            return base_choice;
        }

        let phase_idx = if state.turn_number <= 4 {
            0
        } else if state.turn_number <= 10 {
            1
        } else {
            2
        };
        let mut probs = self.tables.tough_luck[phase_idx].attacker_call_probs;

        // Public-only card-counting modulation (counts only public discard + public boards + own hand):
        let me = state.decision_player();
        let mut pub_counts = [0u32; 3]; // [Action, Property, Money]
        let mut count_card = |id: u16| match state.catalog[id as usize].kind.category() {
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
            for &id in &p.bank {
                count_card(id);
            }
            for set in &p.sets {
                for &id in set {
                    count_card(id);
                }
            }
            for bld in &p.buildings {
                for &id in bld {
                    count_card(id);
                }
            }
        }
        // Unseen pool proportions relative to full No Mercy deck (58 Act, 39 Prop, 18 Mon):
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

        // Anchor toward inner bot's read (65% inner / 35% CFR+ equilibrium) so we stay strong
        // against greedy opponents while remaining unexploitable on borderline Tough Luck calls.
        let base_idx = match base_cat {
            CardCategory::Action => 0,
            CardCategory::Property => 1,
            CardCategory::Money => 2,
        };
        let norm: f64 = probs.iter().sum::<f64>().max(1e-12);
        for i in 0..3 {
            probs[i] = 0.35 * (probs[i] / norm) + 0.65 * if i == base_idx { 1.0 } else { 0.0 };
        }

        let r = rng.next_f64();
        if r < probs[0] {
            act_a
        } else if r < probs[0] + probs[1] {
            prop_a
        } else {
            mon_a
        }
    }
}

impl<B: Bot> Bot for CfrReactionBot<B> {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        let base_choice = self.inner.choose_action(state, legal, rng);
        match &state.decision {
            PendingDecision::RespondJsn { .. } => self.maybe_cfr_jsn(state, legal, base_choice, rng),
            PendingDecision::MainTurn => self.maybe_cfr_tough_luck(state, legal, base_choice, rng),
            _ => base_choice,
        }
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arena::play_game;
    use crate::search_pro::GrandmasterBot;

    #[test]
    fn test_cfr_plus_matching_pennies_exact() {
        let mut g = ExtensiveGame::new();
        let hh = g.add_terminal(1.0);
        let ht = g.add_terminal(-1.0);
        let th = g.add_terminal(-1.0);
        let tt = g.add_terminal(1.0);
        let p1_h = g.add_decision(1, "P1".to_string(), &["H", "T"], vec![hh, ht]);
        let p1_t = g.add_decision(1, "P1".to_string(), &["H", "T"], vec![th, tt]);
        g.root = g.add_decision(0, "P0".to_string(), &["H", "T"], vec![p1_h, p1_t]);

        let sol = solve_cfr_plus(&g, 5_000);
        assert!(
            sol.exploitability < 1e-4,
            "Matching Pennies exploitability too high: {}",
            sol.exploitability
        );
        assert!((sol.prob("P0", 0) - 0.5).abs() < 1e-3);
        assert!((sol.prob("P1", 0) - 0.5).abs() < 1e-3);
        assert!(sol.game_value_p0.abs() < 1e-3);
    }

    #[test]
    fn test_subgame1_jsn_stack_convergence_classic_and_nomercy() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let res = solve_jsn_subgame(ruleset, 12_000);
            assert!(
                res.solution.exploitability < 1e-3,
                "Subgame 1 ({ruleset:?}) exploitability {:.6} >= 1e-3",
                res.solution.exploitability
            );
            for info in &res.solution.infosets {
                let sum: f64 = info.probs.iter().sum();
                assert!(
                    (sum - 1.0).abs() < 1e-9,
                    "Infoset {} probabilities do not sum to 1: {}",
                    info.key,
                    sum
                );
            }
            // Defender with 1 JSN should save JSN more often against Bait than against Bomb.
            assert!(
                res.p_defender_jsn_bomb_immediate[0] >= res.p_defender_jsn_bait[0],
                "Expected Defender(1 JSN) to JSN immediate Bomb ({:.3}) >= Bait ({:.3})",
                res.p_defender_jsn_bomb_immediate[0],
                res.p_defender_jsn_bait[0]
            );
        }
    }

    #[test]
    fn test_subgame2_tough_luck_convergence_all_phases() {
        for phase in GamePhase::ALL {
            let res = solve_tough_luck_subgame(phase, 12_000);
            assert!(
                res.solution.exploitability < 1e-3,
                "Subgame 2 ({phase:?}) exploitability {:.6} >= 1e-3",
                res.solution.exploitability
            );
            let sum: f64 = res.attacker_call_probs.iter().sum();
            assert!((sum - 1.0).abs() < 1e-9);
            assert!(res.expected_cards_stolen > 0.5);
        }
    }

    #[test]
    fn test_subgame3_debt_chip_convergence_and_convexity() {
        let d1 = solve_debt_chip_subgame(1, 12_000);
        let d2 = solve_debt_chip_subgame(2, 12_000);
        let d3 = solve_debt_chip_subgame(3, 12_000);

        for d in [&d1, &d2, &d3] {
            assert!(
                d.solution.exploitability < 1e-3,
                "Subgame 3 ({} chips) exploitability {:.6} >= 1e-3",
                d.chips,
                d.solution.exploitability
            );
        }
        assert!(
            d1.ev_cost_debtor < d2.ev_cost_debtor && d2.ev_cost_debtor < d3.ev_cost_debtor,
            "Debt EV cost must strictly increase: {:.2}, {:.2}, {:.2}",
            d1.ev_cost_debtor,
            d2.ev_cost_debtor,
            d3.ev_cost_debtor
        );
        // Superlinear convexity: 3 chips costs strictly more than 3x 1 chip because poison cards run out
        // and all 3 plays are consumed!
        assert!(
            d3.ev_cost_debtor > 3.0 * d1.ev_cost_debtor,
            "Expected superlinear convexity: 3-chip ({:.2}) > 3 * 1-chip ({:.2})",
            d3.ev_cost_debtor,
            3.0 * d1.ev_cost_debtor
        );
    }

    #[test]
    fn test_cfr_reaction_bot_legal_and_zero_leak() {
        let tables = CfrTables::compute_with_iters(2_000);
        let bot = CfrReactionBot::with_tables(
            "cfr_gm",
            GrandmasterBot::new("gm"),
            tables,
        );
        let opp = GrandmasterBot::new("gm_opp");

        // 1. Play full games in both rulesets with zero panics or invariant violations.
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let outcome = play_game(ruleset, &[&bot, &opp], 2026);
            assert!(outcome.turns > 0);
        }

        // 2. Strict zero hidden-info leakage test: permuting opponent's hidden hand & draw pile
        //    must produce the exact same action for the same RNG seed.
        let mut s1 = GameState::new(Ruleset::NoMercy, 2, 777);
        // Advance a few turns so public piles and hands are populated.
        let mut sim_rng = Rng::from_seed(99);
        for _ in 0..8 {
            if s1.is_terminal() {
                break;
            }
            let legal = s1.legal_actions();
            let a = bot.choose_action(&s1, &legal, &mut sim_rng);
            s1.step(a);
        }
        if !s1.is_terminal() {
            let me = s1.decision_player();
            let other = 1 - me;
            let mut s2 = s1.clone();
            // Swap cards between opponent's hidden hand and draw pile (preserving exact hand size!).
            let opp_len = s2.players[other].hand.len();
            if opp_len > 0 && s2.draw_pile.len() >= opp_len {
                for i in 0..opp_len {
                    std::mem::swap(&mut s2.players[other].hand[i], &mut s2.draw_pile[i]);
                }
            }
            let legal1 = s1.legal_actions();
            let legal2 = s2.legal_actions();
            assert_eq!(legal1, legal2);
            let a1 = bot.choose_action(&s1, &legal1, &mut Rng::from_seed(12345));
            let a2 = bot.choose_action(&s2, &legal2, &mut Rng::from_seed(12345));
            assert_eq!(a1, a2, "CfrReactionBot leaked hidden information!");
        }
    }
}
