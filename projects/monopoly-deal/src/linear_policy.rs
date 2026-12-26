//! Gated linear policy: the scoring half of what `rl_trainer` trains, without its file or thread use.

use crate::bots::Bot;
use crate::features::{encode_action, ACT_DIM};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision};

pub(crate) const LETHAL_FEATURE: usize = 36;

#[inline]
pub(crate) fn axpy(out: &mut [f32], k: f32, x: &[f32]) {
    for (o, &v) in out.iter_mut().zip(x) {
        *o += k * v;
    }
}

pub(crate) fn argmax(xs: &[f32]) -> usize {
    let mut best = 0;
    for (i, &x) in xs.iter().enumerate() {
        if x > xs[best] {
            best = i;
        }
    }
    best
}

pub const GATE_NAMES: [&str; NUM_GATES] = [
    "my_sets",
    "opp_max_sets",
    "bank_depth",
    "holding_jsn",
    "debt_owed",
    "last_play",
    "response_severity",
    "response_stakes",
];
pub const NUM_GATES: usize = 8;
pub const LINEAR_DIM: usize = ACT_DIM * (1 + NUM_GATES);

const SEVERITY_FEATURE: usize = 51;
const STAKES_FEATURE: usize = 52;

/// Decision-level gates. `AcceptEffect` and `PlayJsn` share identical threat features, so a
/// linear score can only weigh a threat if its severity gates the action-type weights.
fn state_gates(state: &GameState, player: usize, first_action: &[f32; ACT_DIM]) -> [f32; NUM_GATES] {
    let cat = &state.catalog;
    let ps = &state.players[player];
    let opp_sets = (0..state.num_players)
        .filter(|&o| o != player)
        .map(|o| state.players[o].complete_sets_count(cat))
        .max()
        .unwrap_or(0);
    let main_turn = matches!(state.decision, PendingDecision::MainTurn);
    [
        ps.complete_sets_count(cat) as f32 / 3.0,
        opp_sets as f32 / 3.0,
        (ps.bank_value(cat) as f32 / 15.0).min(1.0),
        ps.has_jsn(cat) as u32 as f32,
        ps.debt_owed_to.len() as f32 / 3.0,
        (main_turn && state.plays_left <= 1) as u32 as f32,
        first_action[SEVERITY_FEATURE],
        first_action[STAKES_FEATURE],
    ]
}

/// Scores `f(a) . (w0 + sum_g gate_g(s) * w_g)`: 64 base weights plus state-gated interactions.
#[derive(Clone, Debug, PartialEq)]
pub struct LinearPolicyBot {
    pub label: String,
    /// `[ACT_DIM]` base weights, then one `[ACT_DIM]` block per gate in `GATE_NAMES` order.
    pub weights: Vec<f32>,
}

impl LinearPolicyBot {
    pub fn new(label: impl Into<String>, weights: Vec<f32>) -> Self {
        assert_eq!(weights.len(), LINEAR_DIM);
        Self {
            label: label.into(),
            weights,
        }
    }

    /// Hand-set starting point that approximates `GreedyBot`'s rules on a unit scale.
    pub fn greedy_prior(label: impl Into<String>) -> Self {
        let mut w = vec![0.0f32; LINEAR_DIM];
        for (i, v) in [
            (1, 0.8),
            (2, 1.0),
            (3, -0.1),
            (4, 1.3),
            (5, 0.2),
            (6, 1.0),
            (7, 1.0),
            (8, 1.0),
            (9, 0.7),
            (10, 0.6),
            (11, 0.6),
            (12, 1.2),
            (13, 0.55),
            (14, 2.2),
            (15, 0.6),
            (16, 0.8),
            (17, 0.8),
            (19, 0.8),
            (20, 1.5),
            (21, 1.9),
            (22, 1.8),
            (23, 0.9),
            (26, -1.4),
            (27, 0.8),
            (28, -0.4),
            (29, 0.3),
            (35, 1.4),
            (37, 0.7),
            (41, 1.1),
            (47, -1.6),
            (48, -0.4),
            (49, -1.6),
            (50, -0.6),
            (53, -0.7),
            (54, -0.6),
        ] {
            w[i] = v;
        }
        let gated = |gate: usize, feature: usize| ACT_DIM * (1 + gate) + feature;
        w[gated(5, 5)] = 1.0;
        w[gated(7, 26)] = 2.4;
        Self::new(label, w)
    }

    fn effective_weights(&self, gates: &[f32; NUM_GATES]) -> [f32; ACT_DIM] {
        let mut eff: [f32; ACT_DIM] = self.weights[..ACT_DIM].try_into().unwrap();
        for (g, &v) in gates.iter().enumerate() {
            if v != 0.0 {
                axpy(&mut eff, v, &self.weights[ACT_DIM * (g + 1)..ACT_DIM * (g + 2)]);
            }
        }
        eff
    }

    /// Action features and gated weights, or the index of a forced winning play.
    pub(crate) fn decision(
        &self,
        state: &GameState,
        legal: &[Action],
    ) -> Result<(Vec<[f32; ACT_DIM]>, [f32; ACT_DIM]), usize> {
        let p = state.decision_player();
        let mut feats = vec![[0.0f32; ACT_DIM]; legal.len()];
        for (i, (f, &a)) in feats.iter_mut().zip(legal).enumerate() {
            encode_action(state, p, a, f);
            if f[LETHAL_FEATURE] > 0.5 {
                return Err(i);
            }
        }
        let eff = self.effective_weights(&state_gates(state, p, &feats[0]));
        Ok((feats, eff))
    }
}

pub(crate) fn best_linear(feats: &[[f32; ACT_DIM]], eff: &[f32; ACT_DIM]) -> usize {
    let scores: Vec<f32> = feats
        .iter()
        .map(|f| f.iter().zip(eff).map(|(a, b)| a * b).sum())
        .collect();
    argmax(&scores)
}

impl Bot for LinearPolicyBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], _rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        match self.decision(state, legal) {
            Err(i) => legal[i],
            Ok((feats, eff)) => legal[best_linear(&feats, &eff)],
        }
    }
}
