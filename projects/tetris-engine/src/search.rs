use std::cmp::Reverse;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::board::WIDTH;
use crate::eval::{evaluate_with, Earned, EvalBreakdown, Weights, WEIGHTS};
use crate::piece::Piece;
use crate::reach::{branches, lock, placements, Move, Placement, Reach};
use crate::state::GameState;

/// Returns true once the search should end.
pub type Stop<'a> = &'a mut dyn FnMut() -> bool;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SearchConfig {
    /// Placements to look ahead. The search stops earlier once the visible pieces run out.
    pub depth: u8,
    /// Lines of play kept at each depth. Every first move keeps at least one.
    pub width: usize,
    /// Stops once this many placements have been evaluated.
    pub nodes: u64,
    /// Time that passes before each lock, which decides when queued garbage rises.
    pub ms_per_piece: u32,
    /// When unknown garbage rises, this many holes are tried and their scores averaged. Moves
    /// before that are chosen without knowing the hole.
    pub hole_samples: u8,
    /// If a final position is unstable, every line is played on for this many more placements,
    /// but never past the visible pieces.
    pub extension: u8,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self {
            depth: 5,
            width: 200,
            nodes: u64::MAX,
            ms_per_piece: 600,
            hole_samples: 3,
            extension: 2,
        }
    }
}

impl SearchConfig {
    /// What the Arcade coach searches with, as in `PRESETS` of its `wasm-coach.js`: `live` during
    /// play and in drills, `review` for the game review, which that file calls `deep`.
    pub fn preset(name: &str) -> Option<Self> {
        match name {
            "live" => Some(Self { depth: 3, width: 60, extension: 1, ..Self::default() }),
            "review" => Some(Self { depth: 5, width: 200, extension: 2, ..Self::default() }),
            _ => None,
        }
    }

    /// Refuses settings that make no sense or could run without end. `search` itself does not ask.
    pub fn check(&self) -> Result<(), &'static str> {
        let problems = [
            (self.depth == 0 || self.depth > 32, "depth must be 1 to 32"),
            (self.width == 0, "width must be at least 1"),
            (self.extension > 32, "extension is above 32"),
            (usize::from(self.hole_samples) > WIDTH, "hole_samples is above 10"),
        ];
        problems.iter().find(|problem| problem.0).map_or(Ok(()), |problem| Err(problem.1))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RootMove {
    pub placement: Placement,
    /// The best play found from here, averaged over the guessed holes.
    pub eval: EvalBreakdown,
    /// That play under the first guess, up to the search depth.
    pub line: Vec<Move>,
}

/// The last completed depth of a search.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Report {
    pub depth: u8,
    pub nodes: u64,
    /// Every legal first move, best first. All are scored after equally many placements.
    pub moves: Vec<RootMove>,
}

/// Two first moves searched separately with the same settings, to the same depth.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Choice {
    pub depth: u8,
    /// Placements behind each score: `depth` plus any that an unstable position was played on for.
    pub horizon: u16,
    /// Placements evaluated for `best` and for `played`. `SearchConfig::nodes` limits each.
    pub nodes: [u64; 2],
    pub best: RootMove,
    pub played: RootMove,
}

/// Looks one placement deeper at a time until a limit is reached or `stop` returns true, which is
/// asked before each placement is evaluated. A depth cut short is thrown away, so `None` means that
/// not even one depth was finished or that there is nothing to place. Nothing hidden is used:
/// neither unrevealed pieces nor the generator that will draw the garbage holes.
pub fn search(state: &GameState, config: &SearchConfig, stop: Stop) -> Option<Report> {
    search_with(state, config, &WEIGHTS, stop)
}

/// `search` with other weights, which must be `Weights::within_limits`.
pub fn search_with(
    state: &GameState,
    config: &SearchConfig,
    weights: &Weights,
    stop: Stop,
) -> Option<Report> {
    let mut search = Search { weights, ..Search::new(state, config, placements(state)) };
    let mut report = None;
    while search.grow(stop).is_some() {
        let extra = if search.is_unstable() { search.spare() } else { 0 };
        let Some(deeper) = search.finish(extra, stop) else { break };
        report = Some(deeper);
    }
    report
}

