import React, {useCallback, useEffect, useRef, useState} from 'react';

// Clean-room original geometric SVG buddies for the Pokémon waiting room (zero third-party assets).
const BUDDIES = [
  {
    id: 'spark',
    name: 'Sparky',
    line: 'Sparky zoomed out of the tall grass!',
    note: 659.25,
    art: (
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <path fill="#FFD43B" stroke="#5A3A1A" strokeWidth="3" strokeLinejoin="round" d="M18 22 12 6l14 11M46 22 52 6 38 17" />
        <path fill="#3B2B23" d="M13 8l5 3-3 4zM51 8l-5 3 3 4z" />
        <circle cx="32" cy="37" r="19" fill="#FFD43B" stroke="#5A3A1A" strokeWidth="3" />
        <circle cx="25" cy="34" r="2.8" fill="#3B2B23" />
        <circle cx="39" cy="34" r="2.8" fill="#3B2B23" />
        <circle cx="20" cy="40" r="3.6" fill="#F05A4F" />
        <circle cx="44" cy="40" r="3.6" fill="#F05A4F" />
        <path d="M28 41q4 4 8 0" fill="none" stroke="#5A3A1A" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: 'ember',
    name: 'Ember',
    line: 'Ember warmed up the trail!',
    note: 587.33,
    art: (
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <path fill="#FFCA3A" stroke="#7A2E14" strokeWidth="2.5" d="M51 42c6-5 6-13 1-17-1 5-4 6-6 3-3 5-1 11 5 14z" />
        <circle cx="30" cy="36" r="18" fill="#F97B3D" stroke="#7A2E14" strokeWidth="3" />
        <ellipse cx="30" cy="44" rx="10" ry="7" fill="#FFE6A3" />
        <circle cx="24" cy="32" r="2.8" fill="#3B2B23" />
        <circle cx="36" cy="32" r="2.8" fill="#3B2B23" />
        <path d="M26 39q4 3 8 0" fill="none" stroke="#7A2E14" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: 'splash',
    name: 'Splash',
    line: 'Splash blew a happy bubble!',
    note: 523.25,
    art: (
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="51" cy="17" r="6" fill="#E3F8FF" stroke="#3B89C4" strokeWidth="2" />
        <circle cx="32" cy="37" r="19" fill="#5CC2F2" stroke="#22577A" strokeWidth="3" />
        <ellipse cx="32" cy="46" rx="11" ry="6" fill="#FFF1C2" />
        <circle cx="25" cy="33" r="2.8" fill="#223344" />
        <circle cx="39" cy="33" r="2.8" fill="#223344" />
        <path d="M27 40q5 4 10 0" fill="none" stroke="#22577A" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: 'sprout',
    name: 'Sprout',
    line: 'Sprout popped up with a wiggle!',
    note: 698.46,
    art: (
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <path fill="#52B75B" stroke="#2B5B32" strokeWidth="3" strokeLinejoin="round" d="M32 19c-9-1-12-9-6-13 6-1 9 5 6 13zm0 0c9-1 12-9 6-13-6-1-9 5-6 13z" />
        <rect x="14" y="21" width="36" height="33" rx="16" fill="#7ED987" stroke="#2B5B32" strokeWidth="3" />
        <circle cx="25" cy="36" r="2.8" fill="#223828" />
        <circle cx="39" cy="36" r="2.8" fill="#223828" />
        <circle cx="19" cy="41" r="3" fill="#4FA85A" />
        <circle cx="45" cy="41" r="3" fill="#4FA85A" />
        <path d="M28 42q4 3 8 0" fill="none" stroke="#2B5B32" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: 'starry',
    name: 'Starry',
    line: 'Starry sang a tiny lullaby!',
    note: 783.99,
    art: (
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="37" r="19" fill="#FFB5D1" stroke="#8C3F63" strokeWidth="3" />
        <path fill="#FFB5D1" stroke="#8C3F63" strokeWidth="3" strokeLinejoin="round" d="M16 24 14 11l11 8M48 24l2-13-11 8" />
        <circle cx="25" cy="35" r="3.4" fill="#3B89C4" />
        <circle cx="39" cy="35" r="3.4" fill="#3B89C4" />
        <circle cx="26" cy="33.8" r="1.2" fill="#FFFFFF" />
        <circle cx="40" cy="33.8" r="1.2" fill="#FFFFFF" />
        <path d="M29 42q3 3 6 0" fill="none" stroke="#8C3F63" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: 'capsule',
    name: 'Lucky Ball',
    line: 'A shiny ball bounced out!',
    note: 880,
    art: (
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="34" r="20" fill="#FFFDF7" stroke="#3B322B" strokeWidth="3.5" />
        <path d="M12 34a20 20 0 0 1 40 0Z" fill="#E23A3A" stroke="#3B322B" strokeWidth="3.5" />
        <line x1="12" y1="34" x2="52" y2="34" stroke="#3B322B" strokeWidth="4" />
        <circle cx="32" cy="34" r="6.5" fill="#FFFDF7" stroke="#3B322B" strokeWidth="3.5" />
        <circle cx="32" cy="34" r="2.5" fill="#FFD43B" />
      </svg>
    ),
  },
];

const DELAYS = ['0s', '-0.5s', '-1.1s', '-1.6s'];

function GrassSvg() {
  return (
    <svg className="cozy-room-grass" viewBox="0 0 64 60" aria-hidden="true">
      <ellipse cx="32" cy="52" rx="22" ry="5" fill="#3F9144" opacity="0.35" />
      <path fill="#48AE4E" stroke="#286431" strokeWidth="3" strokeLinejoin="round" d="M14 50Q10 26 20 14q3 16 7 24Q28 16 34 8q4 15 4 28 7-14 14-20-2 16-4 34Z" />
      <path fill="#7AD668" stroke="#286431" strokeWidth="2.6" strokeLinejoin="round" d="M20 50q2-14 8-22 3 10 4 22 5-12 12-18-1 10-2 18Z" />
    </svg>
  );
}

function playPopChime(freq, audioRef) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioRef.current) audioRef.current = new AudioCtx();
    const ctx = audioRef.current;
    if (ctx.state === 'suspended') void ctx.resume();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, now);
    osc.frequency.exponentialRampToValueAtTime(freq * 1.25, now + 0.14);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.09, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.22);
  } catch {
    // Audio is optional while waiting.
  }
}

