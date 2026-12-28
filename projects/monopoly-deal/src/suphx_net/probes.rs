use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Concept {
    Stage,
    Decision,
    Cards,
    Sets,
    Bank,
    Debt,
    Hands,
    Threat,
    Cash,
    Unseen,
    Shields,
    Blocks,
    Theft,
    Tempo,
    Wild,
    Colors,
    Kind,
    Progress,
    Target,
    Money,
    Tactics,
}

impl Concept {
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) const ALL: [Self; 21] = [
        Self::Stage,
        Self::Decision,
        Self::Cards,
        Self::Sets,
        Self::Bank,
        Self::Debt,
        Self::Hands,
        Self::Threat,
        Self::Cash,
        Self::Unseen,
        Self::Shields,
        Self::Blocks,
        Self::Theft,
        Self::Tempo,
        Self::Wild,
        Self::Colors,
        Self::Kind,
        Self::Progress,
        Self::Target,
        Self::Money,
        Self::Tactics,
    ];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Stage => "Turn and deck stage",
            Self::Decision => "Plays and pending decision",
            Self::Cards => "Cards in your hand",
            Self::Sets => "Your set progress",
            Self::Bank => "Your cash shield",
            Self::Debt => "Debt chips owed and held",
            Self::Hands => "Hand sizes and refill pressure",
            Self::Threat => "Rival sets and leader threat",
            Self::Cash => "Rival cash and assets",
            Self::Unseen => "Remaining threats in the deck and hands",
            Self::Shields => "Known and unseen Just Say No cards",
            Self::Blocks => "Predicted Just Say No",
            Self::Theft => "Predicted steals and set theft",
            Self::Tempo => "Predicted tempo cards",
            Self::Wild => "Predicted wild cards",
            Self::Colors => "Predicted property colors",
            Self::Kind => "Action type",
            Self::Progress => "Set and wild tactics",
            Self::Target => "Target selection",
            Self::Money => "Money, rent and payments",
            Self::Tactics => "Card cost, timing and reactions",
        }
    }

    fn observation(i: usize) -> Option<Self> {
        Some(match i {
            0..=2 | 5..=6 => Self::Stage,
            3..=4 | 7..=21 => Self::Decision,
            22..=63 => Self::Cards,
            64 | 72..=93 | 222 => Self::Sets,
            65..=67 => Self::Bank,
            68 | 225 => Self::Hands,
            69..=71 => Self::Debt,
            94..=205 => match (i - 94) % 28 {
                0 | 22 => Self::Decision,
                2..=4 | 23 | 25 => Self::Cash,
                5 => Self::Hands,
                6..=8 => Self::Debt,
                _ => Self::Threat,
            },
            206 | 220 | 224 => Self::Shields,
            207..=219 => Self::Unseen,
            221 | 223 => Self::Threat,
            _ => return None,
        })
    }

    fn action(i: usize) -> Self {
        match i {
            0..=34 => Self::Kind,
            35..=37 | 43..=45 | 58 => Self::Progress,
            38..=40 | 55..=56 | 59..=61 => Self::Target,
            41..=42 | 46..=50 | 57 | 63 => Self::Money,
            _ => Self::Tactics,
        }
    }

    pub(super) fn mask_belief(self, belief: &mut [f32; BELIEF_DIM]) {
        for (i, p) in belief.iter_mut().enumerate() {
            let group = match i % BELIEF_PER_OPP {
                0..=1 => Self::Blocks,
                2..=3 => Self::Theft,
                4 => Self::Tempo,
                5 => Self::Wild,
                _ => Self::Colors,
            };
            if group == self {
                *p = 0.0;
            }
        }
    }
}

pub(crate) struct Probe<'a> {
    net: &'a SuphxNet,
    obs: [f32; OBS_DIM],
    acts: Vec<[f32; ACT_DIM]>,
    hidden: std::cell::OnceCell<Vec<f32>>,
}

impl<'a> Probe<'a> {
    pub(crate) fn new(net: &'a SuphxNet, state: &GameState, legal: &[Action]) -> Self {
        let (obs, acts) = inputs(state, state.decision_player(), legal);
        Self { net, obs, acts, hidden: Default::default() }
    }

    /// What the network says with each group of features hidden in turn. Asking for all of them at once is
    /// faster than one by one, since they share a pass over the weights.
    pub(crate) fn without_each(&self, groups: &[Concept]) -> Vec<SuphxEval> {
        let views: Vec<[f32; OBS_DIM]> = groups
            .iter()
            .map(|&group| std::array::from_fn(|i| if Concept::observation(i) == Some(group) { 0.0 } else { self.obs[i] }))
            .collect();
        let changed: Vec<f32> = views.iter().filter(|&obs| *obs != self.obs).flatten().copied().collect();
        let trunks = self.net.trunk(&changed);
        let mut trunks = trunks.chunks_exact(self.net.hidden);
        let evals = groups.iter().zip(&views).map(|(&group, obs)| {
            let hidden = match *obs == self.obs {
                true => self.hidden.get_or_init(|| self.net.trunk(&self.obs)).clone(),
                false => trunks.next().expect("one for each changed view").to_vec(),
            };
            let mut acts = self.acts.clone();
            for i in (0..ACT_DIM).filter(|&i| Concept::action(i) == group) {
                acts.iter_mut().for_each(|a| a[i] = 0.0);
            }
            self.net.heads(hidden, &acts, Some(group))
        });
        evals.collect()
    }

    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(crate) fn without(&self, group: Concept) -> SuphxEval {
        self.without_each(&[group]).remove(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suphx_net::tests::synthetic_model;

    #[test]
    fn ablation_respects_the_network_graph() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::NoMercy, 4, Quant::Int8PerRow, 8)).unwrap();
        let s = GameState::new(net.ruleset, 4, 42);
        let legal = s.legal_actions();
        let base = net.evaluate(&s, 0, &legal);
        assert!((base.win_prob as f64 - net.win_probs(std::slice::from_ref(&s), 0)[0]).abs() < 1e-5);
        let probe = Probe::new(&net, &s, &legal);
        let no_blocks = probe.without(Concept::Blocks);
        for (i, &p) in no_blocks.belief_probs.iter().enumerate() {
            assert_eq!(p, if i % BELIEF_PER_OPP < 2 { 0.0 } else { base.belief_probs[i] });
        }
        assert_eq!(base.win_prob, no_blocks.win_prob);
        assert_ne!(base.action_logits, no_blocks.action_logits);
        let no_kind = probe.without(Concept::Kind);
        assert_eq!(base.seat_win_probs, no_kind.seat_win_probs);
        assert_ne!(base.action_logits, no_kind.action_logits);
        assert_ne!(base.win_prob, probe.without(Concept::Cards).win_prob);
        assert_eq!(base, probe.without(Concept::Sets));
        let together = probe.without_each(&[Concept::Blocks, Concept::Kind, Concept::Cards]);
        assert_eq!(together, [no_blocks, no_kind, probe.without(Concept::Cards)]);
    }

    #[test]
    fn groups_cover_the_encoder_without_masking_padding() {
        assert!((0..226).all(|i| Concept::observation(i).is_some()));
        assert!((226..OBS_DIM).all(|i| Concept::observation(i).is_none()));
        assert_eq!(Concept::observation(64), Some(Concept::Sets));
        for seat in 0..4 {
            assert_eq!(Concept::observation(94 + seat * 28 + 26), Some(Concept::Threat));
        }
        assert_eq!(Concept::observation(220), Some(Concept::Shields));
        assert_eq!(Concept::action(36), Concept::Progress);
    }
}