/// Compares what was played with the best move `search` finds. Both are then searched alone to
/// the same depth, each with the whole budget in `config`. If the played move comes out ahead, it
/// is also the best. `None` if the move is illegal or not one depth was finished for both.
pub fn analyze_choice(
    state: &GameState,
    played: &Move,
    config: &SearchConfig,
    stop: Stop,
) -> Option<Choice> {
    let state = &concealed(state);
    let mut report = search(state, config, stop)?;
    let result = played.play(state, 0)?;
    let same = |root: &RootMove| root.placement.choice.play(state, 0).as_ref() == Some(&result);
    let played = report.moves.iter().find(|root| same(root))?.placement.clone();
    let best = report.moves.swap_remove(0).placement;
    let [mut best, mut played] = [best, played].map(|root| Search::new(state, config, vec![root]));
    let mut choice = None;
    while best.grow(stop).and_then(|()| played.grow(stop)).is_some() {
        let unstable = best.is_unstable() || played.is_unstable();
        let extra = if unstable { best.spare() } else { 0 };
        let (Some(first), Some(second)) = (best.finish(extra, stop), played.finish(extra, stop))
        else {
            break;
        };
        let (depth, nodes) = (first.depth, [first.nodes, second.nodes]);
        let [mut best, played] = [first, second].map(|mut report| report.moves.remove(0));
        if played.eval.score > best.eval.score {
            best = played.clone();
        }
        let horizon = u16::from(depth) + extra as u16;
        choice = Some(Choice { depth, horizon, nodes, best, played });
    }
    choice
}

pub(crate) fn concealed(state: &GameState) -> GameState {
    let mut state = state.clone();
    state.garbage.conceal();
    state
}

const CRITICAL_DANGER: i32 = 50;
const READY_T_SLOT: i32 = 3;

struct Node {
    state: GameState,
    /// Gained by the last placement, and by the best way here in total.
    gained: EvalBreakdown,
    earned: Earned,
    /// Includes everything earned on the way.
    eval: EvalBreakdown,
    /// Some first move cannot be scored without this state.
    needed: bool,
    /// Equal for equal states of one layer.
    id: usize,
}

impl Node {
    /// Garbage about to rise, a T ready for its slot, or a stack near the top.
    fn is_unstable(&self, ms: u32) -> bool {
        let state = &self.state;
        let rising = state.garbage.batches().next().is_some_and(|batch| batch.grace_ms <= ms);
        let has_t = state.hold == Some(Piece::T)
            || state.active.is_some_and(|active| active.piece == Piece::T);
        let counts = &self.eval.counts;
        state.top_out.is_none()
            && (rising
                || (has_t && counts.tspin_slot_potential >= READY_T_SLOT)
                || counts.nonlinear_height_danger >= CRITICAL_DANGER)
    }
}

/// One placement and the states it can lead to: several when unknown garbage rises, else one.
struct Candidate {
    parent: usize,
    /// `None` keeps a lost game in place.
    choice: Option<Move>,
    worlds: Vec<Node>,
    eval: EvalBreakdown,
}

/// A candidate whose states are all in the next layer, with what each one gained.
struct Edge {
    parent: usize,
    choice: Option<Move>,
    worlds: Vec<(usize, EvalBreakdown)>,
}

type Value = (EvalBreakdown, Vec<Move>);

/// The kinds of play that each keep a share of the beam, ranked by their own points.
const STYLES: [fn(&EvalBreakdown) -> i32; 4] = [
    |e| e.points.nonlinear_height_danger + e.points.garbage_access_depth + e.points.cancelled_lines,
    |e| e.points.attack_sent + e.points.pc_bonus + e.points.b2b_bonus + e.points.combo_bonus,
    |e| e.points.tspin_slot_potential,
    |e| e.points.covered_holes + e.points.hole_cover_depth + e.points.bumpiness,
];

