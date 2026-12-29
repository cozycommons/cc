//! Gen 3 P5 — Classic 2P Neural-Leaf Depth-Limited DCFR Subgame Re-Solver.
//!
//! Stack-allocated, zero-allocation-in-loop port of `python/suphx/cfr_subgame_lab.py`
//! with exact numerical parity (`< 1e-12` vs Python reference) and `< 150 us` solve time
//! for 200 alternating Predictive DCFR iterations (`alpha = 1.5, beta = 0.0, gamma = 2.0`,
//! 20% averaging warmup).
//!
//! Designed for single-batch SIMD neural leaf evaluation (`SuphxNet::win_probs`) on
//! `<= 14` unique public `BoardOutcome` leaves (`<= 28` terminal `(BoardOutcome, d_jsn)`
//! leaves, `<= 15` infosets) with zero hidden-hand access when constructing leaf states.

use crate::cards::{CardKind, Color, Ruleset};
use crate::coach::OpponentRead;
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PlayerState, Telemetry};
use crate::suphx_net::SuphxNet;

/// Total Just Say No copies in the Classic 106-card Monopoly Deal deck.
pub const CLASSIC_TOTAL_JSN: u8 = 3;
/// Maximum unique public `BoardOutcome` leaves (Classic 2P worst case is 14).
pub const MAX_UNIQUE_BOARD_LEAVES: usize = 16;
/// Maximum unique terminal `(BoardOutcome, d_jsn_orig)` leaves in Classic 2P.
pub const MAX_TERMINAL_LEAVES: usize = 28;
/// Maximum information sets in the stack-allocated subgame (Classic 2P worst case is 15).
pub const MAX_SUBGAME_INFOSETS: usize = 16;
/// Maximum extensive-form tree nodes (Classic 2P worst case is 51).
pub const MAX_SUBGAME_NODES: usize = 64;
/// Maximum actions at any decision node (`{FireBombNow, FireBaitFirst, Hold}`).
pub const MAX_ACTIONS: usize = 3;
/// Maximum histories sharing a single infoset (Classic 2P worst case is 3 worlds).
pub const MAX_NODES_PER_INFOSET: usize = 4;

// ---------------------------------------------------------------------------
// Subgame Leaf & Configuration Types
// ---------------------------------------------------------------------------

/// Resolution state of Bait or Bomb at a terminal board leaf.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EffectOutcome {
    NotPlayed,
    Landed,
    Blocked,
}

impl EffectOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            EffectOutcome::NotPlayed => "none",
            EffectOutcome::Landed => "landed",
            EffectOutcome::Blocked => "blocked",
        }
    }
}

/// Canonical public board outcome after the JSN / Deal-Breaker / Bait sequence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct BoardOutcome {
    pub bait: EffectOutcome,
    pub bomb: EffectOutcome,
    pub a_jsn_spent: u8,
    pub d_jsn_spent: u8,
    pub plays_left_rem: u8,
}

/// Full terminal leaf pairing the public `BoardOutcome` with Defender's original `d_jsn`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TerminalLeaf {
    pub outcome: BoardOutcome,
    pub d_jsn_orig: u8,
}

impl TerminalLeaf {
    #[inline]
    pub const fn d_jsn_rem(self) -> u8 {
        self.d_jsn_orig - self.outcome.d_jsn_spent
    }
}

/// Canonical root action indices in `SubgameSolution::root_strategy`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
pub enum RootAction {
    FireBombNow = 0,
    FireBaitFirst = 1,
    Hold = 2,
}

/// Configuration for a Classic 2P JSN / Deal-Breaker / Bait subgame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SubgameConfig {
    /// Attacker's JSN count in hand (`0..=2` in Classic 2P).
    pub a_jsn: u8,
    /// Attacker's remaining plays on the current turn (`1..=3`).
    pub plays_left: u8,
    /// Whether Attacker has a playable Bait action alongside the Bomb.
    pub has_bait: bool,
    /// Prior distribution `[P(d_jsn=0), P(d_jsn=1), P(d_jsn=2)]`.
    pub prior: [f64; 3],
}

impl SubgameConfig {
    /// Validates `a_jsn <= 2`, `plays_left in 1..=3`, non-negative finite `prior`,
    /// masks out impossible `d_jsn` states where `a_jsn + d_jsn > 3`, and returns the
    /// normalized feasible prior summing to `1.0`.
    pub fn effective_prior(&self) -> Result<[f64; 3], String> {
        if self.a_jsn > 2 {
            return Err(format!("a_jsn must be in 0..=2, got {}", self.a_jsn));
        }
        if self.plays_left < 1 || self.plays_left > 3 {
            return Err(format!("plays_left must be in 1..=3, got {}", self.plays_left));
        }
        for &p in &self.prior {
            if !p.is_finite() || p < 0.0 {
                return Err(format!("prior entries must be finite and non-negative, got {:?}", self.prior));
            }
        }
        let max_d = CLASSIC_TOTAL_JSN.saturating_sub(self.a_jsn).min(2) as usize;
        let mut masked = [0.0f64; 3];
        let mut total = 0.0;
        for d in 0..=max_d {
            masked[d] = self.prior[d];
            total += masked[d];
        }
        if total <= 1e-12 {
            return Err(format!(
                "prior {:?} has zero mass on feasible d_jsn <= {max_d} (a_jsn={})",
                self.prior, self.a_jsn
            ));
        }
        let inv = 1.0 / total;
        Ok([masked[0] * inv, masked[1] * inv, masked[2] * inv])
    }
}

/// Converts `coach::opponent_radar` probabilities `(jsn_prob, two_plus_jsn)` into an exact
/// Classic 2P prior `[P(d_jsn=0), P(d_jsn=1), P(d_jsn=2)]` respecting `a_jsn + d_jsn <= 3`.
///
/// Explicitly zeroes `p1 = 0.0, p2 = 0.0` when `a_jsn >= 3`, and `p2 = 0.0` when `a_jsn >= 2`.
pub fn prior_from_opponent_radar(jsn_prob: f32, two_plus_jsn: f32, a_jsn: u8) -> [f64; 3] {
    prior_from_probs_f64(jsn_prob as f64, two_plus_jsn as f64, a_jsn)
}

fn prior_from_probs_f64(jsn_prob: f64, two_plus_jsn: f64, a_jsn: u8) -> [f64; 3] {
    let p_any = if jsn_prob.is_finite() {
        jsn_prob.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let p0 = (1.0 - p_any).max(0.0);
    let p2 = if a_jsn >= 2 || !two_plus_jsn.is_finite() {
        0.0
    } else {
        two_plus_jsn.clamp(0.0, p_any)
    };
    let p1 = if a_jsn >= 3 {
        0.0
    } else {
        (p_any - p2).max(0.0)
    };
    let total = p0 + p1 + p2;
    if total <= 1e-12 {
        [1.0, 0.0, 0.0]
    } else {
        let inv = 1.0 / total;
        [p0 * inv, p1 * inv, p2 * inv]
    }
}

/// Convenience bridge directly from `coach::OpponentRead`.
pub fn prior_from_read(read: &OpponentRead, a_jsn: u8) -> [f64; 3] {
    prior_from_probs_f64(read.jsn, read.two_plus_jsn, a_jsn)
}

/// Hyperparameters for alternating (Predictive) Discounted CFR.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DcfrConfig {
    pub iterations: usize,
    pub alpha: f64,
    pub beta: f64,
    pub gamma: f64,
    pub predictive: bool,
    pub averaging_delay: usize,
}

impl DcfrConfig {
    /// Standard Predictive DCFR config matching `cfr_subgame_lab.py::solve_dcfr`
    /// (`alpha = 1.5, beta = 0.0, gamma = 2.0, predictive = true`, 20% warmup for `>= 50` iters).
    pub const fn for_iterations(iterations: usize) -> Self {
        let averaging_delay = if iterations >= 50 { iterations / 5 } else { 0 };
        Self {
            iterations,
            alpha: 1.5,
            beta: 0.0,
            gamma: 2.0,
            predictive: true,
            averaging_delay,
        }
    }
}

impl Default for DcfrConfig {
    fn default() -> Self {
        Self::for_iterations(200)
    }
}

// ---------------------------------------------------------------------------
// Stack-Allocated Extensive-Form Zero-Sum Game & Exact Best Response
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum NodeKind {
    Terminal {
        payoff_p0: f64,
    },
    Chance {
        num_children: u8,
        children: [u8; MAX_ACTIONS],
        probs: [f64; MAX_ACTIONS],
    },
    Decision {
        player: u8,
        infoset: u8,
        num_children: u8,
        children: [u8; MAX_ACTIONS],
    },
}

#[derive(Clone, Copy, Debug)]
struct InfoSetMeta {
    key: &'static str,
    player: u8,
    num_actions: u8,
    actions: [&'static str; MAX_ACTIONS],
    num_nodes: u8,
    nodes: [u8; MAX_NODES_PER_INFOSET],
}

impl InfoSetMeta {
    const EMPTY: Self = Self {
        key: "",
        player: 0,
        num_actions: 0,
        actions: [""; MAX_ACTIONS],
        num_nodes: 0,
        nodes: [0; MAX_NODES_PER_INFOSET],
    };
}

/// Exact best-response exploitability breakdown for a strategy profile.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExploitabilityReport {
    pub game_value_p0: f64,
    pub br_value_p0: f64,
    pub br_value_p1: f64,
    pub attacker_regret: f64,
    pub defender_regret: f64,
    pub nash_conv: f64,
    pub exploitability: f64,
}

/// Stack-allocated per-infoset equilibrium strategy.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InfoSetStrategy {
    pub key: &'static str,
    pub player: u8,
    pub num_actions: u8,
    pub actions: [&'static str; MAX_ACTIONS],
    pub probs: [f64; MAX_ACTIONS],
}

impl InfoSetStrategy {
    const EMPTY: Self = Self {
        key: "",
        player: 0,
        num_actions: 0,
        actions: [""; MAX_ACTIONS],
        probs: [0.0; MAX_ACTIONS],
    };

    #[inline]
    pub fn action_probs(&self) -> &[f64] {
        &self.probs[..self.num_actions as usize]
    }
}

/// Stack-allocated equilibrium solution returned by `solve_dcfr`.
#[derive(Clone, Copy, Debug)]
pub struct SubgameSolution {
    /// Canonical root action probabilities `[FireBombNow, FireBaitFirst, Hold]`
    /// (when `has_bait == false`, `root_strategy[1] == 0.0`).
    pub root_strategy: [f64; MAX_ACTIONS],
    /// Exact expected payoff to Player 0 (Attacker win probability) under the equilibrium profile.
    pub root_ev: f64,
    pub br_value_p0: f64,
    pub br_value_p1: f64,
    pub nash_conv: f64,
    pub exploitability: f64,
    pub iterations: usize,
    pub num_nodes: usize,
    pub num_terminals: usize,
    pub num_infosets: usize,
    pub infosets: [InfoSetStrategy; MAX_SUBGAME_INFOSETS],
}

impl SubgameSolution {
    /// Returns the slice of active infosets in tree-construction order.
    #[inline]
    pub fn active_infosets(&self) -> &[InfoSetStrategy] {
        &self.infosets[..self.num_infosets]
    }

    /// Returns the probability vector for infoset `key`.
    pub fn strategy(&self, key: &str) -> Option<&[f64]> {
        self.active_infosets()
            .iter()
            .find(|info| info.key == key)
            .map(|info| info.action_probs())
    }

    /// Returns the probability of named `action` in infoset `key`.
    pub fn prob(&self, key: &str, action: &str) -> Option<f64> {
        let info = self.active_infosets().iter().find(|info| info.key == key)?;
        let n = info.num_actions as usize;
        let idx = info.actions[..n].iter().position(|&a| a == action)?;
        Some(info.probs[idx])
    }

    /// Returns the probability of action index `action_idx` in infoset `key`.
    pub fn prob_at(&self, key: &str, action_idx: usize) -> Option<f64> {
        let strat = self.strategy(key)?;
        strat.get(action_idx).copied()
    }

