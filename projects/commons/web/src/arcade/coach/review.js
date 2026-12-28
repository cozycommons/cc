import {isMistake} from './coach-rules.js';

const GRADES = {blunder: ['blunder', 'blunders'], mistake: ['mistake', 'mistakes'], inaccuracy: ['inaccuracy', 'inaccuracies']};
const cost = ({report}) => report.estimated_advantage.score_delta;

/** How many moves of each costly grade there are, worst first. */
export function tally(moves) {
  return Object.entries(GRADES).flatMap(([grade, [one, many]]) => {
    const n = moves.filter(({report}) => report.estimated_advantage.grade === grade).length;
    return n ? [`${n} ${n === 1 ? one : many}`] : [];
  }).join(', ');
}

/** Where a review opens: the first mistake, or the costliest move of a game without one. */
export function firstStop(moves) {
  const mistake = moves.findIndex(({report}) => isMistake(report));
  if (mistake >= 0) return mistake;
  return moves.reduce((most, move, at) => cost(move) > cost(moves[most]) ? at : most, 0);
}

/** The piece next to `at` in direction `by`, or the nearest mistake that way. Stays put if there is none. */
export function stepFrom(moves, at, {by, mistakes}) {
  for (let to = at + by; to >= 0 && to < moves.length; to += by) {
    if (!mistakes || isMistake(moves[to].report)) return to;
  }
  return at;
}

const KEYS = {'[': {by: -1, mistakes: true}, ']': {by: 1, mistakes: true}, ArrowLeft: {by: -1}, ArrowRight: {by: 1}};
const OWN_KEYS = 'input, select, textarea, [contenteditable], [role=application], [role=dialog], [role=menu], [role=tablist]';

/** The step a key press asks for, or null if it belongs to a field, a widget or the browser. */
export function stepOf(event) {
  const step = Object.hasOwn(KEYS, event.key) ? KEYS[event.key] : null;
  if (!step || event.defaultPrevented || event.metaKey || event.target.closest?.(OWN_KEYS)) return null;
  // Many keyboards type a bracket with Option, or with AltGr, which counts as Ctrl and Alt.
  const modified = step.mistakes ? event.ctrlKey && !event.altKey : event.ctrlKey || event.altKey || event.shiftKey;
  return modified ? null : step;
}