/// A beam search over distinct states. Every way to reach a state is kept, so its value counts
/// for all of them.
struct Search<'a> {
    config: &'a SearchConfig,
    weights: &'a Weights,
    start: GameState,
    roots: Vec<Placement>,
    layer: Vec<Node>,
    /// The size of each layer before the last and the edges out of it, starting with the roots.
    edges: Vec<(usize, Vec<Edge>)>,
    /// Placements that every line can make with the visible pieces.
    visible: usize,
    nodes: u64,
}

impl<'a> Search<'a> {
    fn new(state: &GameState, config: &'a SearchConfig, roots: Vec<Placement>) -> Self {
        // Holding into an empty slot uses up one more preview.
        let visible = (state.queue.len() + usize::from(state.hold.is_some())).max(1);
        let (weights, layer, edges) = (&WEIGHTS, Vec::new(), Vec::new());
        Self { config, weights, start: concealed(state), roots, layer, edges, visible, nodes: 0 }
    }

    fn is_unstable(&self) -> bool {
        self.layer.iter().any(|node| node.is_unstable(self.config.ms_per_piece))
    }

    /// Placements that every line can still be played on for.
    fn spare(&self) -> usize {
        (self.visible - self.edges.len()).min(self.config.extension.into())
    }

    /// Locks `piece` and evaluates the result, once for each guess if an unknown hole rises.
    fn place(
        &mut self,
        (state, earned): (&GameState, Earned),
        (parent, choice): (usize, Move),
        stop: Stop,
    ) -> Option<Candidate> {
        let guesses = usize::from(self.config.hole_samples.max(1));
        let mut worlds = Vec::with_capacity(1);
        for guess in 0..guesses {
            if self.nodes >= self.config.nodes || stop() {
                return None;
            }
            self.nodes += 1;
            let mut next = state.clone();
            next.garbage.guess_holes(guess, guesses, &state.rules);
            let outcome = lock(&mut next, choice.piece, self.config.ms_per_piece)?;
            next.garbage.forget_guesses(&state.garbage, outcome.garbage_risen, &state.rules);
            let gained = Earned::default().plus(&outcome).breakdown();
            let gained = EvalBreakdown::scored(gained.counts, self.weights);
            let earned = earned.plus(&outcome);
            let eval = evaluate_with(&next, earned, self.weights);
            worlds.push(Node { state: next, gained, earned, eval, needed: false, id: 0 });
            if !state.garbage.is_unknown(outcome.garbage_risen) {
                break;
            }
        }
        let eval = EvalBreakdown::mean(worlds.iter().map(|node| node.eval));
        Some(Candidate { parent, choice: Some(choice), worlds, eval })
    }

    fn expand(
        &mut self,
        from: (&GameState, Earned),
        parent: usize,
        stop: Stop,
    ) -> Option<Vec<Candidate>> {
        let mut found = Vec::with_capacity(64);
        for (hold, state, active) in branches(from.0) {
            for piece in Reach::landings_with(&state.rules, &state.board, active) {
                found.push(self.place((&state, from.1), (parent, Move { hold, piece }), stop)?);
            }
        }
        Some(found)
    }

    /// Adds one layer. After `None` from here or from `finish` the search is over.
    fn grow(&mut self, stop: Stop) -> Option<()> {
        if self.edges.len() == self.visible.min(self.config.depth.max(1).into()) {
            return None;
        }
        let mut found = Vec::new();
        let layer = std::mem::take(&mut self.layer);
        let mut needed: Vec<bool> = layer.iter().map(|node| node.needed).collect();
        if self.edges.is_empty() {
            needed = vec![true; self.roots.len()];
            for root in 0..self.roots.len() {
                let choice = self.roots[root].choice;
                let (_, state, _) = branches(&self.start).find(|branch| branch.0 == choice.hold)?;
                found.push(self.place((&state, Earned::default()), (root, choice), stop)?);
            }
        }
        for (parent, mut node) in layer.into_iter().enumerate() {
            if node.state.top_out.is_some() {
                node.gained = EvalBreakdown::lost_earlier(self.weights);
                node.eval = node.eval.plus(&node.gained);
                let eval = node.eval;
                found.push(Candidate { parent, choice: None, worlds: vec![node], eval });
            } else {
                found.extend(self.expand((&node.state, node.earned), parent, stop)?);
            }
        }
        let (next, edges) = select(found, &needed, self.config.width);
        self.layer = next;
        self.edges.push((needed.len(), edges));
        Some(())
    }