    /// Extracts the fixed strategy matrix `[infoset][action]` for `compute_exploitability`.
    pub fn strategy_matrix(&self) -> [[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS] {
        let mut out = [[0.0; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS];
        for i in 0..self.num_infosets {
            out[i] = self.infosets[i].probs;
        }
        out
    }
}

/// Fixed-capacity, stack-allocated 2-player zero-sum extensive-form game with perfect recall.
#[derive(Clone, Copy, Debug)]
pub struct ExtensiveGame {
    nodes: [NodeKind; MAX_SUBGAME_NODES],
    num_nodes: usize,
    num_terminals: usize,
    infosets: [InfoSetMeta; MAX_SUBGAME_INFOSETS],
    num_infosets: usize,
    root: usize,
}

impl Default for ExtensiveGame {
    fn default() -> Self {
        Self::new()
    }
}

impl ExtensiveGame {
    pub const fn new() -> Self {
        Self {
            nodes: [NodeKind::Terminal { payoff_p0: 0.0 }; MAX_SUBGAME_NODES],
            num_nodes: 0,
            num_terminals: 0,
            infosets: [InfoSetMeta::EMPTY; MAX_SUBGAME_INFOSETS],
            num_infosets: 0,
            root: 0,
        }
    }

    #[inline]
    pub const fn num_nodes(&self) -> usize {
        self.num_nodes
    }

    #[inline]
    pub const fn num_terminals(&self) -> usize {
        self.num_terminals
    }

    #[inline]
    pub const fn num_infosets(&self) -> usize {
        self.num_infosets
    }

    #[inline]
    pub fn set_root(&mut self, root: usize) {
        debug_assert!(root < self.num_nodes);
        self.root = root;
    }

    pub fn add_terminal(&mut self, payoff_p0: f64) -> usize {
        assert!(self.num_nodes < MAX_SUBGAME_NODES, "ExtensiveGame node capacity exceeded");
        let id = self.num_nodes;
        self.nodes[id] = NodeKind::Terminal { payoff_p0 };
        self.num_nodes += 1;
        self.num_terminals += 1;
        id
    }

    pub fn add_chance(&mut self, children: &[usize], probs: &[f64]) -> usize {
        assert!(self.num_nodes < MAX_SUBGAME_NODES, "ExtensiveGame node capacity exceeded");
        assert!(
            !children.is_empty() && children.len() == probs.len() && children.len() <= MAX_ACTIONS,
            "ChanceNode requires 1..=MAX_ACTIONS matching children and probs"
        );
        let mut total = 0.0;
        for &p in probs {
            assert!(p >= 0.0 && p.is_finite(), "ChanceNode prob must be non-negative finite");
            total += p;
        }
        let id = self.num_nodes;
        let mut child_arr = [0u8; MAX_ACTIONS];
        let mut prob_arr = [0.0f64; MAX_ACTIONS];
        let n = children.len();
        if total > 0.0 {
            let inv = 1.0 / total;
            for i in 0..n {
                assert!(children[i] < id, "ChanceNode child must be added before parent");
                child_arr[i] = children[i] as u8;
                prob_arr[i] = probs[i] * inv;
            }
        } else {
            let u = 1.0 / (n as f64);
            for i in 0..n {
                assert!(children[i] < id, "ChanceNode child must be added before parent");
                child_arr[i] = children[i] as u8;
                prob_arr[i] = u;
            }
        }
        self.nodes[id] = NodeKind::Chance {
            num_children: n as u8,
            children: child_arr,
            probs: prob_arr,
        };
        self.num_nodes += 1;
        id
    }

    pub fn add_decision(
        &mut self,
        player: u8,
        key: &'static str,
        actions: &[&'static str],
        children: &[usize],
    ) -> usize {
        assert!(player <= 1, "Player must be 0 or 1");
        assert!(self.num_nodes < MAX_SUBGAME_NODES, "ExtensiveGame node capacity exceeded");
        assert!(
            !actions.is_empty() && actions.len() == children.len() && actions.len() <= MAX_ACTIONS,
            "DecisionNode requires 1..=MAX_ACTIONS matching actions and children"
        );
        let n = actions.len();

        let infoset_id = match self.find_infoset(key) {
            Some(existing) => {
                let meta = &self.infosets[existing];
                assert_eq!(meta.player, player, "Infoset {key:?} player mismatch");
                assert_eq!(meta.num_actions as usize, n, "Infoset {key:?} action count mismatch");
                for a in 0..n {
                    assert_eq!(meta.actions[a], actions[a], "Infoset {key:?} action mismatch");
                }
                existing
            }
            None => {
                assert!(
                    self.num_infosets < MAX_SUBGAME_INFOSETS,
                    "ExtensiveGame infoset capacity ({MAX_SUBGAME_INFOSETS}) exceeded"
                );
                let id = self.num_infosets;
                let mut act_arr = [""; MAX_ACTIONS];
                act_arr[..n].copy_from_slice(actions);
                self.infosets[id] = InfoSetMeta {
                    key,
                    player,
                    num_actions: n as u8,
                    actions: act_arr,
                    num_nodes: 0,
                    nodes: [0; MAX_NODES_PER_INFOSET],
                };
                self.num_infosets += 1;
                id
            }
        };

        let node_id = self.num_nodes;
        let mut child_arr = [0u8; MAX_ACTIONS];
        for i in 0..n {
            assert!(children[i] < node_id, "DecisionNode child must be added before parent");
            child_arr[i] = children[i] as u8;
        }
        self.nodes[node_id] = NodeKind::Decision {
            player,
            infoset: infoset_id as u8,
            num_children: n as u8,
            children: child_arr,
        };
        self.num_nodes += 1;

        let meta = &mut self.infosets[infoset_id];
        assert!(
            (meta.num_nodes as usize) < MAX_NODES_PER_INFOSET,
            "Infoset {key:?} exceeded MAX_NODES_PER_INFOSET"
        );
        meta.nodes[meta.num_nodes as usize] = node_id as u8;
        meta.num_nodes += 1;
        node_id
    }

    pub fn find_infoset(&self, key: &str) -> Option<usize> {
        (0..self.num_infosets).find(|&i| self.infosets[i].key == key)
    }

    pub fn infoset_key(&self, infoset: usize) -> &'static str {
        self.infosets[infoset].key
    }

    pub fn infoset_player(&self, infoset: usize) -> u8 {
        self.infosets[infoset].player
    }

    pub fn infoset_actions(&self, infoset: usize) -> &[&'static str] {
        let meta = &self.infosets[infoset];
        &meta.actions[..meta.num_actions as usize]
    }

    /// Evaluates the exact expected payoff to Player 0 under `strategies`.
    pub fn evaluate_profile(&self, strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS]) -> f64 {
        self.eval_rec(self.root, strategies)
    }

    fn eval_rec(
        &self,
        node_id: usize,
        strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS],
    ) -> f64 {
        match self.nodes[node_id] {
            NodeKind::Terminal { payoff_p0 } => payoff_p0,
            NodeKind::Chance {
                num_children,
                children,
                probs,
            } => {
                let mut sum = 0.0;
                for i in 0..num_children as usize {
                    sum += probs[i] * self.eval_rec(children[i] as usize, strategies);
                }
                sum
            }
            NodeKind::Decision {
                infoset,
                num_children,
                children,
                ..
            } => {
                let strat = &strategies[infoset as usize];
                let mut sum = 0.0;
                for i in 0..num_children as usize {
                    sum += strat[i] * self.eval_rec(children[i] as usize, strategies);
                }
                sum
            }
        }
    }

    /// Verifies perfect recall: every history in an infoset shares the same player action history.
    pub fn validate_perfect_recall(&self) -> Result<(), String> {
        const MAX_HIST: usize = 8;
        #[derive(Clone, Copy, PartialEq, Eq, Debug)]
        struct Hist {
            len: usize,
            steps: [(u8, u8); MAX_HIST],
        }
        impl Hist {
            const EMPTY: Self = Self {
                len: 0,
                steps: [(0, 0); MAX_HIST],
            };
            fn push(mut self, info: u8, act: u8) -> Self {
                assert!(self.len < MAX_HIST);
                self.steps[self.len] = (info, act);
                self.len += 1;
                self
            }
        }

        let mut recorded = [None; MAX_SUBGAME_INFOSETS];
        fn walk(
            g: &ExtensiveGame,
            node_id: usize,
            p0_hist: Hist,
            p1_hist: Hist,
            recorded: &mut [Option<Hist>; MAX_SUBGAME_INFOSETS],
        ) -> Result<(), String> {
            match g.nodes[node_id] {
                NodeKind::Terminal { .. } => Ok(()),
                NodeKind::Chance {
                    num_children,
                    children,
                    ..
                } => {
                    for i in 0..num_children as usize {
                        walk(g, children[i] as usize, p0_hist, p1_hist, recorded)?;
                    }
                    Ok(())
                }
                NodeKind::Decision {
                    player,
                    infoset,
                    num_children,
                    children,
                } => {
                    let own = if player == 0 { p0_hist } else { p1_hist };
                    let info_idx = infoset as usize;
                    match recorded[info_idx] {
                        None => recorded[info_idx] = Some(own),
                        Some(prev) if prev != own => {
                            return Err(format!(
                                "Perfect recall violated at infoset {:?}: {:?} vs {:?}",
                                g.infosets[info_idx].key, prev, own
                            ));
                        }
                        Some(_) => {}
                    }
                    for a in 0..num_children as usize {
                        let c = children[a] as usize;
                        if player == 0 {
                            walk(g, c, p0_hist.push(infoset, a as u8), p1_hist, recorded)?;
                        } else {
                            walk(g, c, p0_hist, p1_hist.push(infoset, a as u8), recorded)?;
                        }
                    }
                    Ok(())
                }
            }
        }

        walk(self, self.root, Hist::EMPTY, Hist::EMPTY, &mut recorded)
    }

    /// Computes exact imperfect-information Best Response value for `br_player` (`0` or `1`)
    /// with zero heap allocations.
    pub fn best_response_value(
        &self,
        br_player: u8,
        strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS],
    ) -> f64 {
        let n_info = self.num_infosets;

        // 1. Opponent + chance reach probabilities pi_{-i}(h) for every node h.
        let mut opp_reach = [0.0f64; MAX_SUBGAME_NODES];
        self.compute_opp_reach(self.root, br_player, 1.0, strategies, &mut opp_reach);

        // 2. Build infoset dependency DAG for br_player (I -> J if J descends from I).
        let mut deps = [[false; MAX_SUBGAME_INFOSETS]; MAX_SUBGAME_INFOSETS];
        let mut indeg = [0u8; MAX_SUBGAME_INFOSETS];
        for i in 0..n_info {
            let meta = &self.infosets[i];
            if meta.player != br_player {
                continue;
            }
            let mut seen = [false; MAX_SUBGAME_INFOSETS];
            for h_idx in 0..meta.num_nodes as usize {
                let h = meta.nodes[h_idx] as usize;
                if let NodeKind::Decision {
                    num_children,
                    children,
                    ..
                } = self.nodes[h]
                {
                    for c_idx in 0..num_children as usize {
                        self.collect_descendants(children[c_idx] as usize, br_player, &mut seen);
                    }
                }
            }
            for j in 0..n_info {
                if seen[j] && j != i {
                    deps[i][j] = true;
                    indeg[j] += 1;
                }
            }
        }

        // Kahn's topological order: parents first, then reverse for bottom-up DP.
        let mut queue = [0usize; MAX_SUBGAME_INFOSETS];
        let mut q_len = 0usize;
        for i in 0..n_info {
            if self.infosets[i].player == br_player && indeg[i] == 0 {
                queue[q_len] = i;
                q_len += 1;
            }
        }
        let mut topo = [0usize; MAX_SUBGAME_INFOSETS];
        let mut topo_len = 0usize;
        while q_len > 0 {
            q_len -= 1;
            let u = queue[q_len];
            topo[topo_len] = u;
            topo_len += 1;
            for v in 0..n_info {
                if deps[u][v] {
                    indeg[v] -= 1;
                    if indeg[v] == 0 {
                        queue[q_len] = v;
                        q_len += 1;
                    }
                }
            }
        }

        // 3. Select exact BR action for each br_player infoset bottom-up.
        let mut br_action = [0usize; MAX_SUBGAME_INFOSETS];
        let mut memo_val = [0.0f64; MAX_SUBGAME_NODES];
        let mut memo_set = [false; MAX_SUBGAME_NODES];

        for t_idx in (0..topo_len).rev() {
            let info_id = topo[t_idx];
            let meta = &self.infosets[info_id];
            let num_a = meta.num_actions as usize;
            let mut action_q = [0.0f64; MAX_ACTIONS];
            for h_idx in 0..meta.num_nodes as usize {
                let h = meta.nodes[h_idx] as usize;
                let w = opp_reach[h];
                if let NodeKind::Decision {
                    num_children,
                    children,
                    ..
                } = self.nodes[h]
                {
                    for a in 0..num_children as usize {
                        let v = self.eval_with_br(
                            children[a] as usize,
                            br_player,
                            strategies,
                            &br_action,
                            &mut memo_val,
                            &mut memo_set,
                        );
                        action_q[a] += w * v;
                    }
                }
            }
            let mut best_a = 0usize;
            let mut best_q = f64::NEG_INFINITY;
            for a in 0..num_a {
                if action_q[a] > best_q {
                    best_q = action_q[a];
                    best_a = a;
                }
            }
            br_action[info_id] = best_a;
            for h_idx in 0..meta.num_nodes as usize {
                let h = meta.nodes[h_idx] as usize;
                if let NodeKind::Decision { children, .. } = self.nodes[h] {
                    let v = self.eval_with_br(
                        children[best_a] as usize,
                        br_player,
                        strategies,
                        &br_action,
                        &mut memo_val,
                        &mut memo_set,
                    );
                    memo_val[h] = v;
                    memo_set[h] = true;
                }
            }
        }

        // 4. Exact top-down evaluation of the resulting pure BR strategy.
        let mut final_val = [0.0f64; MAX_SUBGAME_NODES];
        let mut final_set = [false; MAX_SUBGAME_NODES];
        self.eval_with_br(
            self.root,
            br_player,
            strategies,
            &br_action,
            &mut final_val,
            &mut final_set,
        )
    }

    fn compute_opp_reach(
        &self,
        node_id: usize,
        br_player: u8,
        reach: f64,
        strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS],
        out: &mut [f64; MAX_SUBGAME_NODES],
    ) {
        out[node_id] += reach;
        match self.nodes[node_id] {
            NodeKind::Terminal { .. } => {}
            NodeKind::Chance {
                num_children,
                children,
                probs,
            } => {
                for i in 0..num_children as usize {
                    self.compute_opp_reach(
                        children[i] as usize,
                        br_player,
                        reach * probs[i],
                        strategies,
                        out,
                    );
                }
            }
            NodeKind::Decision {
                player,
                infoset,
                num_children,
                children,
            } => {
                if player == br_player {
                    for i in 0..num_children as usize {
                        self.compute_opp_reach(
                            children[i] as usize,
                            br_player,
                            reach,
                            strategies,
                            out,
                        );
                    }
                } else {
                    let strat = &strategies[infoset as usize];
                    for i in 0..num_children as usize {
                        self.compute_opp_reach(
                            children[i] as usize,
                            br_player,
                            reach * strat[i],
                            strategies,
                            out,
                        );
                    }
                }
            }
        }
    }

    fn collect_descendants(
        &self,
        node_id: usize,
        player: u8,
        seen: &mut [bool; MAX_SUBGAME_INFOSETS],
    ) {
        match self.nodes[node_id] {
            NodeKind::Terminal { .. } => {}
            NodeKind::Chance {
                num_children,
                children,
                ..
            } => {
                for i in 0..num_children as usize {
                    self.collect_descendants(children[i] as usize, player, seen);
                }
            }
            NodeKind::Decision {
                player: p,
                infoset,
                num_children,
                children,
            } => {
                if p == player {
                    seen[infoset as usize] = true;
                }
                for i in 0..num_children as usize {
                    self.collect_descendants(children[i] as usize, player, seen);
                }
            }
        }
    }

    fn eval_with_br(
        &self,
        node_id: usize,
        br_player: u8,
        strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS],
        br_action: &[usize; MAX_SUBGAME_INFOSETS],
        memo_val: &mut [f64; MAX_SUBGAME_NODES],
        memo_set: &mut [bool; MAX_SUBGAME_NODES],
    ) -> f64 {
        if memo_set[node_id] {
            return memo_val[node_id];
        }
        let v = match self.nodes[node_id] {
            NodeKind::Terminal { payoff_p0 } => {
                if br_player == 0 {
                    payoff_p0
                } else {
                    -payoff_p0
                }
            }
            NodeKind::Chance {
                num_children,
                children,
                probs,
            } => {
                let mut sum = 0.0;
                for i in 0..num_children as usize {
                    sum += probs[i]
                        * self.eval_with_br(
                            children[i] as usize,
                            br_player,
                            strategies,
                            br_action,
                            memo_val,
                            memo_set,
                        );
                }
                sum
            }
            NodeKind::Decision {
                player,
                infoset,
                num_children,
                children,
            } => {
                let info = infoset as usize;
                if player == br_player {
                    self.eval_with_br(
                        children[br_action[info]] as usize,
                        br_player,
                        strategies,
                        br_action,
                        memo_val,
                        memo_set,
                    )
                } else {
                    let strat = &strategies[info];
                    let mut sum = 0.0;
                    for i in 0..num_children as usize {
                        sum += strat[i]
                            * self.eval_with_br(
                                children[i] as usize,
                                br_player,
                                strategies,
                                br_action,
                                memo_val,
                                memo_set,
                            );
                    }
                    sum
                }
            }
        };
        memo_val[node_id] = v;
        memo_set[node_id] = true;
        v
    }

    /// Computes exact exploitability `= (BR_0 + BR_1) / 2` (`0.0` at Nash equilibrium).
    pub fn compute_exploitability(
        &self,
        strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS],
    ) -> ExploitabilityReport {
        let game_val = self.evaluate_profile(strategies);
        let br0 = self.best_response_value(0, strategies);
        let br1 = self.best_response_value(1, strategies);
        let attacker_regret = (br0 - game_val).max(0.0);
        let defender_regret = (br1 + game_val).max(0.0);
        let nash_conv = (br0 + br1).max(0.0);
        let exploitability = 0.5 * nash_conv;
        ExploitabilityReport {
            game_value_p0: game_val,
            br_value_p0: br0,
            br_value_p1: br1,
            attacker_regret,
            defender_regret,
            nash_conv,
            exploitability,
        }
    }

    /// Runs alternating (Predictive) Discounted CFR with zero heap allocations.
    pub fn solve_dcfr(&self, cfg: DcfrConfig) -> SubgameSolution {
        solve_dcfr(self, cfg)
    }
}

