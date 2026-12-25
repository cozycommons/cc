import React, { useEffect, useRef, useState } from 'react';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { Toggle } from '@/components/ui/toggle';
import { CLASS_LEVEL, CLASS_NAMES, equip, optionsFor, points, rankOf, slotsOf, streakOptions, toggleStreak } from '../../../backend/arcade/bo1_web/progress.mjs';

const STREAK_SLOT = 'streaks';

function scrollIfHidden(node) {
  if (!node) return;
  const { top, bottom } = node.getBoundingClientRect();
  if (top < 0 || bottom > window.innerHeight) node.scrollIntoView({ block: 'start' });
}

function Options({ options, disabled, onPick }) {
  const groups = [...new Set(options.map((option) => option.group))];
  return groups.map((group) => (
    <React.Fragment key={group || 'all'}>
      {group && <h3>{group}</h3>}
      <div className="cod-tiles">
        {options.filter((option) => option.group === group).map((option) => (
          <Toggle
            key={option.id}
            className="cod-tile"
            pressed={option.selected}
            disabled={disabled || (option.state === 'locked' && !option.selected)}
            onPressedChange={() => onPick(option)}
          >
            <span>
              {option.color && <i className="cod-swatch" style={{ background: option.color }} aria-hidden="true" />}
              {option.label}
              <small>{option.kills ? `${option.kills} kills · ` : ''}{option.selected ? 'Equipped' : option.note}</small>
            </span>
          </Toggle>
        ))}
      </div>
    </React.Fragment>
  ));
}

export default function Bo1Loadouts({ bytes, busy, onEdit, children }) {
  const [index, setIndex] = useState(0);
  const [slot, setSlot] = useState('primary');
  const [offer, setOffer] = useState(null);
  const choices = useRef(null);
  const offerPanel = useRef(null);

  useEffect(() => { scrollIfHidden(offerPanel.current); }, [offer]);

  if (!bytes) {
    return (
      <section className="halo-card" aria-label="Loadouts">
        <h2>Play a match first</h2>
        <p>Your rank, classes and killstreaks show up here after your first Multiplayer match.</p>
      </section>
    );
  }

  const rank = rankOf(bytes);
  if (rank.level < CLASS_LEVEL && rank.prestige === 0) {
    return (
      <section className="halo-card" aria-label="Loadouts">
        <h2>Classes unlock at level {CLASS_LEVEL}</h2>
        <p>Until then, pick one of the game’s ready-made classes when you spawn.</p>
      </section>
    );
  }

  const slots = slotsOf(bytes, index);
  const streaks = streakOptions(bytes);
  const inStreaks = slot === STREAK_SLOT;
  const current = slots.find((item) => item.id === slot) || slots[0];
  const options = inStreaks ? streaks : optionsFor(bytes, index, current.id);
  const gun = !inStreaks && /^(primary|secondary)_/.test(current.id) && slots.find((item) => item.id === current.id.split('_')[0]).value;

  function open(next) {
    setSlot(next);
    setOffer(null);
    scrollIfHidden(choices.current);
  }

  function apply(option) {
    setOffer(null);
    onEdit((latest) => (inStreaks ? toggleStreak(latest, option.id) : equip(latest, index, current.id, option.id)));
  }

  const row = (id, label, value) => (
    <button key={id} type="button" className="cod-slot" aria-pressed={id === (inStreaks ? STREAK_SLOT : current.id)} onClick={() => open(id)}>
      <span>{label}</span>
      <strong>{value}</strong>
    </button>
  );

  return (
    <>
      <section className="halo-card" aria-label="Class">
        <SegmentedControl
          className="cod-modes"
          aria-label="Class"
          value={String(index)}
          onValueChange={(next) => { if (next) { setIndex(Number(next)); setOffer(null); } }}
        >
          {CLASS_NAMES.map((name, i) => name.prestige <= rank.prestige && (
            <SegmentedControlItem key={name.label} value={String(i)} aria-label={name.label}>
              {i < 5 ? i + 1 : `P${i - 4}`}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <h2>{CLASS_NAMES[index].label}</h2>
        <div className="cod-slots">{slots.map((item) => row(item.id, item.label, item.value))}</div>
        <h3>Every class</h3>
        <div className="cod-slots">
          {row(STREAK_SLOT, 'Killstreaks', streaks.filter((item) => item.selected).map((item) => item.label).join(' + ') || 'None')}
        </div>
        {children}
      </section>
      <section className="halo-card" aria-label="Choices">
        <div className="cod-row" ref={choices}>
          <h2>{inStreaks ? 'Killstreaks' : current.label}</h2>
          <strong>{points(rank.points)}</strong>
        </div>
        {inStreaks && <p>Pick up to three. Each needs a different number of kills.</p>}
        {offer && (
          <div className="cod-offer" ref={offerPanel} role="group" aria-label={`Buy ${offer.label}`}>
            <p>Buy <strong>{offer.label}</strong>{gun && ` for the ${gun}`} for {points(offer.cost)}? You will have {points(rank.points - offer.cost)} left.</p>
            <div className="halo-lobby-actions">
              <button type="button" className="halo-btn halo-btn-primary" data-agent-confirm disabled={busy} onClick={() => apply(offer)}>Buy and equip</button>
              <button type="button" className="halo-btn" onClick={() => setOffer(null)}>Cancel</button>
            </div>
          </div>
        )}
        <Options options={options} disabled={busy} onPick={(option) => (option.state === 'buy' && !option.selected ? setOffer(option) : apply(option))} />
      </section>
    </>
  );
}
