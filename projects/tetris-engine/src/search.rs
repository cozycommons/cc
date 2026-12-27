use std::cmp::Reverse;
use std::collections::HashSet;

use crate::eval::{evaluate, Earned, EvalBreakdown};
use crate::piece::Piece;
use crate::reach::{branches, lock, placements, Move, Placement, Reach};
use crate::state::{GameState, LockOutcome};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchConfig {
    /// Placements to look ahead. The search stops earlier once the visible pieces run out.
    pub depth: u8,
    /// Lines of play kept at each depth. Every first move keeps at least one.
    pub width: usize,
    /// Stops once this many placements have been evaluated.
    pub nodes: u64,
    /// Time that passes before each lock, which decides when queued garbage rises.
    pub ms_per_piece: u32,
    /// Unknown garbage holes are guessed this many times and the scores averaged.
    pub hole_samples: u8,
    /// How many extra placements an unstable final position is played on for.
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RootMove {
    pub placement: Placement,
    /// The end of the best line found, averaged over the garbage guesses.
    pub eval: EvalBreakdown,
    /// That line under the first guess, this move included. It runs past the search
    /// depth when the position there was unstable.
    pub line: Vec<Move>,
}

/// The last completed depth of a search.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub depth: u8,
    pub nodes: u64,
    /// Every legal first move, best first. Where two of them lead to the same position only one is
    /// followed further, so past depth 2 the scores behind the best are lower bounds.
    pub moves: Vec<RootMove>,
}

/// Two first moves searched separately with the same settings, to the same depth.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub depth: u8,
    pub nodes: u64,
    pub best: RootMove,
    pub played: RootMove,
}

/// Looks one placement deeper at a time until a limit is reached or `stop` returns true, which is
/// asked before each expansion. A depth cut short is thrown away, so `None` means that not even
/// one depth was finished or that there is nothing to place. Nothing hidden is used: neither unrevealed pieces nor the generator
/// that will draw the garbage holes.
pub fn search(
    state: &GameState,
    config: &SearchConfig,
    stop: &mut dyn FnMut() -> bool,
) -> Option<Report> {
    let mut search = Search::new(state, config, placements(state));
    let mut report = None;
    while let Some(deeper) = search.deepen(stop) {
        report = Some(deeper);
    }
    report
}

/// Compares what was played with the best move `search` finds. Both are then searched alone, each
/// with the whole budget in `config`. If the played move comes out ahead, it is also the best.
/// `None` if the move is illegal or `stop` came before both finished one depth.
pub fn analyze_choice(
    state: &GameState,
    played: &Move,
    config: &SearchConfig,
    stop: &mut dyn FnMut() -> bool,
) -> Option<Choice> {
    let mut report = search(state, config, stop)?;
    let result = played.play(state, 0)?;
    let same = |root: &RootMove| root.placement.choice.play(state, 0).as_ref() == Some(&result);
    let played = report.moves.iter().find(|root| same(root))?.placement.clone();
    let best = report.moves.swap_remove(0).placement;
    let mut searches = [best, played].map(|root| Search::new(state, config, vec![root]));
    let mut choice = None;
    while let [Some(mut best), Some(mut played)] =
        searches.each_mut().map(|search| search.deepen(stop))
    {
        let nodes = report.nodes + best.nodes + played.nodes;
        let (mut best, played) = (best.moves.remove(0), played.moves.remove(0));
        if played.eval.score > best.eval.score {
            best = played.clone();
        }
        choice = Some(Choice { depth: searches[0].depth, nodes, best, played });
    }
    choice
}

const CRITICAL_DANGER: i32 = 50;
const READY_T_SLOT: i32 = 3;

#[derive(Clone)]
struct Node {
    state: GameState,
    earned: Earned,
    eval: EvalBreakdown,
    root: usize,
    step: usize,
}

impl Node {
    fn is_over(&self) -> bool {
        self.state.top_out.is_some()
    }

    /// Garbage about to rise, a T ready for its slot, or a stack near the top.
    fn is_unstable(&self, ms: u32) -> bool {
        let state = &self.state;
        let rising = state.garbage.batches().next().is_some_and(|batch| batch.grace_ms <= ms);
        let has_t = state.hold == Some(Piece::T)
            || state.active.is_some_and(|active| active.piece == Piece::T);
        let counts = &self.eval.counts;
        rising
            || (has_t && counts.tspin_slot_potential >= READY_T_SLOT)
            || counts.nonlinear_height_danger >= CRITICAL_DANGER
    }
}