    /// Scores a state after exactly `extra` more placements, taking the best-looking one each time.
    fn play_on(&mut self, state: &GameState, extra: usize, stop: Stop) -> Option<EvalBreakdown> {
        if extra == 0 || state.top_out.is_some() {
            let eval = evaluate_with(state, Earned::default(), self.weights);
            let lost = EvalBreakdown::lost_earlier(self.weights);
            return Some((0..extra).fold(eval, |eval, _| eval.plus(&lost)));
        }
        let next = self.expand((state, Earned::default()), 0, stop)?;
        let best = next.into_iter().min_by_key(|next| Reverse(next.eval.score))?;
        let mut evals = Vec::with_capacity(best.worlds.len());
        for node in &best.worlds {
            evals.push(node.gained.plus(&self.play_on(&node.state, extra - 1, stop)?));
        }
        Some(EvalBreakdown::mean(evals.into_iter()))
    }

    /// Scores every first move. Each choice takes the best option for the state it is made in, and
    /// a rise averages over its guesses, so no choice can depend on a hole that is still unknown.
    fn finish(&mut self, extra: usize, stop: Stop) -> Option<Report> {
        let layer = std::mem::take(&mut self.layer);
        let mut values = Vec::with_capacity(layer.len());
        for node in &layer {
            values.push(Some((self.play_on(&node.state, extra, stop)?, Vec::new())));
        }
        self.layer = layer;
        for (parents, edges) in self.edges.iter().rev() {
            let mut better: Vec<Option<Value>> = vec![None; *parents];
            for edge in edges {
                let worlds = edge.worlds.iter().map(|&(child, gained)| {
                    values[child].as_ref().map(|value| gained.plus(&value.0))
                });
                let Some(worlds) = worlds.collect::<Option<Vec<_>>>() else { continue };
                let eval = EvalBreakdown::mean(worlds.into_iter());
                let slot = &mut better[edge.parent];
                if slot.as_ref().is_none_or(|old| eval.score > old.0.score) {
                    let rest = values[edge.worlds[0].0].iter().flat_map(|value| &value.1);
                    *slot = Some((eval, edge.choice.iter().chain(rest).copied().collect()));
                }
            }
            values = better;
        }
        let moves = self.roots.iter().zip(values).map(|(placement, value)| {
            value.map(|(eval, line)| RootMove { placement: placement.clone(), eval, line })
        });
        let mut moves = moves.collect::<Option<Vec<_>>>().filter(|moves| !moves.is_empty())?;
        // The sort is stable, so equal scores stay in the order `placements` lists them.
        moves.sort_by_key(|root| Reverse(root.eval.score));
        Some(Report { depth: self.edges.len() as u8, nodes: self.nodes, moves })
    }
}

