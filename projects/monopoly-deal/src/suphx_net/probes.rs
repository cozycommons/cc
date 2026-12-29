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
            3..=4 | 7..=21 | 226..=239 => Self::Decision,
            22..=63 => Self::Cards,
            64 | 72..=93 | 222 | 240..=241 | 253 => Self::Sets,
            65..=67 | 244..=247 | 254 => Self::Bank,
            68 | 225 => Self::Hands,
            69..=71 | 248..=252 => Self::Debt,
            94..=205 => match (i - 94) % 28 {
                0 | 22 => Self::Decision,
                2..=4 | 23 | 25 => Self::Cash,
                5 => Self::Hands,
                6..=8 => Self::Debt,
                _ => Self::Threat,
            },
            206 | 220 | 224 => Self::Shields,
            207..=219 | 255 => Self::Unseen,
            221 | 223 | 242..=243 => Self::Threat,
            256..=265 | 303 => Self::Unseen,
            266..=277 | 299 | 301 => Self::Sets,
            278 => Self::Cards,
            279..=280 | 282 => Self::Bank,
            281 => Self::Cash,
            283..=298 => Self::Shields,
            300 => Self::Threat,
            302 => Self::Stage,
            _ => return None,
        })
    }

    pub(super) fn flags(self) -> u8 {
        use crate::features_v2::*;
        match self {
            Self::Money => COVERS_DEBT,
            Self::Progress => LONE_PROPERTY | BREAKS_MY_SET,
            Self::Target => COMPLETES_PAYEE_SET | GIVES_PAYEE_WIN,
            Self::Tactics => EMPTIES_HAND | LAST_PLAY | COUNTERS_JSN,
            _ => 0,
        }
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
    inputs: Inputs,
    hidden: std::cell::OnceCell<Vec<f32>>,
}

impl<'a> Probe<'a> {
    pub(crate) fn new(net: &'a SuphxNet, state: &GameState, legal: &[Action]) -> Self {
        Self { net, inputs: net.inputs(state, state.decision_player(), legal), hidden: Default::default() }
    }