/// The kinds of play that each keep a share of the beam, ranked by their own points.
const STYLES: [fn(&EvalBreakdown) -> i32; 4] = [
    |e| e.points.nonlinear_height_danger + e.points.garbage_access_depth + e.points.cancelled_lines,
    |e| e.points.attack_sent + e.points.pc_bonus + e.points.b2b_bonus + e.points.combo_bonus,
    |e| e.points.tspin_slot_potential,
    |e| e.points.covered_holes + e.points.hole_cover_depth + e.points.bumpiness,
];

struct Meter<'a> {
    nodes: u64,
    limit: u64,
    stop: &'a mut dyn FnMut() -> bool,
}

impl Meter<'_> {
    fn check(&mut self) -> Option<()> {
        (self.nodes < self.limit && !(self.stop)()).then_some(())
    }
}

struct Search<'a> {
    config: &'a SearchConfig,
    roots: Vec<Placement>,
    beams: Vec<Beam>,
    depth: u8,
    max_depth: u8,
    nodes: u64,
}

impl<'a> Search<'a> {
    fn new(state: &GameState, config: &'a SearchConfig, roots: Vec<Placement>) -> Self {
        let unknown_holes = state.garbage.batches().any(|batch| batch.hole_hint.is_none());
        let samples = if unknown_holes { config.hole_samples.max(1) } else { 1 };
        // Holding into an empty slot uses up one more preview, and all lines must be equally long.
        let visible = state.queue.len() + usize::from(state.hold.is_some());
        let max_depth = visible.clamp(1, config.depth.max(1).into()) as u8;
        let beams = (1..=samples).map(|sample| Beam::new(state, sample)).collect();
        Self { config, roots, beams, depth: 0, max_depth, nodes: 0 }
    }

    /// Finishes one more depth, or returns `None` and must not be used again.
    fn deepen(&mut self, stop: &mut dyn FnMut() -> bool) -> Option<Report> {
        if self.depth == self.max_depth || self.roots.is_empty() {
            return None;
        }
        let mut meter = Meter { nodes: self.nodes, limit: self.config.nodes, stop };
        let mut leaves: Vec<Vec<Node>> = Vec::with_capacity(self.beams.len());
        for beam in &mut self.beams {
            leaves.push(beam.deepen(self.config, &self.roots, &mut meter)?);
        }
        self.nodes = meter.nodes;
        self.depth += 1;
        let mut moves: Vec<_> = (0..self.roots.len())
            .map(|root| {
                let evals: Vec<_> = leaves.iter().map(|beam| beam[root].eval).collect();
                RootMove {
                    placement: self.roots[root].clone(),
                    eval: EvalBreakdown::mean(&evals),
                    line: self.beams[0].line(leaves[0][root].step),
                }
            })
            .collect();
        // The sort is stable, so equal scores stay in the order `placements` lists them.
        moves.sort_by_key(|root| Reverse(root.eval.score));
        Some(Report { depth: self.depth, nodes: self.nodes, moves })
    }
}

/// One beam search under one guess at the garbage holes.
struct Beam {
    start: GameState,
    layer: Vec<Node>,
    /// Every move tried, with the step before it. Step zero is the start.
    steps: Vec<(usize, Option<Move>)>,
}

impl Beam {
    fn new(state: &GameState, sample: u8) -> Self {
        let mut start = state.clone();
        start.garbage.conceal(sample.into());
        Self { start, layer: Vec::new(), steps: vec![(0, None)] }
    }

    fn line(&self, mut step: usize) -> Vec<Move> {
        let mut line = Vec::new();
        while let (parent, Some(choice)) = self.steps[step] {
            line.push(choice);
            step = parent;
        }
        line.reverse();
        line
    }

    fn add(
        &mut self,
        (root, parent, earned): (usize, usize, Earned),
        choice: Move,
        (state, outcome): (GameState, LockOutcome),
    ) -> Node {
        self.steps.push((parent, Some(choice)));
        let earned = earned.plus(&outcome);
        let eval = evaluate(&state, earned);
        Node { state, earned, eval, root, step: self.steps.len() - 1 }
    }