// ---------------------------------------------------------------------------
// Zero-Allocation Predictive DCFR Solver
// ---------------------------------------------------------------------------

#[inline]
fn regret_match(regrets: &[f64; MAX_ACTIONS], num_actions: usize, out: &mut [f64; MAX_ACTIONS]) {
    let mut total = 0.0;
    for &r in &regrets[..num_actions] {
        if r > 0.0 {
            total += r;
        }
    }
    if total > 1e-15 {
        let inv = 1.0 / total;
        for a in 0..num_actions {
            out[a] = if regrets[a] > 0.0 { regrets[a] * inv } else { 0.0 };
        }
    } else {
        let u = 1.0 / (num_actions.max(1) as f64);
        for a in 0..num_actions {
            out[a] = u;
        }
    }
}

#[inline]
fn fast_pow(base: f64, exp: f64) -> f64 {
    if exp == 0.0 {
        1.0
    } else if exp == 1.0 {
        base
    } else if exp == 1.5 {
        base * base.sqrt()
    } else if exp == 2.0 {
        base * base
    } else {
        base.powf(exp)
    }
}

/// Solves `game` using alternating (Predictive) Discounted CFR with zero heap allocations.
///
/// Uses flat two-pass topological traversal (zero recursion) over stack arrays, matching
/// `python/suphx/cfr_subgame_lab.py::solve_dcfr` identically.
pub fn solve_dcfr(game: &ExtensiveGame, cfg: DcfrConfig) -> SubgameSolution {
    assert!(cfg.iterations >= 1, "iterations must be >= 1");
    assert!(
        cfg.averaging_delay < cfg.iterations,
        "averaging_delay must be < iterations"
    );

    let n_info = game.num_infosets;
    let root = game.root;
    let mut regret_sum = [[0.0f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS];
    let mut strategy_sum = [[0.0f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS];
    let mut current_strat = [[0.0f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS];
    let mut iter_regret = [[0.0f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS];
    let mut iter_reach_me = [0.0f64; MAX_SUBGAME_INFOSETS];
    let mut iter_visited = [false; MAX_SUBGAME_INFOSETS];

    let mut reach_me = [0.0f64; MAX_SUBGAME_NODES];
    let mut reach_opp = [0.0f64; MAX_SUBGAME_NODES];
    let mut node_val = [0.0f64; MAX_SUBGAME_NODES];
    let mut active = [false; MAX_SUBGAME_NODES];

    for i in 0..n_info {
        let n = game.infosets[i].num_actions as usize;
        let u = 1.0 / (n.max(1) as f64);
        for a in 0..n {
            current_strat[i][a] = u;
        }
    }

    let neg_inf_beta = cfg.beta.is_infinite() && cfg.beta.is_sign_negative();

    for t in 1..=cfg.iterations {
        let tf = t as f64;
        let strat_weight = if t > cfg.averaging_delay {
            fast_pow((t - cfg.averaging_delay) as f64, cfg.gamma)
        } else {
            0.0
        };
        let t_alpha = fast_pow(tf, cfg.alpha);
        let pos_disc = t_alpha / (t_alpha + 1.0);
        let neg_disc = if neg_inf_beta {
            0.0
        } else {
            let t_beta = fast_pow(tf, cfg.beta);
            t_beta / (t_beta + 1.0)
        };

        for update_player in 0u8..=1u8 {
            for i in 0..n_info {
                if game.infosets[i].player == update_player {
                    iter_regret[i] = [0.0; MAX_ACTIONS];
                    iter_reach_me[i] = 0.0;
                    iter_visited[i] = false;
                }
            }

            // Pass 1: top-down reach propagation (every child has index < parent).
            active[..=root].fill(false);
            active[root] = true;
            reach_me[root] = 1.0;
            reach_opp[root] = 1.0;
            for node_id in (0..=root).rev() {
                if !active[node_id] {
                    continue;
                }
                let rm = reach_me[node_id];
                let ro = reach_opp[node_id];
                match game.nodes[node_id] {
                    NodeKind::Terminal { .. } => {}
                    NodeKind::Chance {
                        num_children,
                        children,
                        probs,
                    } => {
                        for i in 0..num_children as usize {
                            let c = children[i] as usize;
                            active[c] = true;
                            reach_me[c] = rm;
                            reach_opp[c] = ro * probs[i];
                        }
                    }
                    NodeKind::Decision {
                        player,
                        infoset,
                        num_children,
                        children,
                    } => {
                        let strat = &current_strat[infoset as usize];
                        if player == update_player {
                            for i in 0..num_children as usize {
                                let c = children[i] as usize;
                                active[c] = true;
                                reach_me[c] = rm * strat[i];
                                reach_opp[c] = ro;
                            }
                        } else {
                            for i in 0..num_children as usize {
                                let c = children[i] as usize;
                                active[c] = true;
                                reach_me[c] = rm;
                                reach_opp[c] = ro * strat[i];
                            }
                        }
                    }
                }
            }

            // Pass 2: bottom-up counterfactual value & immediate regret accumulation.
            for node_id in 0..=root {
                if !active[node_id] {
                    continue;
                }
                match game.nodes[node_id] {
                    NodeKind::Terminal { payoff_p0 } => {
                        node_val[node_id] = if update_player == 0 {
                            payoff_p0
                        } else {
                            -payoff_p0
                        };
                    }
                    NodeKind::Chance {
                        num_children,
                        children,
                        probs,
                    } => {
                        let mut val = 0.0;
                        for i in 0..num_children as usize {
                            val += probs[i] * node_val[children[i] as usize];
                        }
                        node_val[node_id] = val;
                    }
                    NodeKind::Decision {
                        player,
                        infoset,
                        num_children,
                        children,
                    } => {
                        let info = infoset as usize;
                        let strat = &current_strat[info];
                        let n = num_children as usize;
                        let mut val = 0.0;
                        for a in 0..n {
                            val += strat[a] * node_val[children[a] as usize];
                        }
                        node_val[node_id] = val;
                        if player == update_player {
                            let ro = reach_opp[node_id];
                            let reg = &mut iter_regret[info];
                            for a in 0..n {
                                reg[a] += ro * (node_val[children[a] as usize] - val);
                            }
                            if !iter_visited[info] {
                                iter_visited[info] = true;
                                iter_reach_me[info] = reach_me[node_id];
                            }
                        }
                    }
                }
            }

            // Discount regrets, accumulate weighted average strategy, and refresh current_strat.
            for i in 0..n_info {
                if game.infosets[i].player != update_player {
                    continue;
                }
                let n = game.infosets[i].num_actions as usize;
                let visited = iter_visited[i];
                let reach = iter_reach_me[i];
                let mut pred = [0.0f64; MAX_ACTIONS];
                for a in 0..n {
                    let r_it = iter_regret[i][a];
                    let updated = regret_sum[i][a] + r_it;
                    let disc = if updated > 0.0 {
                        updated * pos_disc
                    } else {
                        updated * neg_disc
                    };
                    regret_sum[i][a] = disc;
                    pred[a] = if cfg.predictive { disc + r_it } else { disc };
                    if visited && strat_weight > 0.0 {
                        strategy_sum[i][a] += strat_weight * reach * current_strat[i][a];
                    }
                }
                regret_match(&pred, n, &mut current_strat[i]);
            }
        }
    }

    // Normalize average strategies into fixed stack matrix.
    let mut avg_strats = [[0.0f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS];
    let mut infosets = [InfoSetStrategy::EMPTY; MAX_SUBGAME_INFOSETS];
    for i in 0..n_info {
        let meta = &game.infosets[i];
        let n = meta.num_actions as usize;
        let mut total = 0.0;
        for a in 0..n {
            total += strategy_sum[i][a];
        }
        if total > 1e-15 {
            let inv = 1.0 / total;
            for a in 0..n {
                avg_strats[i][a] = strategy_sum[i][a] * inv;
            }
        } else {
            let u = 1.0 / (n.max(1) as f64);
            for a in 0..n {
                avg_strats[i][a] = u;
            }
        }
        infosets[i] = InfoSetStrategy {
            key: meta.key,
            player: meta.player,
            num_actions: meta.num_actions,
            actions: meta.actions,
            probs: avg_strats[i],
        };
    }

    let rep = game.compute_exploitability(&avg_strats);

    // Extract canonical `[FireBombNow, FireBaitFirst, Hold]` root strategy when present.
    let root_strategy = if let Some(root_info) = game.find_infoset("A:root") {
        let meta = &game.infosets[root_info];
        let s = avg_strats[root_info];
        if meta.num_actions == 2 && meta.actions[1] == "Hold" {
            [s[0], 0.0, s[1]]
        } else {
            s
        }
    } else if let NodeKind::Decision { infoset, .. } = game.nodes[game.root] {
        avg_strats[infoset as usize]
    } else {
        [0.0; MAX_ACTIONS]
    };

    SubgameSolution {
        root_strategy,
        root_ev: rep.game_value_p0,
        br_value_p0: rep.br_value_p0,
        br_value_p1: rep.br_value_p1,
        nash_conv: rep.nash_conv,
        exploitability: rep.exploitability,
        iterations: cfg.iterations,
        num_nodes: game.num_nodes,
        num_terminals: game.num_terminals,
        num_infosets: n_info,
        infosets,
    }
}

// ---------------------------------------------------------------------------
// Classic 2P JSN / Deal-Breaker / Bait Extensive-Form Subgame
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BombBranchCtx {
    BombImm,
    BaitAccBomb,
    BaitJsnBomb,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PostBaitTag {
    Accepted,
    Jsned,
}

fn defender_bomb_key(d_orig: u8, ctx: BombBranchCtx, round_idx: u8) -> &'static str {
    match (d_orig, ctx, round_idx) {
        (1, BombBranchCtx::BombImm, 1) => "D1:bomb_imm:r1",
        (2, BombBranchCtx::BombImm, 1) => "D2:bomb_imm:r1",
        (2, BombBranchCtx::BombImm, 2) => "D2:bomb_imm:r2",
        (1, BombBranchCtx::BaitAccBomb, 1) => "D1:bait_acc_bomb:r1",
        (2, BombBranchCtx::BaitAccBomb, 1) => "D2:bait_acc_bomb:r1",
        (2, BombBranchCtx::BaitAccBomb, 2) => "D2:bait_acc_bomb:r2",
        (1, BombBranchCtx::BaitJsnBomb, 1) => "D1:bait_jsn_bomb:r1",
        (2, BombBranchCtx::BaitJsnBomb, 1) => "D2:bait_jsn_bomb:r1",
        (2, BombBranchCtx::BaitJsnBomb, 2) => "D2:bait_jsn_bomb:r2",
        _ => unreachable!("invalid Classic 2P defender bomb infoset key"),
    }
}

fn attacker_counter_key(ctx: BombBranchCtx, counter_idx: u8) -> &'static str {
    match (ctx, counter_idx) {
        (BombBranchCtx::BombImm, 1) => "A:bomb_imm:c1",
        (BombBranchCtx::BombImm, 2) => "A:bomb_imm:c2",
        (BombBranchCtx::BaitAccBomb, 1) => "A:bait_acc_bomb:c1",
        (BombBranchCtx::BaitAccBomb, 2) => "A:bait_acc_bomb:c2",
        (BombBranchCtx::BaitJsnBomb, 1) => "A:bait_jsn_bomb:c1",
        (BombBranchCtx::BaitJsnBomb, 2) => "A:bait_jsn_bomb:c2",
        _ => unreachable!("invalid Classic 2P attacker counter infoset key"),
    }
}

fn defender_bait_key(d_orig: u8) -> &'static str {
    match d_orig {
        1 => "D1:bait:r1",
        2 => "D2:bait:r1",
        _ => unreachable!("invalid Classic 2P defender bait infoset key"),
    }
}

fn attacker_post_bait_key(tag: PostBaitTag) -> &'static str {
    match tag {
        PostBaitTag::Accepted => "A:post_bait:accepted",
        PostBaitTag::Jsned => "A:post_bait:jsned",
    }
}

/// Stack-allocated Classic 2P JSN / Deal-Breaker / Bait subgame.
#[derive(Clone, Copy, Debug)]
pub struct ClassicJsnSubgame {
    pub config: SubgameConfig,
    pub effective_prior: [f64; 3],
    pub game: ExtensiveGame,
    unique_outcomes: [BoardOutcome; MAX_UNIQUE_BOARD_LEAVES],
    num_unique_outcomes: usize,
    terminal_leaves: [TerminalLeaf; MAX_TERMINAL_LEAVES],
    leaf_values: [f64; MAX_TERMINAL_LEAVES],
    num_terminal_leaves: usize,
}

impl ClassicJsnSubgame {
    /// Builds a Classic 2P subgame by enumerating reachable leaves and evaluating each
    /// `(BoardOutcome, d_jsn_orig)` via `leaf_eval`.
    pub fn from_leaf_fn<F>(config: SubgameConfig, mut leaf_eval: F) -> Result<Self, String>
    where
        F: FnMut(BoardOutcome, u8) -> f64,
    {
        let effective_prior = config.effective_prior()?;
        let (unique_outcomes, num_unique_outcomes, terminal_leaves, num_terminal_leaves) =
            enumerate_leaves(config, effective_prior);

        let mut leaf_values = [0.0f64; MAX_TERMINAL_LEAVES];
        for i in 0..num_terminal_leaves {
            let leaf = terminal_leaves[i];
            let v = leaf_eval(leaf.outcome, leaf.d_jsn_orig);
            if !v.is_finite() {
                return Err(format!(
                    "leaf_eval returned non-finite value {v} for ({:?}, d_jsn={})",
                    leaf.outcome, leaf.d_jsn_orig
                ));
            }
            leaf_values[i] = v;
        }

        let game = build_extensive_game(
            config,
            effective_prior,
            &terminal_leaves[..num_terminal_leaves],
            &leaf_values[..num_terminal_leaves],
        );

        Ok(Self {
            config,
            effective_prior,
            game,
            unique_outcomes,
            num_unique_outcomes,
            terminal_leaves,
            leaf_values,
            num_terminal_leaves,
        })
    }

    /// Builds a Classic 2P subgame from batched public board win probabilities (e.g. from one
    /// single `SuphxNet::win_probs` call over `build_board_outcomes`) plus an optional residual
    /// penalty per unspent Defender JSN (`d_jsn_rem_penalty`, e.g. `0.0` for pure public leaf WPs).
    pub fn from_board_values(
        config: SubgameConfig,
        outcomes: &[BoardOutcome],
        board_wps: &[f64],
        d_jsn_rem_penalty: f64,
    ) -> Result<Self, String> {
        if outcomes.len() != board_wps.len() {
            return Err(format!(
                "outcomes len ({}) != board_wps len ({})",
                outcomes.len(),
                board_wps.len()
            ));
        }
        if !d_jsn_rem_penalty.is_finite() {
            return Err(format!(
                "d_jsn_rem_penalty must be finite, got {d_jsn_rem_penalty}"
            ));
        }
        if let Some((idx, &wp)) = board_wps.iter().enumerate().find(|(_, wp)| !wp.is_finite()) {
            return Err(format!("board_wps[{idx}] must be finite, got {wp}"));
        }
        let effective_prior = config.effective_prior()?;
        let (unique_outcomes, num_unique_outcomes, terminal_leaves, num_terminal_leaves) =
            enumerate_leaves(config, effective_prior);

        let mut leaf_values = [0.0f64; MAX_TERMINAL_LEAVES];
        for i in 0..num_terminal_leaves {
            let leaf = terminal_leaves[i];
            let pos = outcomes
                .iter()
                .position(|&o| o == leaf.outcome)
                .ok_or_else(|| format!("missing BoardOutcome {:?} in board_wps", leaf.outcome))?;
            let wp = board_wps[pos] - (leaf.d_jsn_rem() as f64) * d_jsn_rem_penalty;
            if !wp.is_finite() {
                return Err(format!(
                    "computed leaf value is non-finite ({wp}) for ({:?}, d_jsn={})",
                    leaf.outcome, leaf.d_jsn_orig
                ));
            }
            leaf_values[i] = wp.clamp(0.0, 1.0);
        }

        let game = build_extensive_game(
            config,
            effective_prior,
            &terminal_leaves[..num_terminal_leaves],
            &leaf_values[..num_terminal_leaves],
        );

        Ok(Self {
            config,
            effective_prior,
            game,
            unique_outcomes,
            num_unique_outcomes,
            terminal_leaves,
            leaf_values,
            num_terminal_leaves,
        })
    }

    #[inline]
    pub fn unique_outcomes(&self) -> &[BoardOutcome] {
        &self.unique_outcomes[..self.num_unique_outcomes]
    }

    #[inline]
    pub fn terminal_leaves(&self) -> &[TerminalLeaf] {
        &self.terminal_leaves[..self.num_terminal_leaves]
    }

    #[inline]
    pub fn leaf_values(&self) -> &[f64] {
        &self.leaf_values[..self.num_terminal_leaves]
    }

    #[inline]
    pub fn num_unique_board_leaves(&self) -> usize {
        self.num_unique_outcomes
    }

    #[inline]
    pub fn num_terminal_leaves(&self) -> usize {
        self.num_terminal_leaves
    }

    /// Runs Predictive DCFR (`DcfrConfig::default()` = 200 iters, `alpha=1.5, beta=0.0, gamma=2.0`,
    /// 20% warmup) with zero heap allocations.
    pub fn solve_dcfr(&self, cfg: DcfrConfig) -> SubgameSolution {
        solve_dcfr(&self.game, cfg)
    }

    /// Computes exact exploitability of any strategy matrix on this subgame.
    pub fn compute_exploitability(
        &self,
        strategies: &[[f64; MAX_ACTIONS]; MAX_SUBGAME_INFOSETS],
    ) -> ExploitabilityReport {
        self.game.compute_exploitability(strategies)
    }
}

fn enumerate_leaves(
    config: SubgameConfig,
    effective_prior: [f64; 3],
) -> (
    [BoardOutcome; MAX_UNIQUE_BOARD_LEAVES],
    usize,
    [TerminalLeaf; MAX_TERMINAL_LEAVES],
    usize,
) {
    let empty_outcome = BoardOutcome {
        bait: EffectOutcome::NotPlayed,
        bomb: EffectOutcome::NotPlayed,
        a_jsn_spent: 0,
        d_jsn_spent: 0,
        plays_left_rem: 0,
    };
    let mut outcomes = [empty_outcome; MAX_UNIQUE_BOARD_LEAVES];
    let mut n_outcomes = 0usize;
    let mut leaves = [TerminalLeaf {
        outcome: empty_outcome,
        d_jsn_orig: 0,
    }; MAX_TERMINAL_LEAVES];
    let mut n_leaves = 0usize;

    let mut register = |outcome: BoardOutcome, d_orig: u8| {
        let leaf = TerminalLeaf {
            outcome,
            d_jsn_orig: d_orig,
        };
        if !leaves[..n_leaves].contains(&leaf) {
            assert!(n_leaves < MAX_TERMINAL_LEAVES, "Classic 2P terminal leaf budget exceeded");
            leaves[n_leaves] = leaf;
            n_leaves += 1;
        }
        if !outcomes[..n_outcomes].contains(&outcome) {
            assert!(
                n_outcomes < MAX_UNIQUE_BOARD_LEAVES,
                "Classic 2P unique board leaf budget exceeded"
            );
            outcomes[n_outcomes] = outcome;
            n_outcomes += 1;
        }
    };

    fn enum_bomb_stack<F: FnMut(BoardOutcome, u8)>(
        a_jsn: u8,
        d_orig: u8,
        bait_res: EffectOutcome,
        a_rem: u8,
        d_rem: u8,
        pl: u8,
        depth: u8,
        register: &mut F,
    ) {
        let a_spent = a_jsn - a_rem;
        let d_spent = d_orig - d_rem;
        if depth % 2 == 0 {
            register(
                BoardOutcome {
                    bait: bait_res,
                    bomb: EffectOutcome::Landed,
                    a_jsn_spent: a_spent,
                    d_jsn_spent: d_spent,
                    plays_left_rem: pl,
                },
                d_orig,
            );
            if d_rem >= 1 {
                enum_bomb_stack(a_jsn, d_orig, bait_res, a_rem, d_rem - 1, pl, depth + 1, register);
            }
        } else {
            register(
                BoardOutcome {
                    bait: bait_res,
                    bomb: EffectOutcome::Blocked,
                    a_jsn_spent: a_spent,
                    d_jsn_spent: d_spent,
                    plays_left_rem: pl,
                },
                d_orig,
            );
            if a_rem >= 1 && pl >= 1 {
                enum_bomb_stack(
                    a_jsn,
                    d_orig,
                    bait_res,
                    a_rem - 1,
                    d_rem,
                    pl - 1,
                    depth + 1,
                    register,
                );
            }
        }
    }

    fn enum_post_bait<F: FnMut(BoardOutcome, u8)>(
        a_jsn: u8,
        d_orig: u8,
        bait_res: EffectOutcome,
        d_rem: u8,
        pl: u8,
        register: &mut F,
    ) {
        let d_spent = d_orig - d_rem;
        register(
            BoardOutcome {
                bait: bait_res,
                bomb: EffectOutcome::NotPlayed,
                a_jsn_spent: 0,
                d_jsn_spent: d_spent,
                plays_left_rem: pl,
            },
            d_orig,
        );
        if pl >= 1 {
            enum_bomb_stack(a_jsn, d_orig, bait_res, a_jsn, d_rem, pl - 1, 0, register);
        }
    }

    for d in 0u8..3u8 {
        if effective_prior[d as usize] <= 0.0 {
            continue;
        }
        // Hold
        register(
            BoardOutcome {
                bait: EffectOutcome::NotPlayed,
                bomb: EffectOutcome::NotPlayed,
                a_jsn_spent: 0,
                d_jsn_spent: 0,
                plays_left_rem: config.plays_left,
            },
            d,
        );
        // FireBombNow
        enum_bomb_stack(
            config.a_jsn,
            d,
            EffectOutcome::NotPlayed,
            config.a_jsn,
            d,
            config.plays_left - 1,
            0,
            &mut register,
        );
        // FireBaitFirst
        if config.has_bait {
            enum_post_bait(
                config.a_jsn,
                d,
                EffectOutcome::Landed,
                d,
                config.plays_left - 1,
                &mut register,
            );
            if d >= 1 {
                enum_post_bait(
                    config.a_jsn,
                    d,
                    EffectOutcome::Blocked,
                    d - 1,
                    config.plays_left - 1,
                    &mut register,
                );
            }
        }
    }

    (outcomes, n_outcomes, leaves, n_leaves)
}

fn build_extensive_game(
    config: SubgameConfig,
    effective_prior: [f64; 3],
    terminal_leaves: &[TerminalLeaf],
    leaf_values: &[f64],
) -> ExtensiveGame {
    let mut g = ExtensiveGame::new();

    let lookup_val = |outcome: BoardOutcome, d_orig: u8| -> f64 {
        let target = TerminalLeaf {
            outcome,
            d_jsn_orig: d_orig,
        };
        let pos = terminal_leaves
            .iter()
            .position(|&l| l == target)
            .expect("terminal leaf must have been enumerated");
        leaf_values[pos]
    };

    fn build_bomb_stack(
        g: &mut ExtensiveGame,
        lookup_val: &dyn Fn(BoardOutcome, u8) -> f64,
        a_jsn: u8,
        d_orig: u8,
        ctx: BombBranchCtx,
        bait_res: EffectOutcome,
        a_rem: u8,
        d_rem: u8,
        pl: u8,
        depth: u8,
    ) -> usize {
        let a_spent = a_jsn - a_rem;
        let d_spent = d_orig - d_rem;
        if depth % 2 == 0 {
            let accept_node = g.add_terminal(lookup_val(
                BoardOutcome {
                    bait: bait_res,
                    bomb: EffectOutcome::Landed,
                    a_jsn_spent: a_spent,
                    d_jsn_spent: d_spent,
                    plays_left_rem: pl,
                },
                d_orig,
            ));
            if d_rem == 0 {
                return accept_node;
            }
            let jsn_node = build_bomb_stack(
                g,
                lookup_val,
                a_jsn,
                d_orig,
                ctx,
                bait_res,
                a_rem,
                d_rem - 1,
                pl,
                depth + 1,
            );
            let round_idx = depth / 2 + 1;
            let key = defender_bomb_key(d_orig, ctx, round_idx);
            g.add_decision(1, key, &["Accept", "PlayJSN"], &[accept_node, jsn_node])
        } else {
            let stop_node = g.add_terminal(lookup_val(
                BoardOutcome {
                    bait: bait_res,
                    bomb: EffectOutcome::Blocked,
                    a_jsn_spent: a_spent,
                    d_jsn_spent: d_spent,
                    plays_left_rem: pl,
                },
                d_orig,
            ));
            if a_rem == 0 || pl == 0 {
                return stop_node;
            }
            let counter_node = build_bomb_stack(
                g,
                lookup_val,
                a_jsn,
                d_orig,
                ctx,
                bait_res,
                a_rem - 1,
                d_rem,
                pl - 1,
                depth + 1,
            );
            let counter_idx = depth / 2 + 1;
            let key = attacker_counter_key(ctx, counter_idx);
            g.add_decision(0, key, &["Stop", "CounterJSN"], &[stop_node, counter_node])
        }
    }

    fn build_post_bait(
        g: &mut ExtensiveGame,
        lookup_val: &dyn Fn(BoardOutcome, u8) -> f64,
        a_jsn: u8,
        d_orig: u8,
        bait_res: EffectOutcome,
        tag: PostBaitTag,
        bomb_ctx: BombBranchCtx,
        d_rem: u8,
        pl: u8,
    ) -> usize {
        let d_spent = d_orig - d_rem;
        let hold_bomb = g.add_terminal(lookup_val(
            BoardOutcome {
                bait: bait_res,
                bomb: EffectOutcome::NotPlayed,
                a_jsn_spent: 0,
                d_jsn_spent: d_spent,
                plays_left_rem: pl,
            },
            d_orig,
        ));
        if pl == 0 {
            return hold_bomb;
        }
        let fire_bomb = build_bomb_stack(
            g,
            lookup_val,
            a_jsn,
            d_orig,
            bomb_ctx,
            bait_res,
            a_jsn,
            d_rem,
            pl - 1,
            0,
        );
        let key = attacker_post_bait_key(tag);
        g.add_decision(0, key, &["HoldBomb", "FireBomb"], &[hold_bomb, fire_bomb])
    }

    let mut chance_children = [0usize; 3];
    let mut chance_probs = [0.0f64; 3];
    let mut n_worlds = 0usize;

    for d in 0u8..3u8 {
        let prob = effective_prior[d as usize];
        if prob <= 0.0 {
            continue;
        }
        let bomb_now = build_bomb_stack(
            &mut g,
            &lookup_val,
            config.a_jsn,
            d,
            BombBranchCtx::BombImm,
            EffectOutcome::NotPlayed,
            config.a_jsn,
            d,
            config.plays_left - 1,
            0,
        );
        let hold_node = g.add_terminal(lookup_val(
            BoardOutcome {
                bait: EffectOutcome::NotPlayed,
                bomb: EffectOutcome::NotPlayed,
                a_jsn_spent: 0,
                d_jsn_spent: 0,
                plays_left_rem: config.plays_left,
            },
            d,
        ));
        let root_dec = if config.has_bait {
            let pl_after_bait = config.plays_left - 1;
            let accept_node = build_post_bait(
                &mut g,
                &lookup_val,
                config.a_jsn,
                d,
                EffectOutcome::Landed,
                PostBaitTag::Accepted,
                BombBranchCtx::BaitAccBomb,
                d,
                pl_after_bait,
            );
            let bait_first = if d == 0 {
                accept_node
            } else {
                let jsn_node = build_post_bait(
                    &mut g,
                    &lookup_val,
                    config.a_jsn,
                    d,
                    EffectOutcome::Blocked,
                    PostBaitTag::Jsned,
                    BombBranchCtx::BaitJsnBomb,
                    d - 1,
                    pl_after_bait,
                );
                g.add_decision(1, defender_bait_key(d), &["Accept", "PlayJSN"], &[accept_node, jsn_node])
            };
            g.add_decision(
                0,
                "A:root",
                &["FireBombNow", "FireBaitFirst", "Hold"],
                &[bomb_now, bait_first, hold_node],
            )
        } else {
            g.add_decision(0, "A:root", &["FireBombNow", "Hold"], &[bomb_now, hold_node])
        };

        chance_children[n_worlds] = root_dec;
        chance_probs[n_worlds] = prob;
        n_worlds += 1;
    }

    if n_worlds == 1 {
        g.set_root(chance_children[0]);
    } else {
        let root = g.add_chance(&chance_children[..n_worlds], &chance_probs[..n_worlds]);
        g.set_root(root);
    }
    g
}

// ---------------------------------------------------------------------------
// Deterministic Zero-Leak Real-Board Leaf Construction for Batched SIMD Eval
// ---------------------------------------------------------------------------

fn action_hand_index(action: Action) -> Option<u8> {
    match action {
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
        | Action::SettleDebt { hand_idx, .. }
        | Action::PlayJsn { hand_idx }
        | Action::DiscardCard { hand_idx } => Some(hand_idx),
        _ => None,
    }
}

fn remap_action_hand_idx(mut action: Action, new_idx: u8) -> Action {
    match &mut action {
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
        | Action::SettleDebt { hand_idx, .. }
        | Action::PlayJsn { hand_idx }
        | Action::DiscardCard { hand_idx } => *hand_idx = new_idx,
        _ => {}
    }
    action
}

/// Collects all publicly unseen card IDs strictly from `catalog` minus public zones + `me`'s hand.
/// Never reads opponent hands (except `public_memory.known_hand`) or `draw_pile` contents.
fn unseen_public_pools(state: &GameState, me: usize) -> (Vec<u16>, Vec<u16>) {
    let mut visible = [0u64; 4];
    let mut mark = |id: u16| {
        visible[id as usize / 64] |= 1u64 << (id % 64);
    };
    for &id in &state.discard_pile {
        mark(id);
    }
    for &id in &state.players[me].hand {
        mark(id);
    }
    for (seat, ps) in state.players.iter().enumerate() {
        for &id in &ps.bank {
            mark(id);
        }
        for c in Color::ALL {
            for &id in &ps.sets[c.idx()] {
                mark(id);
            }
            for &id in &ps.buildings[c.idx()] {
                mark(id);
            }
        }
        for &id in &state.public_memory.known_hand[seat] {
            mark(id);
        }
    }

    let mut unseen_jsns = Vec::with_capacity(4);
    let mut unseen_other = Vec::with_capacity(state.catalog.len());
    for def in state.catalog.iter() {
        if (visible[def.id as usize / 64] >> (def.id % 64)) & 1 == 0 {
            if def.kind == CardKind::JustSayNo {
                unseen_jsns.push(def.id);
            } else {
                unseen_other.push(def.id);
            }
        }
    }
    (unseen_jsns, unseen_other)
}

/// Builds a deterministic, card-conserving, hidden-hand-free `GameState` where `opp` holds
/// exactly `d_jsn_needed` Just Say No cards (taken deterministically from publicly unseen JSNs)
/// plus deterministic unseen non-JSN fillers to match `state.players[opp].hand.len()`.
fn redacted_world_with_opp_jsn(
    state: &GameState,
    me: usize,
    opp: usize,
    unseen_jsns: &[u16],
    unseen_other: &[u16],
    d_jsn_needed: usize,
) -> GameState {
    let mut jsn_cursor = 0usize;
    let mut other_cursor = 0usize;

    let mut players = Vec::with_capacity(state.num_players);
    for (seat, ps) in state.players.iter().enumerate() {
        let hand = if seat == me {
            ps.hand.clone()
        } else {
            let target_len = ps.hand.len();
            let mut h = Vec::with_capacity(target_len);
            // Preserve any publicly-revealed cards in `known_hand` first.
            let known = &state.public_memory.known_hand[seat];
            h.extend_from_slice(known);
            let known_jsns = known
                .iter()
                .filter(|&&id| state.catalog[id as usize].kind == CardKind::JustSayNo)
                .count();
            if seat == opp {
                let extra_jsns = d_jsn_needed.saturating_sub(known_jsns);
                for _ in 0..extra_jsns {
                    if h.len() < target_len && jsn_cursor < unseen_jsns.len() {
                        h.push(unseen_jsns[jsn_cursor]);
                        jsn_cursor += 1;
                    }
                }
            }
            while h.len() < target_len && other_cursor < unseen_other.len() {
                h.push(unseen_other[other_cursor]);
                other_cursor += 1;
            }
            while h.len() < target_len && jsn_cursor < unseen_jsns.len() {
                h.push(unseen_jsns[jsn_cursor]);
                jsn_cursor += 1;
            }
            h
        };
        players.push(PlayerState {
            hand,
            bank: ps.bank.clone(),
            sets: ps.sets.clone(),
            buildings: ps.buildings.clone(),
            debt_chips_available: ps.debt_chips_available,
            debt_owed_to: ps.debt_owed_to.clone(),
        });
    }

    let mut draw_pile = Vec::with_capacity(state.draw_pile.len());
    draw_pile.extend_from_slice(&unseen_other[other_cursor..]);
    draw_pile.extend_from_slice(&unseen_jsns[jsn_cursor..]);

    GameState {
        ruleset: state.ruleset,
        catalog: state.catalog.clone(),
        num_players: state.num_players,
        players,
        draw_pile,
        discard_pile: state.discard_pile.clone(),
        active_player: state.active_player,
        plays_left: state.plays_left,
        flips_left: state.flips_left,
        flip_trail: state.flip_trail.clone(),
        debts_due: state.debts_due,
        turn_number: state.turn_number,
        decision: state.decision.clone(),
        continuations: state.continuations.clone(),
        winner: state.winner,
        is_draw: state.is_draw,
        rng: Rng::from_seed(1),
        telemetry: Telemetry::new(),
        public_memory: state.public_memory.clone(),
    }
}

/// Resolves any `PayDebt` triggered by a landed money bait using strictly public table info.
fn resolve_public_pay_debt(s: &mut GameState) {
    for _ in 0..32 {
        let PendingDecision::PayDebt {
            payer,
            amount,
            paid,
            ..
        } = s.decision
        else {
            break;
        };
        let legal = s.legal_actions();
        if legal.is_empty() {
            break;
        }
        let rem = amount.saturating_sub(paid) as i32;
        let ps = &s.players[payer];
        let cat = &s.catalog;
        let best = legal
            .iter()
            .copied()
            .min_by_key(|&a| match a {
                Action::PayBank { bank_idx } => {
                    let v = cat[ps.bank[bank_idx as usize] as usize].bank_value as i32;
                    if v >= rem {
                        (0, v - rem, v)
                    } else {
                        (1, rem - v, -v)
                    }
                }
                Action::PayProp { color, prop_idx } => {
                    let breaks = ps.breaks_set(color, prop_idx as usize, cat) as i32;
                    let v = cat[ps.sets[color.idx()][prop_idx as usize] as usize].bank_value as i32;
                    (2 + breaks, v, color.idx() as i32)
                }
                Action::PayBuilding { color, bld_idx } => {
                    let v =
                        cat[ps.buildings[color.idx()][bld_idx as usize] as usize].bank_value as i32;
                    (4, v, color.idx() as i32)
                }
                _ => (5, 0, 0),
            })
            .unwrap_or(legal[0]);
        s.step(best);
    }
}

/// Steps one attacker action and resolves its exact JSN stack (`d_jsns` defender JSNs,
/// `a_jsns` attacker counter-JSNs) deterministically.
fn step_with_jsn_stack(
    s: &mut GameState,
    me: usize,
    opp: usize,
    action: Action,
    mut d_jsns: u8,
    mut a_jsns: u8,
) {
    s.step(action);
    for _ in 0..8 {
        if s.is_terminal() {
            break;
        }
        match s.decision {
            PendingDecision::RespondJsn { whose_turn, .. } => {
                let want_jsn = if whose_turn == opp {
                    if d_jsns > 0 {
                        d_jsns -= 1;
                        true
                    } else {
                        false
                    }
                } else if whose_turn == me && a_jsns > 0 {
                    a_jsns -= 1;
                    true
                } else {
                    false
                };
                if want_jsn {
                    if let Some(idx) = s.players[whose_turn]
                        .hand
                        .iter()
                        .position(|&id| s.catalog[id as usize].kind == CardKind::JustSayNo)
                    {
                        s.step(Action::PlayJsn {
                            hand_idx: idx as u8,
                        });
                        continue;
                    }
                }
                s.step(Action::AcceptEffect);
            }
            PendingDecision::PayDebt { .. } => {
                resolve_public_pay_debt(s);
            }
            _ => break,
        }
    }
}

/// Constructs the exact `<= 14` real deterministic post-outcome `GameState` leaves for a Classic 2P
/// JSN / Deal-Breaker / Bait subgame so `SuphxNet::win_probs(&leaves, me)` can evaluate ALL of them
/// in ONE single batched SIMD call (`< 0.8 ms` WASM).
///
/// Guarantees **zero hidden-hand access**: opponent hand card IDs, `draw_pile` contents/order,
/// `rng`, and `telemetry` are never read. Every returned `GameState` satisfies full deck card
/// conservation (`verify_invariants().is_ok()`).
pub fn build_board_outcomes(
    state: &GameState,
    me: usize,
    bomb_action: Action,
    bait_action: Option<Action>,
) -> Vec<(BoardOutcome, GameState)> {
    if state.ruleset != Ruleset::Classic
        || state.num_players != 2
        || me >= state.num_players
        || state.active_player != me
        || !matches!(state.decision, PendingDecision::MainTurn)
        || state.is_terminal()
    {
        return Vec::new();
    }
    let opp = 1 - me;
    let (unseen_jsns, unseen_other) = unseen_public_pools(state, me);

    if state.plays_left == 0 {
        let hold = BoardOutcome {
            bait: EffectOutcome::NotPlayed,
            bomb: EffectOutcome::NotPlayed,
            a_jsn_spent: 0,
            d_jsn_spent: 0,
            plays_left_rem: 0,
        };
        let leaf = redacted_world_with_opp_jsn(state, me, opp, &unseen_jsns, &unseen_other, 0);
        return vec![(hold, leaf)];
    }

    let legal = state.legal_actions();
    if !legal.contains(&bomb_action) {
        return Vec::new();
    }
    if let Some(bait) = bait_action {
        if !legal.contains(&bait) {
            return Vec::new();
        }
    }

    let a_jsn_in_hand = state.players[me]
        .hand
        .iter()
        .filter(|&&id| state.catalog[id as usize].kind == CardKind::JustSayNo)
        .count();
    let known_opp_jsns = state.public_memory.known_hand[opp]
        .iter()
        .filter(|&&id| state.catalog[id as usize].kind == CardKind::JustSayNo)
        .count();
    let max_d_possible = (unseen_jsns.len() + known_opp_jsns)
        .min(state.players[opp].hand.len())
        .min((CLASSIC_TOTAL_JSN as usize).saturating_sub(a_jsn_in_hand))
        .min(2);

    let mut prior = [0.0f64; 3];
    for d in 0..=max_d_possible {
        prior[d] = 1.0;
    }
    let cfg = SubgameConfig {
        a_jsn: a_jsn_in_hand.min(2) as u8,
        plays_left: state.plays_left.min(3),
        has_bait: bait_action.is_some(),
        prior,
    };
    let effective_prior = match cfg.effective_prior() {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    let (unique_outcomes, num_unique, _, _) = enumerate_leaves(cfg, effective_prior);

    let bomb_card_id = action_hand_index(bomb_action)
        .and_then(|idx| state.players[me].hand.get(idx as usize).copied());

    let mut out = Vec::with_capacity(num_unique);
    for &outcome in &unique_outcomes[..num_unique] {
        let mut world = redacted_world_with_opp_jsn(
            state,
            me,
            opp,
            &unseen_jsns,
            &unseen_other,
            outcome.d_jsn_spent as usize,
        );

        let d_bait_jsn = u8::from(outcome.bait == EffectOutcome::Blocked);
        let d_bomb_jsn = outcome.d_jsn_spent.saturating_sub(d_bait_jsn);

        if outcome.bait != EffectOutcome::NotPlayed {
            if let Some(bait) = bait_action {
                if world.legal_actions().contains(&bait) {
                    step_with_jsn_stack(&mut world, me, opp, bait, d_bait_jsn, 0);
                }
            }
        }

        if outcome.bomb != EffectOutcome::NotPlayed && !world.is_terminal() && world.plays_left > 0
        {
            let remapped_bomb = match bomb_card_id {
                Some(cid) => world.players[me]
                    .hand
                    .iter()
                    .position(|&id| id == cid)
                    .map(|pos| remap_action_hand_idx(bomb_action, pos as u8)),
                None => Some(bomb_action),
            };
            if let Some(remapped_bomb) = remapped_bomb {
                if world.legal_actions().contains(&remapped_bomb) {
                    step_with_jsn_stack(
                        &mut world,
                        me,
                        opp,
                        remapped_bomb,
                        d_bomb_jsn,
                        outcome.a_jsn_spent,
                    );
                }
            }
        }

        out.push((outcome, world));
    }
    out
}

/// Evaluates all `build_board_outcomes` leaves in ONE batched SIMD `SuphxNet::win_probs` call,
/// returning exact `1.0` / `0.0` / `0.5` on already-terminal leaves.
pub fn evaluate_board_outcomes_batched(
    net: &SuphxNet,
    leaves: &[(BoardOutcome, GameState)],
    me: usize,
) -> Vec<f64> {
    let mut results = vec![0.0f64; leaves.len()];
    let mut non_term_indices = Vec::with_capacity(leaves.len());
    let mut non_term_refs = Vec::with_capacity(leaves.len());
    for (idx, (_, st)) in leaves.iter().enumerate() {
        if let Some(w) = st.winner {
            results[idx] = if w == me { 1.0 } else { 0.0 };
        } else if st.is_draw {
            results[idx] = 0.5;
        } else {
            non_term_indices.push(idx);
            non_term_refs.push(st);
        }
    }
    if !non_term_refs.is_empty() {
        let wps = net.win_probs(&non_term_refs, me);
        for (idx, wp) in non_term_indices.into_iter().zip(wps) {
            results[idx] = wp.clamp(0.0, 1.0);
        }
    }
    results
}

// ---------------------------------------------------------------------------
// Calibrated Real-Board Win-Probability Model (Matches Python Reference)
// ---------------------------------------------------------------------------

/// Calibrated WinProb leaf model matching `cfr_subgame_lab.py::BoardWinProbModel`.
#[derive(Clone, Copy, Debug)]
pub struct BoardWinProbModel {
    pub hold_wp: f64,
    pub bomb_landed_wp: f64,
    pub bomb_blocked_wp: f64,
    pub bait_landed_hold_wp: f64,
    pub bait_blocked_hold_wp: f64,
    pub bait_and_bomb_landed_wp: f64,
    pub bait_landed_bomb_blocked_wp: f64,
    pub bait_blocked_bomb_landed_wp: f64,
    pub bait_blocked_bomb_blocked_wp: f64,
    pub a_jsn_spent_penalty: f64,
    pub d_jsn_rem_penalty: f64,
    pub extra_play_bonus: f64,
}

impl BoardWinProbModel {
    pub fn eval(&self, outcome: BoardOutcome, d_jsn_orig: u8) -> f64 {
        let base = match (outcome.bait, outcome.bomb) {
            (EffectOutcome::NotPlayed, EffectOutcome::NotPlayed) => self.hold_wp,
            (EffectOutcome::NotPlayed, EffectOutcome::Landed) => self.bomb_landed_wp,
            (EffectOutcome::NotPlayed, EffectOutcome::Blocked) => self.bomb_blocked_wp,
            (EffectOutcome::Landed, EffectOutcome::NotPlayed) => self.bait_landed_hold_wp,
            (EffectOutcome::Landed, EffectOutcome::Landed) => self.bait_and_bomb_landed_wp,
            (EffectOutcome::Landed, EffectOutcome::Blocked) => self.bait_landed_bomb_blocked_wp,
            (EffectOutcome::Blocked, EffectOutcome::NotPlayed) => self.bait_blocked_hold_wp,
            (EffectOutcome::Blocked, EffectOutcome::Landed) => self.bait_blocked_bomb_landed_wp,
            (EffectOutcome::Blocked, EffectOutcome::Blocked) => self.bait_blocked_bomb_blocked_wp,
        };
        let d_jsn_rem = d_jsn_orig - outcome.d_jsn_spent;
        let wp = base
            - (outcome.a_jsn_spent as f64) * self.a_jsn_spent_penalty
            - (d_jsn_rem as f64) * self.d_jsn_rem_penalty
            + (outcome.plays_left_rem as f64) * self.extra_play_bonus;
        wp.clamp(0.0, 1.0)
    }
}

// ---------------------------------------------------------------------------
// Unit Tests, Cross-Language Parity & Zero-Leak Verification
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::CardKind::*;
    use crate::cards::Color::*;
    use crate::features::{encode_obs, OBS_DIM};
    use crate::features_v2::encode_obs_v2;
    use crate::features_v3::{encode_obs_v3, OBS_DIM_V3};
    use crate::puzzles::Board;

    fn dummy_leaf_eval(outcome: BoardOutcome, d_jsn: u8) -> f64 {
        let mut score = 0.50;
        match outcome.bomb {
            EffectOutcome::Landed => score += 0.35,
            EffectOutcome::Blocked => score -= 0.15,
            EffectOutcome::NotPlayed => {}
        }
        if outcome.bait == EffectOutcome::Landed {
            score += 0.10;
        }
        score -= 0.04 * (outcome.a_jsn_spent as f64);
        score -= 0.04 * ((d_jsn - outcome.d_jsn_spent) as f64);
        score.clamp(0.0, 1.0)
    }

    /// Canonical 4 fixtures matching `python/suphx/cfr_subgame_lab.py` and `gen3_parity.py`.
    fn canonical_four_fixtures() -> [(&'static str, SubgameConfig, BoardWinProbModel); 4] {
        [
            (
                "1-JSN bait",
                SubgameConfig {
                    a_jsn: 0,
                    plays_left: 2,
                    has_bait: true,
                    prior: [0.45, 0.45, 0.10],
                },
                BoardWinProbModel {
                    hold_wp: 0.52,
                    bomb_landed_wp: 0.93,
                    bomb_blocked_wp: 0.51,
                    bait_landed_hold_wp: 0.69,
                    bait_blocked_hold_wp: 0.50,
                    bait_and_bomb_landed_wp: 0.95,
                    bait_landed_bomb_blocked_wp: 0.31,
                    bait_blocked_bomb_landed_wp: 0.89,
                    bait_blocked_bomb_blocked_wp: 0.28,
                    a_jsn_spent_penalty: 0.05,
                    d_jsn_rem_penalty: 0.04,
                    extra_play_bonus: 0.015,
                },
            ),
            (
                "double-JSN duel",
                SubgameConfig {
                    a_jsn: 1,
                    plays_left: 3,
                    has_bait: true,
                    prior: [0.10, 0.45, 0.45],
                },
                BoardWinProbModel {
                    hold_wp: 0.61,
                    bomb_landed_wp: 0.94,
                    bomb_blocked_wp: 0.48,
                    bait_landed_hold_wp: 0.62,
                    bait_blocked_hold_wp: 0.55,
                    bait_and_bomb_landed_wp: 0.95,
                    bait_landed_bomb_blocked_wp: 0.38,
                    bait_blocked_bomb_landed_wp: 0.91,
                    bait_blocked_bomb_blocked_wp: 0.34,
                    a_jsn_spent_penalty: 0.18,
                    d_jsn_rem_penalty: 0.04,
                    extra_play_bonus: 0.01,
                },
            ),
            (
                "0-plays-left post-bait",
                SubgameConfig {
                    a_jsn: 1,
                    plays_left: 2,
                    has_bait: true,
                    prior: [0.40, 0.35, 0.25],
                },
                BoardWinProbModel {
                    hold_wp: 0.52,
                    bomb_landed_wp: 0.91,
                    bomb_blocked_wp: 0.48,
                    bait_landed_hold_wp: 0.73,
                    bait_blocked_hold_wp: 0.55,
                    bait_and_bomb_landed_wp: 0.95,
                    bait_landed_bomb_blocked_wp: 0.28,
                    bait_blocked_bomb_landed_wp: 0.90,
                    bait_blocked_bomb_blocked_wp: 0.25,
                    a_jsn_spent_penalty: 0.14,
                    d_jsn_rem_penalty: 0.03,
                    extra_play_bonus: 0.015,
                },
            ),
            (
                "high JSN prior",
                SubgameConfig {
                    a_jsn: 0,
                    plays_left: 2,
                    has_bait: true,
                    prior: [0.18, 0.54, 0.28],
                },
                BoardWinProbModel {
                    hold_wp: 0.56,
                    bomb_landed_wp: 0.93,
                    bomb_blocked_wp: 0.40,
                    bait_landed_hold_wp: 0.68,
                    bait_blocked_hold_wp: 0.58,
                    bait_and_bomb_landed_wp: 0.95,
                    bait_landed_bomb_blocked_wp: 0.28,
                    bait_blocked_bomb_landed_wp: 0.90,
                    bait_blocked_bomb_blocked_wp: 0.26,
                    a_jsn_spent_penalty: 0.06,
                    d_jsn_rem_penalty: 0.05,
                    extra_play_bonus: 0.015,
                },
            ),
        ]
    }

    #[test]
    fn exhaustive_classic_2p_bounds_and_perfect_recall() {
        let mut max_pub = 0usize;
        let mut max_term = 0usize;
        let mut max_info = 0usize;
        let mut max_nodes = 0usize;

        for a_jsn in 0u8..=2 {
            for plays_left in 1u8..=3 {
                for has_bait in [false, true] {
                    let sg = ClassicJsnSubgame::from_leaf_fn(
                        SubgameConfig {
                            a_jsn,
                            plays_left,
                            has_bait,
                            prior: [0.30, 0.40, 0.30],
                        },
                        dummy_leaf_eval,
                    )
                    .expect("valid Classic 2P config");
                    sg.game.validate_perfect_recall().expect("perfect recall");
                    assert!(sg.num_unique_board_leaves() <= 14);
                    assert!(sg.num_terminal_leaves() <= 28);
                    assert!(sg.game.num_terminals() <= 28);
                    assert!(sg.game.num_infosets() <= 15);
                    assert!(sg.game.num_nodes() <= 51);

                    max_pub = max_pub.max(sg.num_unique_board_leaves());
                    max_term = max_term.max(sg.num_terminal_leaves());
                    max_info = max_info.max(sg.game.num_infosets());
                    max_nodes = max_nodes.max(sg.game.num_nodes());
                }
            }
        }
        assert_eq!(max_pub, 14);
        assert_eq!(max_term, 28);
        assert_eq!(max_info, 15);
        assert_eq!(max_nodes, 51);
    }

    #[test]
    fn play_cost_accounting_and_d_jsn_zero_masking() {
        // 1. d_jsn == 0 -> zero Defender infosets and zero Counter-JSN infosets.
        let sg_d0 = ClassicJsnSubgame::from_leaf_fn(
            SubgameConfig {
                a_jsn: 1,
                plays_left: 3,
                has_bait: true,
                prior: [1.0, 0.0, 0.0],
            },
            dummy_leaf_eval,
        )
        .unwrap();
        let sol_d0 = sg_d0.solve_dcfr(DcfrConfig::default());
        assert!(sol_d0.active_infosets().iter().all(|i| i.player == 0));
        assert!(sol_d0.active_infosets().iter().all(|i| !i.key.contains(":c")));

        // 2. plays_left == 1: Bomb/Bait leaves plays_left == 0 -> cannot CounterJSN or follow-up Bomb.
        let sg_pl1 = ClassicJsnSubgame::from_leaf_fn(
            SubgameConfig {
                a_jsn: 2,
                plays_left: 1,
                has_bait: true,
                prior: [0.4, 0.6, 0.0],
            },
            dummy_leaf_eval,
        )
        .unwrap();
        assert!(sg_pl1.game.find_infoset("A:bomb_imm:c1").is_none());
        assert!(sg_pl1.game.find_infoset("A:post_bait:accepted").is_none());
        assert!(sg_pl1.game.find_infoset("A:post_bait:jsned").is_none());
        for leaf in sg_pl1.terminal_leaves() {
            assert_eq!(leaf.outcome.a_jsn_spent, 0);
        }

        // 3. plays_left == 2, a_jsn == 1: immediate Bomb keeps 1 play to CounterJSN,
        //    whereas Bait -> FireBomb leaves 0 plays (post-bait CounterJSN illegal).
        let sg_pl2 = ClassicJsnSubgame::from_leaf_fn(
            SubgameConfig {
                a_jsn: 1,
                plays_left: 2,
                has_bait: true,
                prior: [0.3, 0.4, 0.3],
            },
            dummy_leaf_eval,
        )
        .unwrap();
        assert!(sg_pl2.game.find_infoset("A:bomb_imm:c1").is_some());
        assert!(sg_pl2.game.find_infoset("A:post_bait:accepted").is_some());
        assert!(sg_pl2.game.find_infoset("A:post_bait:jsned").is_some());
        assert!(sg_pl2.game.find_infoset("A:bait_acc_bomb:c1").is_none());
        assert!(sg_pl2.game.find_infoset("A:bait_jsn_bomb:c1").is_none());

        // 4. Classic 3-JSN conservation: a_jsn == 2 zeroes out d_jsn == 2 cleanly.
        let sg_a2 = ClassicJsnSubgame::from_leaf_fn(
            SubgameConfig {
                a_jsn: 2,
                plays_left: 3,
                has_bait: true,
                prior: [0.2, 0.5, 0.3],
            },
            dummy_leaf_eval,
        )
        .unwrap();
        assert_eq!(sg_a2.effective_prior[2], 0.0);
        assert!((sg_a2.effective_prior[0] + sg_a2.effective_prior[1] - 1.0).abs() < 1e-12);
        assert!(sg_a2.game.find_infoset("D2:bomb_imm:r1").is_none());
        assert!(sg_a2.game.find_infoset("D2:bait:r1").is_none());

        // 5. has_bait == false maps canonical root_strategy[1] = 0.0.
        let sg_nb = ClassicJsnSubgame::from_leaf_fn(
            SubgameConfig {
                a_jsn: 1,
                plays_left: 3,
                has_bait: false,
                prior: [0.3, 0.4, 0.3],
            },
            dummy_leaf_eval,
        )
        .unwrap();
        let sol_nb = sg_nb.solve_dcfr(DcfrConfig::default());
        assert_eq!(sol_nb.root_strategy[RootAction::FireBaitFirst as usize], 0.0);
        assert!(
            (sol_nb.root_strategy[RootAction::FireBombNow as usize]
                + sol_nb.root_strategy[RootAction::Hold as usize]
                - 1.0)
                .abs()
                < 1e-12
        );
        assert_eq!(sol_nb.strategy("A:root").unwrap().len(), 2);
    }

    #[test]
    fn prior_from_opponent_radar_masks_classic_conservation() {
        let p = prior_from_opponent_radar(0.65, 0.18, 1);
        assert!((p[0] - 0.35).abs() < 1e-6);
        assert!((p[1] - 0.47).abs() < 1e-6);
        assert!((p[2] - 0.18).abs() < 1e-6);
        assert!((p[0] + p[1] + p[2] - 1.0).abs() < 1e-12);

        // a_jsn == 2 -> p2 forced to 0.0.
        let q = prior_from_opponent_radar(0.60, 0.20, 2);
        assert_eq!(q[2], 0.0);
        assert!((q[0] - 0.40).abs() < 1e-6);
        assert!((q[1] - 0.60).abs() < 1e-6);

        // a_jsn >= 3 -> p1 and p2 forced to 0.0 -> [1.0, 0.0, 0.0].
        let r = prior_from_opponent_radar(0.85, 0.30, 3);
        assert_eq!(r, [1.0, 0.0, 0.0]);
        let r_all = prior_from_opponent_radar(1.0, 0.50, 3);
        assert_eq!(r_all, [1.0, 0.0, 0.0]);

        // Guard invalid SubgameConfig cleanly.
        assert!(SubgameConfig {
            a_jsn: 3,
            plays_left: 2,
            has_bait: true,
            prior: [1.0, 0.0, 0.0],
        }
        .effective_prior()
        .is_err());
        assert!(SubgameConfig {
            a_jsn: 1,
            plays_left: 0,
            has_bait: true,
            prior: [1.0, 0.0, 0.0],
        }
        .effective_prior()
        .is_err());
        assert!(SubgameConfig {
            a_jsn: 2,
            plays_left: 2,
            has_bait: true,
            prior: [0.0, 0.0, 1.0],
        }
        .effective_prior()
        .is_err());
    }

    #[test]
    fn cross_language_parity_canonical_four_fixtures() {
        // Exact Python reference vectors from `python/suphx/cfr_subgame_lab.py` & `gen3_parity.py`
        // (200 iterations, alpha=1.5, beta=0.0, gamma=2.0, predictive=true, averaging_delay=40).
        struct ExpectedFixture {
            name: &'static str,
            num_nodes: usize,
            num_terminals: usize,
            num_infosets: usize,
            num_pub_leaves: usize,
            num_term_leaves: usize,
            root_strategy: [f64; 3],
            root_ev: f64,
            max_exp: f64,
            extra_checks: &'static [(&'static str, usize, f64)],
        }

        let expected = [
            ExpectedFixture {
                name: "1-JSN bait",
                num_nodes: 37,
                num_terminals: 21,
                num_infosets: 10,
                num_pub_leaves: 9,
                num_term_leaves: 21,
                root_strategy: [1.0, 0.0, 0.0],
                root_ev: 0.7100000000000001,
                max_exp: 1e-4,
                extra_checks: &[
                    ("D1:bomb_imm:r1", 1, 1.0),
                    ("D2:bait:r1", 1, 1.0),
                ],
            },
            ExpectedFixture {
                name: "double-JSN duel",
                num_nodes: 51,
                num_terminals: 28,
                num_infosets: 15,
                num_pub_leaves: 14,
                num_term_leaves: 28,
                root_strategy: [0.0, 0.45061817576067525, 0.5493818242393247],
                root_ev: 0.586,
                max_exp: 1e-4,
                extra_checks: &[
                    ("A:post_bait:accepted", 0, 1.0),
                    ("A:post_bait:jsned", 1, 1.0),
                    ("D1:bait:r1", 0, 1.0),
                    ("D2:bait:r1", 0, 1.0),
                    ("A:bait_jsn_bomb:c1", 1, 1.0),
                ],
            },
            ExpectedFixture {
                name: "0-plays-left post-bait",
                num_nodes: 43,
                num_terminals: 24,
                num_infosets: 12,
                num_pub_leaves: 11,
                num_term_leaves: 24,
                root_strategy: [1.0, 0.0, 0.0],
                root_ev: 0.7245,
                max_exp: 1e-4,
                extra_checks: &[
                    ("A:bomb_imm:c1", 1, 1.0),
                    ("D1:bomb_imm:r1", 1, 1.0),
                    ("D2:bomb_imm:r2", 1, 1.0),
                ],
            },
            ExpectedFixture {
                name: "high JSN prior",
                num_nodes: 37,
                num_terminals: 21,
                num_infosets: 10,
                num_pub_leaves: 9,
                num_term_leaves: 21,
                root_strategy: [0.0, 1.0, 0.0],
                root_ev: 0.6129180254125776,
                max_exp: 1e-4,
                extra_checks: &[
                    ("A:post_bait:accepted", 0, 1.0),
                    ("A:post_bait:jsned", 0, 0.8359388936422558),
                    ("A:post_bait:jsned", 1, 0.16406110635774415),
                    ("D1:bait:r1", 0, 0.5158361386287945),
                    ("D1:bait:r1", 1, 0.4841638613712054),
                ],
            },
        ];

        let fixtures = canonical_four_fixtures();
        let mut max_strat_diff = 0.0f64;
        let mut max_ev_diff = 0.0f64;

        for ((name, cfg, model), exp) in fixtures.iter().zip(expected.iter()) {
            assert_eq!(*name, exp.name);
            let sg = ClassicJsnSubgame::from_leaf_fn(*cfg, |o, d| model.eval(o, d)).unwrap();
            sg.game.validate_perfect_recall().unwrap();
            assert_eq!(sg.game.num_nodes(), exp.num_nodes, "{name}");
            assert_eq!(sg.game.num_terminals(), exp.num_terminals, "{name}");
            assert_eq!(sg.game.num_infosets(), exp.num_infosets, "{name}");
            assert_eq!(sg.num_unique_board_leaves(), exp.num_pub_leaves, "{name}");
            assert_eq!(sg.num_terminal_leaves(), exp.num_term_leaves, "{name}");

            let sol = sg.solve_dcfr(DcfrConfig::default());
            assert!(
                sol.exploitability < exp.max_exp,
                "{name}: exploitability {} >= {}",
                sol.exploitability,
                exp.max_exp
            );

            // Re-verify compute_exploitability directly matches SubgameSolution.
            let rep = sg.compute_exploitability(&sol.strategy_matrix());
            assert!((rep.exploitability - sol.exploitability).abs() < 1e-15);
            assert!((rep.game_value_p0 - sol.root_ev).abs() < 1e-15);

            for a in 0..3 {
                let d = (sol.root_strategy[a] - exp.root_strategy[a]).abs();
                max_strat_diff = max_strat_diff.max(d);
                assert!(
                    d < 1e-10,
                    "{name} root_strategy[{a}]: got {}, expected {} (diff {d:.3e})",
                    sol.root_strategy[a],
                    exp.root_strategy[a]
                );
            }
            let ev_d = (sol.root_ev - exp.root_ev).abs();
            max_ev_diff = max_ev_diff.max(ev_d);
            assert!(
                ev_d < 1e-10,
                "{name} root_ev: got {}, expected {} (diff {ev_d:.3e})",
                sol.root_ev,
                exp.root_ev
            );

            for &(key, act_idx, expected_p) in exp.extra_checks {
                let got_p = sol.prob_at(key, act_idx).expect(key);
                let d = (got_p - expected_p).abs();
                max_strat_diff = max_strat_diff.max(d);
                assert!(
                    d < 1e-10,
                    "{name} {key}[{act_idx}]: got {got_p}, expected {expected_p} (diff {d:.3e})"
                );
            }
        }
        assert!(max_strat_diff < 1e-10, "max_strat_diff={max_strat_diff:.3e}");
        assert!(max_ev_diff < 1e-10, "max_ev_diff={max_ev_diff:.3e}");
        eprintln!(
            "[cfr_subgame parity] canonical 4 fixtures: max_strat_diff={max_strat_diff:.3e}, max_ev_diff={max_ev_diff:.3e}"
        );
    }

    #[test]
    fn exact_nash_recovery_toy_bluff_bait_and_matrix_games() {
        // 1. Asymmetric 2x2 Bait matrix game: [[0.8, 0.2], [0.4, 0.7]]
        //    Exact Nash: p* = (1/3, 2/3), q* = (5/9, 4/9), v* = 8/15.
        let mut mat = ExtensiveGame::new();
        let n00 = mat.add_terminal(0.8);
        let n01 = mat.add_terminal(0.2);
        let n10 = mat.add_terminal(0.4);
        let n11 = mat.add_terminal(0.7);
        let d0 = mat.add_decision(1, "D", &["Accept", "JSN"], &[n00, n01]);
        let d1 = mat.add_decision(1, "D", &["Accept", "JSN"], &[n10, n11]);
        let root = mat.add_decision(0, "A", &["Bomb", "Bait"], &[d0, d1]);
        mat.set_root(root);
        mat.validate_perfect_recall().unwrap();

        let sol_mat = solve_dcfr(&mat, DcfrConfig::default());
        assert!(sol_mat.exploitability < 1e-4, "exp={}", sol_mat.exploitability);
        assert!((sol_mat.prob("A", "Bomb").unwrap() - 1.0 / 3.0).abs() < 2e-3);
        assert!((sol_mat.prob("D", "Accept").unwrap() - 5.0 / 9.0).abs() < 2e-3);
        assert!((sol_mat.root_ev - 8.0 / 15.0).abs() < 1e-3);

        // 2. Extensive-form Bluff/Bait toy game (half-street Bomb vs Bluff):
        //    Exact Nash: P(Bet|Bomb)=1, P(Bet|Bluff)=1/3, P(Call|Bet)=2/3, v*=7/12.
        let mut bluff = ExtensiveGame::new();
        let bomb_chk = bluff.add_terminal(0.75);
        let bomb_fold = bluff.add_terminal(0.75);
        let bomb_call = bluff.add_terminal(1.00);
        let d_on_bomb = bluff.add_decision(1, "D:on_bet", &["Fold", "Call"], &[bomb_fold, bomb_call]);
        let a_bomb = bluff.add_decision(0, "A:bomb", &["Check", "Bet"], &[bomb_chk, d_on_bomb]);

        let bluff_chk = bluff.add_terminal(0.25);
        let bluff_fold = bluff.add_terminal(0.75);
        let bluff_call = bluff.add_terminal(0.00);
        let d_on_bluff =
            bluff.add_decision(1, "D:on_bet", &["Fold", "Call"], &[bluff_fold, bluff_call]);
        let a_bluff = bluff.add_decision(0, "A:bluff", &["Check", "Bet"], &[bluff_chk, d_on_bluff]);

        let root_bluff = bluff.add_chance(&[a_bomb, a_bluff], &[0.5, 0.5]);
        bluff.set_root(root_bluff);
        bluff.validate_perfect_recall().unwrap();

        let sol_bluff = solve_dcfr(&bluff, DcfrConfig::default());
        assert!(sol_bluff.exploitability < 1e-4, "exp={}", sol_bluff.exploitability);
        assert!((sol_bluff.prob("A:bomb", "Bet").unwrap() - 1.0).abs() < 1e-3);
        assert!((sol_bluff.prob("A:bluff", "Bet").unwrap() - 1.0 / 3.0).abs() < 3e-3);
        assert!((sol_bluff.prob("D:on_bet", "Call").unwrap() - 2.0 / 3.0).abs() < 3e-3);
        assert!((sol_bluff.root_ev - 7.0 / 12.0).abs() < 1e-3);

        // 3. Analytical mixed Nash embedded inside ClassicJsnSubgame (p*=0.60, q*=0.60, v*=0.51).
        let sg = ClassicJsnSubgame::from_leaf_fn(
            SubgameConfig {
                a_jsn: 0,
                plays_left: 2,
                has_bait: true,
                prior: [0.0, 0.5, 0.5],
            },
            |outcome, d_jsn| match (outcome.bait, outcome.bomb) {
                (EffectOutcome::NotPlayed, _) => 0.10,
                (EffectOutcome::Landed, EffectOutcome::NotPlayed) => {
                    if d_jsn == 1 { 0.70 } else { 0.75 }
                }
                (EffectOutcome::Landed, _) => 0.20,
                (EffectOutcome::Blocked, EffectOutcome::NotPlayed) => {
                    if d_jsn == 1 { 0.40 } else { 0.50 }
                }
                (EffectOutcome::Blocked, EffectOutcome::Landed) => 0.90,
                (EffectOutcome::Blocked, EffectOutcome::Blocked) => 0.20,
            },
        )
        .unwrap();
        let sol_sg = sg.solve_dcfr(DcfrConfig::default());
        assert!(sol_sg.exploitability < 1e-4);
        assert!((sol_sg.prob("A:root", "FireBaitFirst").unwrap() - 1.0).abs() < 1e-3);
        assert!((sol_sg.prob("A:post_bait:jsned", "FireBomb").unwrap() - 0.60).abs() < 4e-3);
        assert!((sol_sg.prob("D1:bait:r1", "PlayJSN").unwrap() - 0.60).abs() < 4e-3);
        assert!((sol_sg.prob("D2:bait:r1", "PlayJSN").unwrap() - 1.0).abs() < 1e-3);
        assert!((sol_sg.root_ev - 0.51).abs() < 1e-3);
    }

    #[test]
    fn exploitability_under_1e4_across_20_randomized_classic_2p_tables() {
        let mut rng = Rng::from_seed(2026);
        let configs = [
            SubgameConfig {
                a_jsn: 0,
                plays_left: 2,
                has_bait: true,
                prior: [0.40, 0.40, 0.20],
            },
            SubgameConfig {
                a_jsn: 0,
                plays_left: 3,
                has_bait: true,
                prior: [0.30, 0.50, 0.20],
            },
            SubgameConfig {
                a_jsn: 1,
                plays_left: 2,
                has_bait: true,
                prior: [0.35, 0.40, 0.25],
            },
            SubgameConfig {
                a_jsn: 1,
                plays_left: 3,
                has_bait: true,
                prior: [0.20, 0.45, 0.35],
            },
            SubgameConfig {
                a_jsn: 2,
                plays_left: 3,
                has_bait: true,
                prior: [0.45, 0.55, 0.00],
            },
        ];

        let mut max_exp = 0.0f64;
        for idx in 0..20 {
            let cfg = configs[idx % configs.len()];
            let sg = ClassicJsnSubgame::from_leaf_fn(cfg, |_o, _d| rng.next_f64()).unwrap();
            let sol = sg.solve_dcfr(DcfrConfig::default());
            max_exp = max_exp.max(sol.exploitability);
            assert!(
                sol.exploitability < 1e-4,
                "Random table #{idx} exploitability {:.3e} >= 1e-4",
                sol.exploitability
            );
            for info in sol.active_infosets() {
                let sum: f64 = info.action_probs().iter().sum();
                assert!((sum - 1.0).abs() < 1e-9);
                assert!(info.action_probs().iter().all(|&p| (-1e-12..=1.0 + 1e-12).contains(&p)));
            }
        }
        assert!(max_exp < 1e-4, "max_exp={max_exp:.3e}");
    }

    #[test]
    fn build_board_outcomes_hidden_hand_zero_leak_invariance_and_invariants() {
        // State A: Opponent holds 0 JSNs (all hidden cards are non-JSNs, unseen JSNs sit in draw_pile).
        let state_no_jsn = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .props(0, Red, 2)
            .bank(0, &[Money(3), Money(2)])
            .hand(0, &[DealBreaker, SlyDeal, JustSayNo, Money(1)])
            .props(1, DarkBlue, 2) // complete set target for DealBreaker
            .props(1, Orange, 1) // loose property target for SlyDeal bait
            .bank(1, &[Money(5), Money(2)])
            .hand(1, &[Money(1), Money(1), Money(2), Property(Yellow), Property(Green)])
            .turn(14, 3)
            .done();

        // State B: IDENTICAL public board + Seat 0 hand + Seat 1 hand length (5),
        // EXCEPT Seat 1 holds BOTH unseen JSNs + completely different hidden cards,
        // and draw_pile is reversed with a different RNG seed!
        let mut state_two_jsn = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .props(0, Red, 2)
            .bank(0, &[Money(3), Money(2)])
            .hand(0, &[DealBreaker, SlyDeal, JustSayNo, Money(1)])
            .props(1, DarkBlue, 2)
            .props(1, Orange, 1)
            .bank(1, &[Money(5), Money(2)])
            .hand(1, &[JustSayNo, JustSayNo, PassGo, DebtCollector, House])
            .turn(14, 3)
            .done();
        state_two_jsn.draw_pile.reverse();
        state_two_jsn.rng = Rng::from_seed(999_999);

        let bomb = Action::PlayDealBreaker {
            hand_idx: 0,
            target: 1,
            color: DarkBlue,
        };
        let bait = Action::PlaySlyDeal {
            hand_idx: 1,
            target: 1,
            color: Orange,
            card_idx: 0,
        };

        assert!(state_no_jsn.legal_actions().contains(&bomb));
        assert!(state_no_jsn.legal_actions().contains(&bait));
        assert!(state_two_jsn.legal_actions().contains(&bomb));
        assert!(state_two_jsn.legal_actions().contains(&bait));

        let leaves_a = build_board_outcomes(&state_no_jsn, 0, bomb, Some(bait));
        let leaves_b = build_board_outcomes(&state_two_jsn, 0, bomb, Some(bait));

        // Worst-case Classic 2P (a_jsn=1, plays_left=3, has_bait=true, 2 unseen JSNs) -> exactly 14 leaves!
        assert_eq!(leaves_a.len(), 14);
        assert_eq!(leaves_b.len(), 14);

        for ((out_a, st_a), (out_b, st_b)) in leaves_a.iter().zip(leaves_b.iter()) {
            assert_eq!(out_a, out_b);
            st_a.verify_invariants()
                .expect("leaf A must conserve all 106 cards");
            st_b.verify_invariants()
                .expect("leaf B must conserve all 106 cards");

            // Every observation encoder (v1, v2, v3) must produce bit-identical outputs!
            let mut obs1_a = [0.0f32; OBS_DIM];
            let mut obs1_b = [0.0f32; OBS_DIM];
            encode_obs(st_a, 0, &mut obs1_a);
            encode_obs(st_b, 0, &mut obs1_b);
            assert_eq!(obs1_a, obs1_b, "v1 obs leak on {out_a:?}");

            let mut obs2_a = [0.0f32; OBS_DIM];
            let mut obs2_b = [0.0f32; OBS_DIM];
            encode_obs_v2(st_a, 0, &mut obs2_a);
            encode_obs_v2(st_b, 0, &mut obs2_b);
            assert_eq!(obs2_a, obs2_b, "v2 obs leak on {out_a:?}");

            let mut obs3_a = [0.0f32; OBS_DIM_V3];
            let mut obs3_b = [0.0f32; OBS_DIM_V3];
            encode_obs_v3(st_a, 0, &mut obs3_a);
            encode_obs_v3(st_b, 0, &mut obs3_b);
            assert_eq!(obs3_a, obs3_b, "v3 obs leak on {out_a:?}");

            // Check exact board semantics: plays_left, hand counts, and JSN discard counts!
            assert_eq!(st_a.plays_left, out_a.plays_left_rem, "plays_left on {out_a:?}");
            assert_eq!(
                st_a.players[1].hand.len(),
                5 - out_a.d_jsn_spent as usize,
                "opp hand count on {out_a:?}"
            );
            let jsn_in_discard = st_a
                .discard_pile
                .iter()
                .filter(|&&id| st_a.catalog[id as usize].kind == JustSayNo)
                .count();
            assert_eq!(
                jsn_in_discard,
                (out_a.a_jsn_spent + out_a.d_jsn_spent) as usize,
                "discarded JSNs on {out_a:?}"
            );
            match out_a.bomb {
                EffectOutcome::Landed => {
                    assert!(st_a.players[0].is_complete_set(DarkBlue, &st_a.catalog));
                    assert!(!st_a.players[1].is_complete_set(DarkBlue, &st_a.catalog));
                }
                EffectOutcome::Blocked | EffectOutcome::NotPlayed => {
                    assert!(!st_a.players[0].is_complete_set(DarkBlue, &st_a.catalog));
                    assert!(st_a.players[1].is_complete_set(DarkBlue, &st_a.catalog));
                }
            }
            match out_a.bait {
                EffectOutcome::Landed => {
                    assert_eq!(st_a.players[0].sets[Orange.idx()].len(), 1);
                    assert_eq!(st_a.players[1].sets[Orange.idx()].len(), 0);
                }
                EffectOutcome::Blocked | EffectOutcome::NotPlayed => {
                    assert_eq!(st_a.players[0].sets[Orange.idx()].len(), 0);
                    assert_eq!(st_a.players[1].sets[Orange.idx()].len(), 1);
                }
            }
        }

        // Also verify from_board_values consumes the exact outcomes cleanly.
        let outcome_list: Vec<BoardOutcome> = leaves_a.iter().map(|(o, _)| *o).collect();
        let fake_wps: Vec<f64> = outcome_list
            .iter()
            .map(|&o| dummy_leaf_eval(o, o.d_jsn_spent))
            .collect();
        let sg = ClassicJsnSubgame::from_board_values(
            SubgameConfig {
                a_jsn: 1,
                plays_left: 3,
                has_bait: true,
                prior: [0.20, 0.45, 0.35],
            },
            &outcome_list,
            &fake_wps,
            0.04,
        )
        .unwrap();
        let sol = sg.solve_dcfr(DcfrConfig::default());
        assert!(sol.exploitability < 1e-4);

        // Also verify money bait (DebtCollector -> PayDebt) resolves cleanly with zero leak.
        let s_dc_a = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .hand(0, &[DealBreaker, DebtCollector, JustSayNo])
            .props(1, DarkBlue, 2)
            .bank(1, &[Money(5), Money(2)])
            .hand(1, &[Money(1), Money(1), Money(2), Property(Yellow)])
            .turn(10, 2)
            .done();
        let s_dc_b = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .hand(0, &[DealBreaker, DebtCollector, JustSayNo])
            .props(1, DarkBlue, 2)
            .bank(1, &[Money(5), Money(2)])
            .hand(1, &[JustSayNo, JustSayNo, PassGo, House])
            .turn(10, 2)
            .done();
        let dc_bomb = Action::PlayDealBreaker {
            hand_idx: 0,
            target: 1,
            color: DarkBlue,
        };
        let dc_bait = Action::PlayDebtCollector {
            hand_idx: 1,
            target: 1,
        };
        let dc_a = build_board_outcomes(&s_dc_a, 0, dc_bomb, Some(dc_bait));
        let dc_b = build_board_outcomes(&s_dc_b, 0, dc_bomb, Some(dc_bait));
        assert_eq!(dc_a.len(), 11);
        assert_eq!(dc_b.len(), 11);
        for ((oa, sa), (ob, sb)) in dc_a.iter().zip(dc_b.iter()) {
            assert_eq!(oa, ob);
            sa.verify_invariants().expect("DC leaf A invariants");
            sb.verify_invariants().expect("DC leaf B invariants");
            assert!(
                matches!(sa.decision, PendingDecision::MainTurn) || sa.is_terminal(),
                "DC leaf should finish PayDebt: {:?}",
                sa.decision
            );
            let mut v3_a = [0.0f32; OBS_DIM_V3];
            let mut v3_b = [0.0f32; OBS_DIM_V3];
            encode_obs_v3(sa, 0, &mut v3_a);
            encode_obs_v3(sb, 0, &mut v3_b);
            assert_eq!(v3_a, v3_b, "DC bait v3 obs leak on {oa:?}");
        }
    }

    #[test]
    fn build_board_outcomes_rejects_illegal_actions_and_handles_same_card_bait_bomb() {
        let state = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .hand(0, &[DealBreaker, SlyDeal, JustSayNo, Money(1)])
            .props(1, DarkBlue, 2)
            .props(1, Orange, 1)
            .hand(1, &[Money(1), Money(2), Property(Yellow)])
            .turn(12, 3)
            .done();

        let legal_bomb = Action::PlayDealBreaker {
            hand_idx: 0,
            target: 1,
            color: DarkBlue,
        };
        let legal_bait = Action::PlaySlyDeal {
            hand_idx: 1,
            target: 1,
            color: Orange,
            card_idx: 0,
        };
        assert!(state.legal_actions().contains(&legal_bomb));
        assert!(state.legal_actions().contains(&legal_bait));

        // 1. Illegal bait_action (Action::AcceptEffect) returns empty without panicking.
        assert!(build_board_outcomes(&state, 0, legal_bomb, Some(Action::AcceptEffect)).is_empty());

        // 2. Out-of-bounds hand_idx bait_action returns empty without panicking.
        let oob_bait = Action::PlaySlyDeal {
            hand_idx: 99,
            target: 1,
            color: Orange,
            card_idx: 0,
        };
        assert!(build_board_outcomes(&state, 0, legal_bomb, Some(oob_bait)).is_empty());

        // 3. Illegal bomb_action (AcceptEffect / out-of-bounds hand_idx) returns empty cleanly.
        assert!(build_board_outcomes(&state, 0, Action::AcceptEffect, Some(legal_bait)).is_empty());
        let oob_bomb = Action::PlayDealBreaker {
            hand_idx: 99,
            target: 1,
            color: DarkBlue,
        };
        assert!(build_board_outcomes(&state, 0, oob_bomb, None).is_empty());

        // 4. Same-card bait+bomb collision: player holds TWO SlyDeals at hand_idx 0 and 1,
        //    and opponent holds two loose Orange properties. Passing the same SlyDeal (hand_idx 0)
        //    for both bait and bomb must NOT play the second SlyDeal shifted into hand_idx 0!
        let state_dup = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .hand(0, &[SlyDeal, SlyDeal, JustSayNo])
            .props(1, Orange, 2)
            .hand(1, &[Money(1), Money(2), Property(Yellow)])
            .turn(12, 3)
            .done();
        let same_sly = Action::PlaySlyDeal {
            hand_idx: 0,
            target: 1,
            color: Orange,
            card_idx: 0,
        };
        assert!(state_dup.legal_actions().contains(&same_sly));
        let second_sly_id = state_dup.players[0].hand[1];

        let leaves = build_board_outcomes(&state_dup, 0, same_sly, Some(same_sly));
        assert!(!leaves.is_empty());
        for (outcome, leaf) in &leaves {
            leaf.verify_invariants()
                .expect("same-card collision leaf invariants");
            if outcome.bait != EffectOutcome::NotPlayed {
                // The second SlyDeal card must never be played as a fallback bomb!
                assert!(
                    leaf.players[0].hand.contains(&second_sly_id),
                    "second SlyDeal was erroneously played on {outcome:?}"
                );
            }
        }
    }

    #[test]
    fn build_board_outcomes_rejects_no_mercy_ruleset() {
        let nm_state = Board::new(Ruleset::NoMercy, 2)
            .props(0, Brown, 2)
            .hand(0, &[Repossession, SuperSlyDeal, JustSayNo, Money(1)])
            .props(1, DarkBlue, 2)
            .props(1, Orange, 1)
            .hand(1, &[Money(1), Money(2), Property(Yellow)])
            .turn(10, 3)
            .done();

        let legal_bomb = nm_state
            .legal_actions()
            .into_iter()
            .find(|a| matches!(a, Action::PlayRepossession { .. }))
            .expect("NoMercy state should have legal PlayRepossession");
        let legal_bait = nm_state
            .legal_actions()
            .into_iter()
            .find(|a| matches!(a, Action::PlaySuperSlyDeal { .. }))
            .expect("NoMercy state should have legal PlaySuperSlyDeal");

        assert!(build_board_outcomes(&nm_state, 0, legal_bomb, Some(legal_bait)).is_empty());
        assert!(build_board_outcomes(&nm_state, 0, legal_bomb, None).is_empty());
    }

    #[test]
    fn subgame_rejects_non_finite_leaf_values() {
        let cfg = SubgameConfig {
            a_jsn: 0,
            plays_left: 2,
            has_bait: true,
            prior: [0.45, 0.45, 0.10],
        };

        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let err = ClassicJsnSubgame::from_leaf_fn(cfg, |o, _| {
                if o.bomb == EffectOutcome::Landed { bad } else { 0.5 }
            });
            assert!(err.is_err(), "from_leaf_fn accepted non-finite {bad}");
        }

        let valid_sg = ClassicJsnSubgame::from_leaf_fn(cfg, dummy_leaf_eval).unwrap();
        let outcomes = valid_sg.unique_outcomes().to_vec();
        let base_wps = vec![0.5; outcomes.len()];

        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut bad_wps = base_wps.clone();
            bad_wps[0] = bad;
            assert!(
                ClassicJsnSubgame::from_board_values(cfg, &outcomes, &bad_wps, 0.04).is_err(),
                "from_board_values accepted non-finite board_wps {bad}"
            );
            assert!(
                ClassicJsnSubgame::from_board_values(cfg, &outcomes, &base_wps, bad).is_err(),
                "from_board_values accepted non-finite d_jsn_rem_penalty {bad}"
            );
        }
    }

    #[test]
    fn prior_from_read_preserves_f64_precision() {
        let jsn = 0.6500000001234567_f64;
        let two_plus_jsn = 0.1800000009876543_f64;
        let read = OpponentRead {
            seat: 1,
            hand_count: 5,
            jsn,
            jsn_counting: jsn,
            two_plus_jsn,
            deal_breaker: 0.0,
            steal_bomb: 0.0,
            tempo_bomb: 0.0,
            wild: 0.0,
            top_colors: Vec::new(),
            cues: Vec::new(),
        };

        let p = prior_from_read(&read, 1);
        let expected_p0 = 1.0 - jsn;
        let expected_p1 = jsn - two_plus_jsn;
        let expected_p2 = two_plus_jsn;
        assert!((p[0] - expected_p0).abs() < 1e-15, "p0={}", p[0]);
        assert!((p[1] - expected_p1).abs() < 1e-15, "p1={}", p[1]);
        assert!((p[2] - expected_p2).abs() < 1e-15, "p2={}", p[2]);

        // Confirm this actually avoided f32 truncation error (> 1e-9).
        let truncated = prior_from_opponent_radar(jsn as f32, two_plus_jsn as f32, 1);
        assert!((p[0] - truncated[0]).abs() > 1e-9);
        assert!((p[2] - truncated[2]).abs() > 1e-9);

        // Verify Classic conservation masking still holds in f64.
        let p_a2 = prior_from_read(&read, 2);
        assert_eq!(p_a2[2], 0.0);
        assert!((p_a2[0] - expected_p0).abs() < 1e-15);
        assert!((p_a2[1] - jsn).abs() < 1e-15);
        assert_eq!(prior_from_read(&read, 3), [1.0, 0.0, 0.0]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn native_200_iter_dcfr_solve_benchmark_under_150_us() {
        use std::hint::black_box;
        use std::time::Instant;

        // Worst-case Classic 2P subgame: double-JSN duel (51 nodes, 28 terminals, 15 infosets).
        let (_, cfg, model) = canonical_four_fixtures()[1];
        let sg = ClassicJsnSubgame::from_leaf_fn(cfg, |o, d| model.eval(o, d)).unwrap();

        // Warmup
        for _ in 0..50 {
            black_box(sg.solve_dcfr(DcfrConfig::default()));
        }

        let runs = 2000usize;
        let t0 = Instant::now();
        let mut acc = 0.0;
        for _ in 0..runs {
            let sol = sg.solve_dcfr(DcfrConfig::default());
            acc += black_box(sol.root_ev);
        }
        let elapsed_us = t0.elapsed().as_secs_f64() * 1e6;
        let per_solve_us = elapsed_us / (runs as f64);
        assert!(acc > 0.0);
        eprintln!(
            "[cfr_subgame bench] worst-case Classic 2P (51 nodes, 15 infosets, 200 DCFR iters): {per_solve_us:.2} us/solve"
        );
        // Release mode target is < 150 us; allow headroom in debug builds.
        #[cfg(not(debug_assertions))]
        assert!(
            per_solve_us < 150.0,
            "200-iter DCFR solve took {per_solve_us:.2} us (budget < 150 us)"
        );
    }
}
