import PokeGame from './PokeGame.jsx';
import Doneness from './Doneness.jsx';
import { BeefGuidance } from './Evidence.jsx';
import { FIRST_SIDE_S, FLIP_S, frozenCurves, frozenPlan } from './frozen.js';
import { toC, toF } from '../sousvide/SousVideApp.jsx';

// A steak from the freezer to a very hot pan, after @ash.atethat's video. The times and
// temperatures are ours (frozen.js); the video gives none.
const VIDEO = 'https://www.tiktok.com/@ash.atethat/video/7724859792476392718';
const MM_PER_IN = 25.4;
const EIGHTH = MM_PER_IN / 8;
// From here the pan alone can take over half an hour on high heat, so the oven finishes it.
const thick = ({ mm }) => mm > 1.5 * MM_PER_IN - 1;
const BROWN_S = 90; // a side, before the oven
const USDA_C = toC(145);

// The last thing to do and the next one, in seconds since it hit the pan.
export function cue(form, seconds) {
  const todo = thick(form) ? [{ at: BROWN_S, text: 'Flip' }, { at: 2 * BROWN_S, text: 'Into the 275°F oven' }]
    : [1, 2].map((side) => ({ at: side * FIRST_SIDE_S, text: 'Flip' }));
  if (!thick(form)) {
    const turn = Math.floor((seconds - todo[1].at) / FLIP_S);
    if (turn >= 0) [turn, turn + 1].forEach((n) => n > 0 && todo.push({ at: todo[1].at + n * FLIP_S, text: 'Flip' }));
  }
  const last = todo.findLast(({ at }) => at <= seconds);
  return { last: last && { ...last, text: `${last.text}!` }, next: todo.find(({ at }) => at > seconds) };
}

const Choices = ({ form, setForm }) => (
  <div className="pk-choices"><Doneness showLabel={false} value={form.target} onChange={(target) => setForm({ ...form, target })} /></div>
);

function Help({ form }) {
  return (
    <ul>
      <li>Boneless, straight from the freezer. Pat it dry. Cast iron, as hot as it goes, oil across the bottom. It will splatter.</li>
      <li>{thick(form) ? 'Too thick for the pan alone. Brown it 90 seconds a side, then finish on a rack at 275°F.'
        : '2 minutes a side, then flip every minute. Keep the heat high.'} Rest it on a wire rack.</li>
      <li>Poke from the side, so the tip sits in the middle.</li>
      {!thick(form) && <li>It comes out early because it keeps climbing, 20°F or more. How much depends on your pan, so the last poke checks.</li>}
      <li><BeefGuidance lowOven={thick(form)} /></li>
      <li>Times are guesses until you poke. <a href="/chefs/science">How it works</a> · <a href={VIDEO} target="_blank" rel="noreferrer">Method: @ash.atethat</a></li>
    </ul>
  );
}

const game = {
  id: 'frozen', food: 'steak', name: 'Steak from frozen', Choices, Help, cue, frozen: true,
  form: { mm: MM_PER_IN, target: 54.5 },
  clean: ({ mm, target }) => ({ mm, target }),
  size: { min: 5 * EIGHTH, max: 2 * MM_PER_IN },
  raw: [-18, -18, -18, -18, -18, -18, -18, -18],
  start: 'It’s in the pan',
  heat: (form) => (thick(form) ? 'Very hot pan, then a 275°F oven' : 'Very hot pan'),
  scene: (form, seconds) => (thick(form) && seconds >= 2 * BROWN_S ? 'oven' : 'pan'),
  plan(form) {
    const doneF = Math.round(toF(form.target));
    // A few degrees under isn't worth another go in the pan, unless 145°F is the point.
    const okF = form.target < USDA_C ? doneF - 4 : doneF;
    if (thick(form)) return { pullF: doneF - 5, doneF, okF };
    const { pullC, minutes } = frozenPlan({ mm: form.mm, targetC: form.target });
    return { pullF: Math.round(toF(pullC)), doneF, okF, minutes };
  },
  curves: (form) => (thick(form) ? null : frozenCurves(form)),
  firstPoke: 0.9, // of the earliest it could be ready; before that the middle is often still frozen
  blindPoke: 2 * BROWN_S / 60 + 15, // Cook's Illustrated took 18 to 22 minutes in the oven
  againMin: 1,
  warn: ({ target }) => (target < USDA_C ? 'Below USDA’s 145°F. Prep and safety' : null),
  where: () => 'Thermometer in from the side',
  lines: {
    raw: ['brrr. bro is so frozen', 'let him cook', 'sizzle arc unlocked', 'it’s giving ice age', 'freezer burn? emotional',
      'erm. what the sizzle', 'skibidi sear', 'cold but not mid', 'only in ohio', 'thawing my feelings'],
    near: ['lowkey almost him', 'chat, am i cooked?', 'medium rizz', 'aura rising', 'steak so sigma'],
    flip: 'FLIP ME FLIP ME',
  },
};

export default function FrozenApp() { return <PokeGame game={game} />; }
