//! Scripted player habits. Each bends one kind of choice of an otherwise unchanged DealFish, to ask whether a
//! person who played that way would beat the shipped bot.
use super::*;
use crate::apex::{ApexProfile, APEX_PROFILE_FIELD_NAMES};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Habit {
    /// Keep properties that complete nothing in hand, once holding this many full sets.
    Hide(u8),
    /// Keep every property in hand until the turn that may win.
    Ambush,
    /// Lean towards attacks the bots seldom block, by this many win-odds logits.
    Unblocked(f64),
    /// Let a set breaker through with a Just Say No in hand, at up to this cost.
    Bluff(f64),
    /// Lean towards using up action cards before a Tough Luck takes them.
    Strip(f64),
    /// Lean towards stealing from a rival with two full sets.
    Pounce(f64),
    /// With two full sets, lean towards Just Say No, except against bank and debt-chip attacks.
    Shield(f64),
}

impl Habit {
    /// Reads one part of an engine spec. `None` means it names no habit.
    pub fn parse(name: &str, value: &str) -> Option<Result<Self, String>> {
        let lean = || match value.parse::<f64>() {
            Ok(x) if x.is_finite() && x >= 0.0 => Ok(x),
            _ => Err(format!("bad value in {name}={value}")),
        };
        Some(match name {
            "hide" => value.parse().map(Habit::Hide).map_err(|_| format!("bad value in {name}={value}")),
            "ambush" => Ok(Habit::Ambush),
            "unblocked" => lean().map(Habit::Unblocked),
            "bluff" => lean().map(Habit::Bluff),
            "strip" => lean().map(Habit::Strip),
            "pounce" => lean().map(Habit::Pounce),
            "shield" => lean().map(Habit::Shield),
            _ => return None,
        })
    }

    /// The move this habit makes where the engine would play `rating.best`.
    pub fn bend(self, state: &GameState, legal: &[Action], rating: &Rating) -> usize {
        let best = rating.best;
        let me = state.decision_player();
        let mine = &state.players[me];
        // Nobody throws away a win, or a line that should bring one this turn.
        let mut after = state.clone();
        after.step(legal[best]);
        if after.winner == Some(me) || rating.lethal.is_some_and(|(_, p)| p >= 0.5) {
            return best;
        }
        let real = |i: usize| rating.deep[i] && rating.twin[i] == i;
        let lean = |bonus: f64, liked: &dyn Fn(Action) -> bool| {
            let score = |i: usize| rating.scores[i] + if liked(legal[i]) { bonus } else { 0.0 };
            // Judge a wild's position first: a flip costs nothing and another choice follows it.
            if is_flip(legal[best]) {
                return best;
            }
            (0..legal.len()).filter(|&i| real(i) && !is_flip(legal[i])).fold(best, |a, i| if score(i) > score(a) + 1e-9 { i } else { a })
        };
        let main = matches!(state.decision, PendingDecision::MainTurn);
        match self {
            Habit::Hide(_) | Habit::Ambush if main => {
                let Action::PlayProperty { .. } = legal[best] else { return best };
                let sets = mine.complete_sets_count(&state.catalog);
                let completes = after.players[me].complete_sets_count(&state.catalog) > sets;
                let keep = match self {
                    Habit::Hide(from) => sets >= from && !completes,
                    _ => true,
                };
                // A card over the limit would be discarded anyway.
                if !keep || mine.hand.len() > 7 {
                    return best;
                }
                (0..legal.len())
                    .filter(|&i| real(i) && !is_flip(legal[i]) && !matches!(legal[i], Action::PlayProperty { .. }))
                    .max_by(|&a, &b| rating.scores[a].total_cmp(&rating.scores[b]))
                    .unwrap_or(best)
            }
            Habit::Unblocked(bonus) if main => lean(bonus, &|a| {
                matches!(a, Action::PlayHeist { .. } | Action::PlayForcedDebt { .. } | Action::PlayMarketCrash { .. })
            }),
            Habit::Strip(bonus) if main => lean(bonus, &|a| {
                action_kind(state, a).is_some_and(|k| k.category() == CardCategory::Action && k != CardKind::JustSayNo)
            }),
            Habit::Pounce(bonus) if main => lean(bonus, &|a| {
                let steals = matches!(
                    a,
                    Action::PlaySlyDeal { .. } | Action::PlayForcedDeal { .. } | Action::PlayDealBreaker { .. }
                        | Action::PlaySuperSlyDeal { .. } | Action::PlayRepossession { .. } | Action::PlayMarketCrash { .. }
                );
                let hits = attack_targets(state, a);
                steals && (0..state.num_players).any(|o| hits[o] && state.players[o].complete_sets_count(&state.catalog) >= 2)
            }),
            Habit::Shield(bonus) => {
                let PendingDecision::RespondJsn { defender, jsn_count: 0, ref effect, .. } = state.decision else { return best };
                let cash = matches!(
                    effect,
                    PendingEffect::Heist | PendingEffect::TaxCollector | PendingEffect::UnfairTrade | PendingEffect::ForcedDebt
                );
                if defender != me || cash || mine.complete_sets_count(&state.catalog) < 2 {
                    return best;
                }
                lean(bonus, &|a| matches!(a, Action::PlayJsn { .. }))
            }
            Habit::Bluff(cost) => {
                let PendingDecision::RespondJsn { defender, jsn_count: 0, ref effect, .. } = state.decision else { return best };
                if defender != me || !matches!(legal[best], Action::PlayJsn { .. }) || !state.is_catastrophic_bomb(me, effect) {
                    return best;
                }
                let accept = legal.iter().position(|a| *a == Action::AcceptEffect);
                accept.filter(|&i| rating.scores[i] >= rating.scores[best] - cost).unwrap_or(best)
            }
            _ => best,
        }
    }
}

