import PokeGame from './PokeGame.jsx';
import { FishGuidance } from './Evidence.jsx';
import { fishCurves, fishPlan } from './fish.js';
import { Segmented, toC } from '../sousvide/SousVideApp.jsx';

// A whole or butterflied fish at 425°F, after @brickitybrick.cooks' video. The times and
// temperatures are ours (fish.js); the video roasts "until done".
const VIDEO = 'https://www.tiktok.com/@brickitybrick.cooks/video/7720382056894663950';
const MM_PER_IN = 25.4;
const CUTS = [{ key: 'whole', name: 'Whole', mm: 1.5 * MM_PER_IN }, { key: 'butterflied', name: 'Opened flat', mm: 0.75 * MM_PER_IN }];
const DONENESS = [{ key: 135, name: 'Softer', label: 'Softer, 135°F' }, { key: 145, name: 'Fully cooked', label: 'Fully cooked, 145°F' }];

function Choices({ form, setForm }) {
  return (
    <div className="pk-choices">
      <Segmented label="Fish" showLabel={false} items={CUTS} value={form.cut}
        onChange={(cut) => setForm({ ...form, cut, mm: CUTS.find((c) => c.key === cut).mm })} />
      <Segmented label="Doneness" showLabel={false} items={DONENESS} value={form.doneF} onChange={(doneF) => setForm({ ...form, doneF })} />
    </div>
  );
}

function Help({ form }) {
  const whole = form.cut === 'whole';
  return (
    <ul>
      <li>Oven all the way to 425°F. Pat the fish dry{whole ? ' and cut a shallow crosshatch in both sides' : ', skin side down'}. Lined sheet pan.</li>
      <li>{whole ? 'Poke the thickest part, behind the head. Touch the backbone, then back off a little.'
        : 'Poke the thickest part from the side, so the tip sits in the middle.'}</li>
      <li>It comes out 5°F early and warms a little more as it rests. The last poke checks that it did.</li>
      <li><FishGuidance />{form.doneF < 145 && <p className="cc-help">Softer is below that. Some fish carry parasites, which cooking to 145°F or freezing first kills. Skip it if you’re pregnant,
        older, very young or have a weak immune system.</p>}</li>
      <li>Times are guesses until you poke. <a href="/chefs/science">How it works</a> · <a href={VIDEO} target="_blank" rel="noreferrer">Method: @brickitybrick.cooks</a></li>
    </ul>
  );
}

const game = {
  id: 'fish', food: 'fish', name: 'Whole roast fish', Choices, Help,
  form: { cut: 'whole', mm: CUTS[0].mm, doneF: 145 },
  clean: ({ cut, mm, doneF }) => ({ cut, mm, doneF }),
  size: { min: MM_PER_IN / 2, max: 2 * MM_PER_IN },
  raw: [4, 4, 4, 4, 4, 4, 4, 4],
  start: 'It’s in the oven',
  heat: () => '425°F oven',
  scene: () => 'oven',
  plan: ({ cut, mm, doneF }) => ({ pullF: doneF - 5, doneF, okF: doneF, minutes: fishPlan({ mm, cut, pullC: toC(doneF - 5) }).minutes }),
  curves: fishCurves,
  firstPoke: 0.6, // of the earliest it could be ready; later adds little
  againMin: 3,
  warn: ({ doneF }) => (doneF < 145 ? 'Below the FDA’s 145°F. Prep and safety' : null),
  where: ({ cut }) => (cut === 'whole' ? 'Thermometer in the thickest part' : 'Thermometer in from the side'),
  lines: {
    raw: ['i’m literally sushi rn', 'let me cook', 'no thoughts just 425°', 'it’s giving sauna', 'caught in 4k. and a net',
      'glub glub skibidi', 'erm. what the sizzle', 'my ohio is preheated', 'fin-ished? not yet', 'rizz loading'],
    near: ['lowkey almost him', 'chat, am i cooked?', 'golden brown arc', 'aura rising', 'sigma scales'],
  },
};

export default function FishApp() { return <PokeGame game={game} />; }
