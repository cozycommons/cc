//! Opt-in reply search. Policy rank steers the root. All later comparisons are in win probability.
use super::*;

/// A bounded inverse-square rank prior. Count an identical move once and give ties equal weight.
/// Masked flips have no policy term, since judge_flips supplies their entire score.
pub(super) fn rank_terms(twin: &[usize], logits: &[f32], weight: f64) -> Vec<f64> {
    let mut order: Vec<_> = (0..twin.len()).filter(|&i| twin[i] == i && logits[i].is_finite()).collect();
    order.sort_by(|&a, &b| logits[b].total_cmp(&logits[a]));
    let mut terms = vec![0.0; twin.len()];
    let mut term = 0.0;
    for (k, &i) in order.iter().enumerate() {
        if k > 0 && logits[i] != logits[order[k - 1]] {
            term = -weight * (2.0 * ((k + 1) as f64).ln()).min(4.0);
        }
        terms[i] = term;
    }
    for (i, &t) in twin.iter().enumerate() {
        terms[i] = terms[t];
    }
    terms
}

pub(super) fn tactical(action: Action) -> bool {
    matches!(action,
        Action::SettleDebt { .. } | Action::PlaySlyDeal { .. } | Action::PlayForcedDeal { .. }
        | Action::PlayDealBreaker { .. } | Action::PlaySuperSlyDeal { .. } | Action::PlayYoink { .. }
        | Action::PlayHeist { .. } | Action::PlayUnfairTrade { .. } | Action::PlayTaxCollector { .. }
        | Action::PlayMarketCrash { .. } | Action::PlayRepossession { .. } | Action::PlayForcedDebt { .. }
        | Action::PlayToughLuck { .. } | Action::PlayGoAgain { .. })
}

fn high_stakes(state: &GameState, legal: &[Action]) -> bool {
    !matches!(state.decision, PendingDecision::MainTurn | PendingDecision::Discard { .. })
        || legal.iter().copied().any(tactical)
        || state.players.iter().any(|p| p.complete_sets_count(&state.catalog) >= 1)
}

// Each stage deals only the extra worlds. Even a four-way tie fits Gen2's 4 * 16 first-round runs.
const STAGES: [usize; 4] = [4, 10, 18, 28];
const RUN_LIMIT: usize = CANDIDATES * WORLDS;
const REPLY_SHARE: f64 = 0.72;

/// Keep the original root as the paired reference even when two challengers are leading.
/// A minimum uncertainty protects against observing the same reply four times.
fn narrow(study: &Study, live: &mut Vec<usize>, pooled: &[f64]) -> usize {
    live.sort_by(|&a, &b| pooled[b].total_cmp(&pooled[a]).then(a.cmp(&b)));
    let first = live[0];
    let n = study.values[first].len() as f64;
    live.retain(|&k| {
        if k == first {
            return true;
        }
        let (_, se) = study.gain(first, k);
        pooled[first] - pooled[k] <= 2.0 * REPLY_SHARE * se.max(0.03 / n.sqrt())
    });
    if live.len() > 1 {
        let keep = if n == 4.0 { 3 } else { 2 };
        live.truncate(keep);
        if !live.contains(&0) {
            live.truncate(2);
            live.push(0);
        }
    }
    first
}

impl DealFishBot {
    pub(super) fn adaptive_replies(
        &self,
        state: &GameState,
        legal: &[Action],
        apex: &MoveRatings,
        best: usize,
        score: &mut [f64],
    ) -> (usize, Option<Study>) {
        let mut rivals: Vec<_> = (0..legal.len())
            .filter(|&i| i != best && apex.deep[i] && apex.twin[i] == i && !is_flip(legal[i]))
            .collect();
        rivals.sort_by(|&a, &b| score[b].total_cmp(&score[a]));
        let Some(&second) = rivals.first() else { return (best, None) };
        let high = high_stakes(state, legal);
        let root = from_logit(score[best]);
        let planner = |i: usize| from_logit(self.apex.win_logit(state, apex.utility[i]));
        let closest = rivals.iter().copied().max_by(|&a, &b| apex.utility[a].total_cmp(&apex.utility[b])).unwrap();
        let gap = (root - from_logit(score[second])).min(planner(best) - planner(closest));
        let limit = match (high, gap) {
            (true, g) if g <= 0.08 => 28,
            (true, g) if g <= 0.14 => 10,
            (false, g) if g <= 0.035 => 10,
            _ if high || gap <= 0.08 || is_flip(legal[best]) => 4,
            _ => return (best, None),
        };

        // Always compare the leader with the best other play. Reserve room for a tactical
        // fork and a close planner favorite (including holding the hand).
        let mut picks = vec![best, second];
        let fork = rivals.iter().copied().find(|&i| tactical(legal[i]));
        for i in fork.into_iter().chain([closest]).chain(rivals) {
            if picks.len() == CANDIDATES { break; }
            if !picks.contains(&i) && (tactical(legal[i]) || planner(best) - planner(i) <= 0.10) {
                picks.push(i);
            }
        }

        let prior: Vec<_> = picks.iter().map(|&i| from_logit(score[i]) - root).collect();
        let mut pooled = prior.clone();
        let mut live: Vec<_> = (0..picks.len()).collect();
        let mut games = self.apex.playouts(state, legal, &picks, 0);
        let rollout = self.fast_rollout.as_deref().map(|fr| (fr, self.rollout_temp));
        let mut study = Study::new(picks);
        let (mut start, mut spent, mut winner) = (0, 0, 0);
        for target in STAGES {
            if target > limit { break; }
            let end = target.min(start + (RUN_LIMIT - spent) / live.len());
            if end == start { break; }
            games.extend_worlds(state, end);
            study.add(&live, advance_playouts(&mut games, self.net.as_deref(), rollout, &live, start..end));
            spent += live.len() * (end - start);
            start = end;
            for &k in &live {
                study.gains[k] = study.gain(k, 0);
                pooled[k] = REPLY_SHARE * study.gains[k].0 + (1.0 - REPLY_SHARE) * prior[k];
            }
            winner = narrow(&study, &mut live, &pooled);
            if live.len() == 1 { break; }
        }

        // Translate only the final differences back to the Coach's score scale. Dropped moves
        // keep their actual paired estimates in Study but cannot win on a shorter prefix.
        let best = study.picks[winner];
        for (k, &i) in study.picks.iter().enumerate() {
            score[i] = logit(root + pooled[k].min(pooled[winner]));
        }
        (best, Some(study))
    }
}