    /// What the network says with each group of features hidden in turn. Asking for all of them at once is
    /// faster than one by one, since they share a pass over the weights.
    pub(crate) fn without_each(&self, groups: &[Concept]) -> Vec<SuphxEval> {
        let dim = self.net.obs_dim;
        let views: Vec<_> = groups
            .iter()
            .map(|&group| {
                let mut obs = self.inputs.obs;
                for (i, value) in obs[..dim].iter_mut().enumerate() {
                    if Concept::observation(i) == Some(group) {
                        *value = 0.0;
                    }
                }
                obs
            })
            .collect();
        let changed: Vec<f32> = views.iter()
            .filter(|&obs| *obs != self.inputs.obs)
            .flat_map(|obs| &obs[..dim])
            .copied()
            .collect();
        let trunks = self.net.trunk(&changed);
        let mut trunks = trunks.chunks_exact(self.net.hidden);
        let evals = groups.iter().zip(&views).map(|(&group, obs)| {
            let hidden = match *obs == self.inputs.obs {
                true => self.hidden.get_or_init(|| self.net.trunk(&self.inputs.obs[..dim])).clone(),
                false => trunks.next().expect("one for each changed view").to_vec(),
            };
            let mut inputs = Inputs { obs: *obs, ..self.inputs.clone() };
            for i in (0..ACT_DIM).filter(|&i| Concept::action(i) == group) {
                inputs.acts.iter_mut().for_each(|a| a[i] = 0.0);
            }
            self.net.heads(hidden, &inputs, Some(group))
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
    use crate::suphx_net::tests::{synthetic_model, synthetic_v2, synthetic_v2_with_width};

    #[test]
    fn ablation_respects_the_network_graph() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::NoMercy, 4, Quant::Int8PerRow, 8)).unwrap();
        let s = GameState::new(net.ruleset, 4, 42);
        let legal = s.legal_actions();
        let base = net.evaluate(&s, 0, &legal);
        assert!((base.win_prob as f64 - net.win_probs(&[&s], 0)[0]).abs() < 1e-5);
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
    fn mdsw2_ablation_masks_v2_obs_and_fusion_codes() {
        use Concept::*;
        let s = crate::puzzles::Puzzle::find("classic-pay-one-big-bill").unwrap().state();
        let legal = s.legal_actions();
        let v1 = SuphxNet::from_bytes(&synthetic_model(s.ruleset, s.num_players, Quant::F32, 7)).unwrap();
        let old = Probe::new(&v1, &s, &legal);
        // Reproduce the original mask, which stopped at the start of v1 padding.
        for group in [Decision, Sets, Threat, Bank, Debt, Unseen] {
            let mut inputs = old.inputs.clone();
            for i in 0..226 {
                if Concept::observation(i) == Some(group) {
                    inputs.obs[i] = 0.0;
                }
            }
            assert_eq!(old.without(group), v1.heads(v1.trunk(&inputs.obs[..OBS_DIM]), &inputs, None));
        }

        let mut v2 = SuphxNet::from_bytes(&synthetic_v2(s.ruleset, s.num_players, Quant::F32, 7, 0.3)).unwrap();
        // Isolate the payment features from the old bank inputs.
        for row in v2.input.weight.chunks_mut(OBS_DIM) {
            row[..244].fill(0.0);
            row[248..].fill(0.0);
        }
        let mut probe = Probe::new(&v2, &s, &legal);
        let base = v2.evaluate(&s, 0, &legal);
        assert_ne!(probe.without(Bank).win_prob, base.win_prob);
        assert_eq!(probe.without(Debt), base);

        // Only the codes can change the score now. Check learned row zero as well as nonzero rows.
        probe.inputs.acts.fill([0.0; ACT_DIM]);
        probe.inputs.codes[0] = [1, 0, 2, 0, 255];
        let eval = v2.heads(v2.trunk(&probe.inputs.obs[..OBS_DIM]), &probe.inputs, None);
        for group in [Kind, Progress, Target, Money, Tactics] {
            let masked = probe.without(group);
            assert_eq!(masked.seat_win_probs, eval.seat_win_probs);
            assert_ne!(masked.action_logits[0], eval.action_logits[0], "{group:?}");
        }
    }

    #[test]
    fn mdsw3_ablation_masks_each_tail_slot_in_batched_views() {
        use Concept::*;
        let bytes = crate::suphx_net::tests::synthetic_v3(Ruleset::Classic, 2, Quant::Int8PerRow, 7);
        let net = SuphxNet::from_bytes(&bytes).unwrap();
        let state = GameState::new(net.ruleset, 2, 5);
        let mut probe = Probe::new(&net, &state, &state.legal_actions());
        // Isolate the tail and exercise even the slots that are empty at this table.
        probe.inputs.obs[..OBS_DIM].fill(0.0);
        probe.inputs.obs[OBS_DIM..].fill(1.0);
        let groups = [Unseen, Sets, Cards, Bank, Cash, Shields, Threat, Stage, Hands];
        for (group, masked) in groups.into_iter().zip(probe.without_each(&groups)) {
            let mut expected = probe.inputs.clone();
            let obs = &mut expected.obs;
            match group {
                Unseen => {
                    obs[256..266].fill(0.0);
                    obs[303] = 0.0;
                }
                Sets => {
                    obs[266..278].fill(0.0);
                    obs[299] = 0.0;
                    obs[301] = 0.0;
                }
                Cards => obs[278] = 0.0,
                Bank => {
                    obs[279..281].fill(0.0);
                    obs[282] = 0.0;
                }
                Cash => obs[281] = 0.0,
                Shields => obs[283..299].fill(0.0),
                Threat => obs[300] = 0.0,
                Stage => obs[302] = 0.0,
                Hands => {}
                _ => unreachable!(),
            }
            assert_eq!(masked, net.heads(net.trunk(obs), &expected, None), "{group:?}");
        }
    }

    #[test]
    fn fusion_matches_separate_projections_and_skips_masked_embeddings() {
        // Four-row blocks followed by zero, one, two and three remaining rows.
        for d in [16, 25, 26, 27] {
            check_fusion(d);
        }
    }

    fn check_fusion(d: usize) {
        use Concept::*;
        let model = synthetic_v2_with_width(Ruleset::Classic, 4, Quant::F32, 9, 0.3, d);
        let net = SuphxNet::from_bytes(&model).unwrap();
        assert_eq!(net.act_hidden, d);
        let f = net.fusion.unwrap();
        let obs: [f32; OBS_DIM] = std::array::from_fn(|i| i as f32 / 271.0);
        let belief = std::array::from_fn(|i| i as f32 / 95.0);
        for (mask, flags) in [
            (None, 255u8), (Some(Kind), 255), (Some(Progress), 237), (Some(Target), 243),
            (Some(Money), 254), (Some(Tactics), 31),
        ] {
            let mut actual = vec![0.123; d];
            let mut expected = actual.clone();
            f.add(&mut actual, &obs, &belief, 3, &[7, 0, 2, 0, 255], mask);
            let mut target = [0.0; 44];
            if mask != Some(Target) {
                target[..16].copy_from_slice(&belief[32..48]);
                for slot in 0..3 {
                    for j in 0..28 {
                        target[16 + j] += obs[94 + 28 * slot + j] / 3.0;
                    }
                }
            }
            let bits: [f32; 8] = std::array::from_fn(|b| (flags >> b & 1) as f32);
            let mut add = |part: &[f32]| expected.iter_mut().zip(part).for_each(|(k, v)| *k += v);
            add(&f.target.run(&target));
            if mask != Some(Progress) {
                add(&f.color_from[..d]);
                add(&f.color_to[2 * d..3 * d]);
            }
            if mask != Some(Kind) {
                add(&f.card[..d]);
            }
            add(&f.flags.run(&bits));
            assert!(actual.iter().zip(expected).all(|(a, b)| a.to_bits() == b.to_bits()), "d={d}, {mask:?}");
        }
    }

    #[test]
    fn groups_cover_the_encoder() {
        assert!((0..OBS_DIM_V3).all(|i| Concept::observation(i).is_some()));
        assert_eq!(Concept::observation(64), Some(Concept::Sets));
        for seat in 0..4 {
            assert_eq!(Concept::observation(94 + seat * 28 + 26), Some(Concept::Threat));
        }
        assert_eq!(Concept::observation(220), Some(Concept::Shields));
        assert_eq!(Concept::action(36), Concept::Progress);
    }
}
