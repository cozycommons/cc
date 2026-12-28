import React, { useState } from 'react';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { CLASS_LEVEL, rankOf } from '../../../backend/arcade/bo1_web/progress.mjs';
import { FIRST_LEVEL, careerChallenges, generalChallenges, gunChallenges, proChallenges } from './bo1Challenges.js';

const VIEWS = [['pro', 'Pro perks'], ['guns', 'Weapons'], ['general', 'General'], ['career', 'Career']];
const number = (n) => n.toLocaleString('en-US');

function note({ done, tier, tiers, xp, from }) {
  if (done) return tiers > 1 ? `All ${tiers} tiers` : '';
  if (from) return `Counts from level ${from}`;
  return `${tiers > 1 ? `Tier ${tier + 1} of ${tiers} · ` : ''}${number(xp)} XP`;
}

function Challenges({ title, status, items }) {
  return (
    <>
      {title && <h3>{title}{status && <small> · {status}</small>}</h3>}
      <ul className="cod-challenges">
        {items.map((item) => (
          <li key={item.label} className="cod-challenge" data-done={item.done || undefined}>
            <div><span>{item.label}</span><b>{item.done ? 'Done' : `${number(item.value)} / ${number(item.target)}`}</b></div>
            <progress aria-label={title ? `${title}: ${item.label}` : item.label} max={1} value={item.fraction} />
            <small>{note(item)}</small>
          </li>
        ))}
      </ul>
    </>
  );
}

function proStatus({ owned, pro, done, label }) {
  if (pro) return 'Pro unlocked';
  if (!owned) return `Buy ${label} first`;
  return done === 3 ? 'Ready to buy in Loadouts' : `${done} of 3 done`;
}

export default function Bo1Challenges({ bytes }) {
  const [view, setView] = useState('pro');

  if (!bytes) {
    return (
      <section className="halo-card" aria-label="Challenges">
        <h2>Play a match first</h2>
        <p>Your challenges show up here after your first Multiplayer match.</p>
      </section>
    );
  }

  const { level, prestige } = rankOf(bytes);
  return (
    <section className="halo-card" aria-label="Challenges">
      <h2>Challenges</h2>
      <SegmentedControl className="cod-modes" aria-label="Challenges" value={view} onValueChange={(next) => next && setView(next)}>
        {VIEWS.map(([id, label]) => <SegmentedControlItem key={id} value={id}>{label}</SegmentedControlItem>)}
      </SegmentedControl>
      {view === 'pro' && (
        <>
          <p>Wear a perk you own and finish its three challenges. Then you can buy the Pro version in Loadouts.</p>
          {level < CLASS_LEVEL && prestige === 0 && <p>Choosing perks starts at level {CLASS_LEVEL}.</p>}
          {proChallenges(bytes).map((perk) => <Challenges key={perk.id} title={perk.label} status={proStatus(perk)} items={perk.items} />)}
        </>
      )}
      {view === 'guns' && (
        <>
          <p>Every weapon you own has its own challenges. Buy more in Loadouts.</p>
          {level < FIRST_LEVEL && <p>These count from level {FIRST_LEVEL}.</p>}
          {gunChallenges(bytes).map((gun) => <Challenges key={gun.id} title={gun.label} items={gun.items} />)}
        </>
      )}
      {view === 'general' && generalChallenges(bytes).map((group) => <Challenges key={group.label} title={group.label} items={group.items} />)}
      {view === 'career' && (
        <>
          <p>These count everything you have done in Multiplayer.</p>
          <Challenges items={careerChallenges(bytes)} />
        </>
      )}
    </section>
  );
}