    fn expand(
        &mut self,
        node: &Node,
        ms: u32,
        meter: &mut Meter,
        out: &mut Vec<Node>,
    ) -> Option<()> {
        meter.check()?;
        let before = out.len();
        for (hold, state, active) in branches(&node.state) {
            for piece in Reach::landings_from(&state.board, active) {
                let mut next = state.clone();
                let outcome = lock(&mut next, piece, ms)?;
                let from = (node.root, node.step, node.earned);
                out.push(self.add(from, Move { hold, piece }, (next, outcome)));
            }
        }
        meter.nodes += (out.len() - before) as u64;
        Some(())
    }

    /// Returns the best leaf of every first move at the next depth.
    fn deepen(
        &mut self,
        config: &SearchConfig,
        roots: &[Placement],
        meter: &mut Meter,
    ) -> Option<Vec<Node>> {
        let ms = config.ms_per_piece;
        let mut found = Vec::new();
        if self.layer.is_empty() {
            meter.check()?;
            for (root, placement) in roots.iter().enumerate() {
                let played = placement.choice.play(&self.start, ms)?;
                found.push(self.add((root, 0, Earned::default()), placement.choice, played));
            }
            meter.nodes += roots.len() as u64;
        }
        for mut node in std::mem::take(&mut self.layer) {
            if node.is_over() {
                // Each depth missed makes a loss worse.
                node.eval = node.eval.adjusted(|counts| counts.top_out += 1);
                found.push(node);
            } else {
                self.expand(&node, ms, meter, &mut found)?;
            }
        }
        self.layer = select(found, roots.len(), config.width);

        let mut best: Vec<Option<Node>> = vec![None; roots.len()];
        for index in 0..self.layer.len() {
            let mut leaf = self.layer[index].clone();
            for extra in 1..=config.extension {
                if leaf.is_over() {
                    leaf.eval = leaf.eval.adjusted(|counts| counts.top_out += 1);
                    continue;
                }
                if !leaf.is_unstable(ms) {
                    break;
                }
                let mut next = Vec::new();
                self.expand(&leaf, ms, meter, &mut next)?;
                let Some(better) = next.into_iter().min_by_key(|n| Reverse(n.eval.score)) else {
                    break;
                };
                leaf = better;
                leaf.eval = leaf.eval.adjusted(|counts| counts.extra_placements = extra.into());
            }
            let slot = &mut best[leaf.root];
            if slot.as_ref().is_none_or(|old| leaf.eval.score > old.eval.score) {
                *slot = Some(leaf);
            }
        }
        best.into_iter().collect()
    }
}

/// Picks the next layer: the best line of every first move, then distinct states only. Half the
/// width goes by score, an eighth to each style, and whatever is left by score again.
fn select(found: Vec<Node>, roots: usize, width: usize) -> Vec<Node> {
    let mut order: Vec<usize> = (0..found.len()).collect();
    order.sort_by_key(|&i| Reverse(found[i].eval.score));
    let mut picked = vec![false; found.len()];
    let mut count = 0;
    let mut has_line = vec![false; roots];
    for &i in &order {
        if !std::mem::replace(&mut has_line[found[i].root], true) {
            picked[i] = true;
            count += 1;
        }
    }
    // The best line to a state comes first, and what follows depends on the state alone.
    let mut seen = HashSet::with_capacity(order.len());
    order.retain(|&i| !found[i].is_over() && seen.insert(found[i].state.key()));

    let mut take = |ranked: &[usize], limit: usize| {
        for &i in ranked {
            if count >= limit {
                break;
            }
            count += usize::from(!std::mem::replace(&mut picked[i], true));
        }
        count
    };
    let mut filled = take(&order, width / 2);
    for style in STYLES {
        let mut ranked = order.clone();
        ranked.sort_by_key(|&i| Reverse(style(&found[i].eval)));
        filled = take(&ranked, (filled + width / 8).min(width));
    }
    take(&order, width);
    let mut keep = picked.into_iter();
    found.into_iter().filter(|_| keep.next() == Some(true)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Action, Rules};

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
            Node { eval: evaluate(&state, earned), state, earned, root: 0, step: 0 }
        };
        let found = [0, 5, 1].into_iter().flat_map(|sent| edits.map(|edit| node(sent, edit)));
        let kept = select(found.collect(), 1, 1000);
        assert_eq!(kept.len(), edits.len());
        assert!(kept.iter().all(|node| node.earned.sent == 5));
    }
}