/// Playing styles: the tuned planner weights of a table, scaled as `(field, times, plus)`.
const STYLES: [(&str, &[(&str, f64, f64)]); 13] = [
    ("attack", &[("opp_table_weight", 1.5, 0.0), ("opp_two_sets_alarm", 1.5, 0.0)]),
    ("solo", &[("opp_table_weight", 0.65, 0.0)]),
    ("banker", &[("bank_slope_0", 1.4, 0.0), ("bank_slope_1", 1.4, 0.0), ("bank_slope_2", 1.4, 0.0), ("bank_tail", 1.4, 0.0)]),
    ("spender", &[("bank_slope_0", 0.7, 0.0), ("bank_slope_1", 0.7, 0.0), ("bank_slope_2", 0.7, 0.0), ("bank_tail", 0.7, 0.0)]),
    ("saver", &[("jsn_hold", 1.5, 0.0), ("jsn_reserve", 1.0, 6.0)]),
    ("blocker", &[("jsn_hold", 0.7, 0.0), ("jsn_reserve", 0.0, 0.0)]),
    ("keeper", &[("hand_value_scale", 1.25, 0.0)]),
    ("dumper", &[("hand_value_scale", 0.75, 0.0), ("empty_hand_bonus", 1.0, 16.0)]),
    ("patient", &[("hold_steal", 1.6, 0.0), ("hold_deal_breaker", 1.6, 0.0)]),
    ("bold", &[("second_set_exposure", 0.5, 0.0)]),
    ("shy", &[("second_set_exposure", 1.6, 0.0)]),
    ("leader", &[("leader_focus", 0.0, 1.0)]),
    ("spread", &[("leader_focus", 0.5, 0.0)]),
];

/// `base` bent to the named style.
pub(super) fn style(name: &str, base: &ApexProfile) -> Option<ApexProfile> {
    let (_, changes) = STYLES.iter().find(|(n, _)| *n == name)?;
    changes.iter().try_fold(base.clone(), |p, &(field, times, plus)| bend(&p, field, times, plus))
}

/// `base` with one weight scaled and shifted.
pub(super) fn bend(base: &ApexProfile, field: &str, times: f64, plus: f64) -> Option<ApexProfile> {
    let mut v = base.to_vec();
    let i = APEX_PROFILE_FIELD_NAMES.iter().position(|n| *n == field)?;
    v[i] = v[i] * times + plus;
    Some(base.with_vec(&v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_style_changes_every_table() {
        for (name, changes) in STYLES {
            for (rules, players) in [Ruleset::Classic, Ruleset::NoMercy].into_iter().flat_map(|r| (2..=4).map(move |p| (r, p))) {
                let base = ApexProfile::for_table(rules, players);
                let bent = style(name, &base).unwrap();
                let changed = base.to_vec().iter().zip(bent.to_vec()).filter(|(a, b)| **a != *b).count();
                assert!((1..=changes.len()).contains(&changed), "{name} {rules:?} {players}");
            }
        }
        assert!(style("nobody", &ApexProfile::for_table(Ruleset::Classic, 2)).is_none());
    }
}