export default function PokemonWaitingRoom({muted = false}) {
  const [spots, setSpots] = useState(() => [null, null, null, null]);
  const [found, setFound] = useState(0);
  const [say, setSay] = useState('Tap the wiggling grass while the world loads!');
  const nextIndex = useRef(0);
  const timers = useRef([null, null, null, null]);
  const audioRef = useRef(null);

  useEffect(() => () => {
    timers.current.forEach((timer) => { if (timer) clearTimeout(timer); });
    audioRef.current?.close?.().catch?.(() => {});
  }, []);

  const poke = useCallback((index, event) => {
    event.stopPropagation();
    const buddy = BUDDIES[nextIndex.current % BUDDIES.length];
    nextIndex.current += 1;
    const stamp = Date.now() + nextIndex.current;
    if (!muted) playPopChime(buddy.note, audioRef);
    setFound((count) => count + 1);
    setSay(buddy.line);
    setSpots((prev) => prev.map((entry, i) => (i === index ? {buddy, stamp} : entry)));
    if (timers.current[index]) clearTimeout(timers.current[index]);
    timers.current[index] = setTimeout(() => {
      setSpots((prev) => prev.map((entry, i) => (i === index && entry?.stamp === stamp ? null : entry)));
    }, 2400);
  }, [muted]);

  return (
    <section className="cozy-room" aria-label="Pokémon waiting room">
      <div className="cozy-room-head">
        <span className="cozy-room-prompt">Waiting Room · Tap the grass!</span>
        <span className="cozy-room-score" aria-live="polite">★ {found} found</span>
      </div>
      <div className="cozy-room-meadow">
        {spots.map((spot, index) => (
          <button
            key={index}
            type="button"
            className={`cozy-room-spot${spot ? ' is-popped' : ''}`}
            style={{'--d': DELAYS[index]}}
            aria-label={spot ? `${spot.buddy.name} popped out` : `Tap tall grass ${index + 1}`}
            onClick={(event) => poke(index, event)}
          >
            {spot ? (
              <>
                <span key={`b-${spot.stamp}`} className="cozy-room-burst" aria-hidden="true" />
                <span key={spot.stamp} className="cozy-room-buddy">
                  {spot.buddy.art}
                  <span>{spot.buddy.name}</span>
                </span>
              </>
            ) : (
              <GrassSvg />
            )}
          </button>
        ))}
      </div>
      <p className="cozy-room-say">{say}</p>
    </section>
  );
}
