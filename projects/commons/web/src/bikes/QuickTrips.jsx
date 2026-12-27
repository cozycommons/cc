import React from 'react';
import { ArrowRight, Briefcase, Home, Plus } from 'lucide-react';

const SLOTS = [['home', 'Home', Home], ['work', 'Work', Briefcase]];
// Under about 200 m from Home, "to Home" is not a trip.
const near = (a, b) => a && Math.abs(a.lat - b.lat) < 0.0018 && Math.abs(a.lng - b.lng) < 0.0024;

// One tap to a full trip home or to work; before they are set, one tap to set them.
export default function QuickTrips({ saved, from = null, onGo, onSet }) {
  const missing = SLOTS.filter(([slot]) => !saved[slot]);
  return (
    <div className="bk-quick" role="group" aria-label="Quick trips">
      {SLOTS.filter(([slot]) => saved[slot] && !near(from, saved[slot])).map(([slot, label, Icon]) => (
        <button key={slot} type="button" className="bk-quick__go" aria-label={`Trip to ${label}`} title={saved[slot].name}
          onClick={() => onGo(saved[slot])}>
          <ArrowRight size={15} aria-hidden="true" /><Icon size={15} aria-hidden="true" /> {label}
        </button>
      ))}
      {onSet && missing.length > 0 && (
        <button type="button" className="bk-quick__set" onClick={() => onSet(missing[0][0])}>
          <Plus size={15} aria-hidden="true" /> Set {missing.map(([, label]) => label).join(' / ')}
        </button>
      )}
    </div>
  );
}