/// Picks the states of the next layer. The best follow-up of every needed state comes first, so
/// each first move can always be scored. Then half the width goes by score, an eighth to each
/// style, and whatever is left by score again. Only identical states merge.
fn select(mut found: Vec<Candidate>, needed: &[bool], width: usize) -> (Vec<Node>, Vec<Edge>) {
    found.sort_by_key(|next| Reverse(next.eval.score));
    let mut ids = HashMap::with_capacity(found.len());
    for node in found.iter_mut().flat_map(|next| &mut next.worlds) {
        let new = ids.len();
        node.id = *ids.entry(node.state.key()).or_insert(new);
    }
    let mut picked = vec![false; ids.len()];
    let mut count = 0;
    let mut pick = |next: &Candidate| {
        for node in &next.worlds {
            count += usize::from(!std::mem::replace(&mut picked[node.id], true));
        }
        count
    };
    let mut open = needed.to_vec();
    let mut needed = vec![false; ids.len()];
    let mut filled = 0;
    for next in &found {
        if std::mem::replace(&mut open[next.parent], false) {
            filled = pick(next);
            next.worlds.iter().for_each(|node| needed[node.id] = true);
        }
    }
    let mut fill = |ranked: &[&Candidate], limit: usize| {
        for next in ranked {
            if filled >= limit {
                break;
            }
            filled = pick(next);
        }
        filled
    };
    let by_score: Vec<&Candidate> = found.iter().collect();
    let mut total = fill(&by_score, width / 2);
    for style in STYLES {
        let mut ranked = by_score.clone();
        ranked.sort_by_key(|next| Reverse(style(&next.eval)));
        total = fill(&ranked, (total + width / 8).min(width));
    }
    fill(&by_score, width);

    let (mut layer, mut edges) = (Vec::new(), Vec::new());
    let mut slots = vec![None; ids.len()];
    for Candidate { parent, choice, worlds, .. } in found {
        if !worlds.iter().all(|node| picked[node.id]) {
            continue;
        }
        let worlds = worlds.into_iter().map(|node| {
            let (id, gained) = (node.id, node.gained);
            let slot = *slots[id].get_or_insert_with(|| {
                layer.push(Node { needed: needed[id], ..node });
                layer.len() - 1
            });
            (slot, gained)
        });
        edges.push(Edge { parent, choice, worlds: worlds.collect() });
    }
    (layer, edges)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eval::evaluate;
    use crate::{Action, Rules};

    #[test]
    fn the_longest_horizon_does_not_overflow() {
        let mut state = GameState::new(Rules::tetris_friends(), 1);
        state.queue.extend([Piece::O; 256]);
        state.spawn(Piece::O);
        // More garbage than can rise at one lock keeps the position unstable, so it is played on.
        state.apply(Action::Receive { lines: 16, hole_hint: Some(0) }).unwrap();
        let config = SearchConfig { depth: 1, width: 1, extension: u8::MAX, ..Default::default() };
        let played = placements(&state)[0].choice;
        let choice = analyze_choice(&state, &played, &config, &mut || false).unwrap();
        assert_eq!((choice.depth, choice.horizon), (1, 256));
    }

    #[test]
    fn only_identical_states_merge_and_the_richer_line_survives() {
        let mut base = GameState::new(Rules::tetris_friends(), 1);
        for piece in Piece::ALL {
            base.apply(Action::Reveal(piece)).unwrap();
        }
        base.apply(Action::Receive { lines: 4, hole_hint: Some(2) }).unwrap();
        let edits: [fn(&mut GameState); 7] = [
            |_| {},
            |g| g.b2b = 1,
            |g| g.b2b = 2,
            |g| g.combo = 3,
            |g| g.hold = Some(Piece::I),
            |g| assert!(g.apply(Action::Elapse { ms: 1 }).is_ok()),
            |g| assert!(g.apply(Action::Receive { lines: 1, hole_hint: Some(3) }).is_ok()),
        ];
        let node = |sent: i32, edit: fn(&mut GameState)| {
            let mut state = base.clone();
            edit(&mut state);
            let earned = Earned { sent, ..Earned::default() };
            let (eval, gained) = (evaluate(&state, earned), earned.breakdown());
            let node = Node { state, gained, earned, eval, needed: false, id: 0 };
            Candidate { parent: 0, choice: None, worlds: vec![node], eval }
        };
        let found = [0, 5, 1].into_iter().flat_map(|sent| edits.map(|edit| node(sent, edit)));
        let (kept, edges) = select(found.collect(), &[true], 1000);
        assert_eq!((kept.len(), edges.len()), (edits.len(), 3 * edits.len()));
        assert!(kept.iter().all(|node| node.earned.sent == 5));
    }
}
