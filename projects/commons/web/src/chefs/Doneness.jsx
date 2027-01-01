import { Segmented, fmtF, shade } from '../sousvide/SousVideApp.jsx';

// The center after the rest. roast.MAX_TARGET_C is 63: past that the oven model's wet surface would cap it.
const DONENESS = [{ c: 51.5, name: 'Rare' }, { c: 54.5, name: 'Medium rare' }, { c: 57.5, name: 'Medium' },
  { c: 63, name: 'Medium well' }];

export default function Doneness({ value, onChange, showLabel }) {
  return (
    <Segmented label="Doneness, after the rest" showLabel={showLabel} className="sv-tiles" value={value} onChange={onChange}
      items={DONENESS.map((d) => ({ key: d.c, label: `${d.name}, ${fmtF(d.c)}`,
        name: <><i className="sv-meat" style={{ background: shade(d.c + 0.5) }} /><b>{d.name}</b><small>{fmtF(d.c)}</small></> }))} />
  );
}
