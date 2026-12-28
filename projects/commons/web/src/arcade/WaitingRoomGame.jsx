import React, {useCallback, useEffect, useRef, useState} from 'react';

// Game-first Bubble Pop waiting room mini-game.
// Glossy soap bubbles holding animated toys float across a living sky-and-meadow stage.
// Pop any bubble for instant tactile joy (+1, particles, chime, toy leap); pop the
// glowing picture-only bonus target for +3 mega bursts. Spoken Chinese / Cantonese / English
// words ride naturally on every pop — zero reading required.

const TOYS = [
  ['sun', '太阳', 'tàiyáng', '太陽', 'taai3 joeng4', 'Sun', 523.25],
  ['moon', '月亮', 'yuèliang', '月光', 'jyut6 gwong1', 'Moon', 587.33],
  ['star', '星星', 'xīngxing', '星星', 'sing1 sing1', 'Star', 659.25],
  ['flower', '花', 'huā', '花', 'faa1', 'Flower', 698.46],
  ['tree', '树', 'shù', '樹', 'syu6', 'Tree', 523.25],
  ['boat', '船', 'chuán', '船', 'syun4', 'Boat', 587.33],
  ['fish', '鱼', 'yú', '魚', 'jyu2', 'Fish', 659.25],
  ['bird', '鸟', 'niǎo', '雀', 'zoek3', 'Bird', 783.99],
  ['frog', '青蛙', 'qīngwā', '青蛙', 'cing1 waa1', 'Frog', 587.33],
  ['apple', '苹果', 'píngguǒ', '蘋果', 'ping4 gwo2', 'Apple', 659.25],
  ['train', '火车', 'huǒchē', '火車', 'fo2 ce1', 'Train', 523.25],
  ['rocket', '火箭', 'huǒjiàn', '火箭', 'fo2 zin3', 'Rocket', 880.0],
];

const LANGS = ['zh', 'yue', 'en'];
const LANG_BADGE = {zh: '中', yue: '粵', en: 'EN'};
const SPEECH_LOCALE = {zh: 'zh-CN', yue: 'zh-HK', en: 'en-US'};
const PENTATONIC = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
const CONFETTI_COLORS = ['#FFD43B', '#FF6B8B', '#38BDF8', '#4ADE80', '#C084FC', '#FB923C'];
const MAX_BUBBLES = 6;

function ToyArt({id}) {
  switch (id) {
    case 'sun':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <g stroke="#F59E0B" strokeWidth="4.2" strokeLinecap="round">
            <line x1="32" y1="6" x2="32" y2="14" /><line x1="32" y1="50" x2="32" y2="58" />
            <line x1="6" y1="32" x2="14" y2="32" /><line x1="50" y1="32" x2="58" y2="32" />
            <line x1="13" y1="13" x2="19" y2="19" /><line x1="45" y1="45" x2="51" y2="51" />
            <line x1="51" y1="13" x2="45" y2="19" /><line x1="19" y1="45" x2="13" y2="51" />
          </g>
          <circle cx="32" cy="32" r="14" fill="#FFD43B" stroke="#D97706" strokeWidth="3" />
          <circle cx="27" cy="30" r="2" fill="#5A3A1A" /><circle cx="37" cy="30" r="2" fill="#5A3A1A" />
          <path d="M27.5 35.5q4.5 3.8 9 0" fill="none" stroke="#5A3A1A" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      );
    case 'moon':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#FFE066" stroke="#C58B16" strokeWidth="3" strokeLinejoin="round" d="M40 11a21 21 0 1 0 13 36A16 16 0 0 1 40 11Z" />
          <circle cx="46" cy="18" r="3" fill="#FFF3B0" /><circle cx="52" cy="28" r="2.2" fill="#FFF3B0" />
        </svg>
      );
    case 'star':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#FFD43B" stroke="#C58B16" strokeWidth="3" strokeLinejoin="round" d="m32 8 7.5 15.2L56 25.6 44 37.3 46.8 54 32 46.2 17.2 54 20 37.3 8 25.6l16.5-2.4Z" />
          <circle cx="27" cy="31" r="2" fill="#5A3A1A" /><circle cx="37" cy="31" r="2" fill="#5A3A1A" />
          <path d="M29 36q3 2.8 6 0" fill="none" stroke="#5A3A1A" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case 'flower':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path d="M32 34v22" stroke="#3F9E4A" strokeWidth="4.5" strokeLinecap="round" />
          <path d="M32 46q-9-3-11-9 9 0 11 9Z" fill="#5EC269" />
          <g fill="#FF7AA2" stroke="#C23A66" strokeWidth="2.4">
            <circle cx="32" cy="16" r="8" /><circle cx="44" cy="24" r="8" />
            <circle cx="39" cy="36" r="8" /><circle cx="25" cy="36" r="8" /><circle cx="20" cy="24" r="8" />
          </g>
          <circle cx="32" cy="27" r="7.5" fill="#FFD43B" stroke="#C58B16" strokeWidth="2.4" />
        </svg>
      );
    case 'tree':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <rect x="27" y="38" width="10" height="19" rx="3" fill="#9C6644" stroke="#5C3A21" strokeWidth="2.8" />
          <circle cx="22" cy="31" r="12" fill="#4DB85E" stroke="#286B34" strokeWidth="2.8" />
          <circle cx="42" cy="31" r="12" fill="#4DB85E" stroke="#286B34" strokeWidth="2.8" />
          <circle cx="32" cy="21" r="14" fill="#67CE73" stroke="#286B34" strokeWidth="2.8" />
          <circle cx="26" cy="24" r="3" fill="#EF4444" /><circle cx="39" cy="29" r="3" fill="#EF4444" />
        </svg>
      );
    case 'boat':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path d="M31 10v28" stroke="#6B4423" strokeWidth="3.5" strokeLinecap="round" />
          <path fill="#FFFDF7" stroke="#2B5980" strokeWidth="2.6" strokeLinejoin="round" d="M31 12 50 34H31Z" />
          <path fill="#F97316" stroke="#9A3412" strokeWidth="2.6" strokeLinejoin="round" d="M31 17 16 34h15Z" />
          <path fill="#E2463B" stroke="#7F1D1D" strokeWidth="3" strokeLinejoin="round" d="M10 38h44l-7 13H17Z" />
          <path d="M8 54q8-4 16 0t16 0 16 0" fill="none" stroke="#38BDF8" strokeWidth="3.5" strokeLinecap="round" />
        </svg>
      );
    case 'fish':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#FB923C" stroke="#9A3412" strokeWidth="2.8" strokeLinejoin="round" d="M46 32 58 21v22Z" />
          <ellipse cx="29" cy="32" rx="19" ry="13" fill="#38BDF8" stroke="#1D5E82" strokeWidth="3" />
          <path d="M27 20q-4 12 0 24M35 21q-4 11 0 22" fill="none" stroke="#BAE6FD" strokeWidth="3" strokeLinecap="round" />
          <circle cx="19" cy="29" r="2.6" fill="#1E293B" />
        </svg>
      );
    case 'bird':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#F59E0B" stroke="#92400E" strokeWidth="2.4" strokeLinejoin="round" d="M47 26l9 3-9 4Z" />
          <path fill="#60A5FA" stroke="#1E4E8C" strokeWidth="3" strokeLinejoin="round" d="M14 36c0-11 9-18 20-18s16 7 16 15c0 10-8 16-20 16-10 0-16-5-16-13Z" />
          <path fill="#93C5FD" stroke="#1E4E8C" strokeWidth="2.6" d="M20 34q9-6 18 1-8 9-18-1Z" />
          <circle cx="40" cy="27" r="2.4" fill="#1E293B" />
        </svg>
      );
    case 'frog':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="21" cy="22" r="8" fill="#5CC864" stroke="#266430" strokeWidth="2.8" />
          <circle cx="43" cy="22" r="8" fill="#5CC864" stroke="#266430" strokeWidth="2.8" />
          <circle cx="21" cy="21" r="3.5" fill="#FFFDF7" /><circle cx="43" cy="21" r="3.5" fill="#FFFDF7" />
          <circle cx="21" cy="21" r="1.9" fill="#1E293B" /><circle cx="43" cy="21" r="1.9" fill="#1E293B" />
          <ellipse cx="32" cy="39" rx="21" ry="15" fill="#5CC864" stroke="#266430" strokeWidth="3" />
          <ellipse cx="32" cy="44" rx="13" ry="7" fill="#D9F99D" />
          <path d="M23 39q9 6 18 0" fill="none" stroke="#266430" strokeWidth="2.8" strokeLinecap="round" />
        </svg>
      );
    case 'apple':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path d="M32 20c0-6 2-10 5-12" fill="none" stroke="#6B4423" strokeWidth="3.5" strokeLinecap="round" />
          <path fill="#5EC269" stroke="#2D6E35" strokeWidth="2.4" d="M34 15q9-7 13 0-6 7-13 0Z" />
          <path fill="#EF4444" stroke="#991B1B" strokeWidth="3" d="M32 22c-9-4-18 3-18 14 0 12 8 21 15 21 2 0 3-1 3-1s1 1 3 1c7 0 15-9 15-21 0-11-9-18-18-14Z" />
          <path d="M22 30q2-5 6-6" fill="none" stroke="#FCA5A5" strokeWidth="3" strokeLinecap="round" />
        </svg>
      );
    case 'train':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <rect x="12" y="20" width="22" height="24" rx="4" fill="#EF4444" stroke="#7F1D1D" strokeWidth="2.8" />
          <rect x="34" y="26" width="20" height="18" rx="4" fill="#3B82F6" stroke="#1E3A8A" strokeWidth="2.8" />
          <rect x="42" y="15" width="7" height="11" rx="2" fill="#F59E0B" stroke="#78350F" strokeWidth="2.5" />
          <rect x="17" y="25" width="12" height="9" rx="2" fill="#FEF3C7" />
          <circle cx="21" cy="48" r="6" fill="#334155" stroke="#0F172A" strokeWidth="2.6" />
          <circle cx="44" cy="48" r="6" fill="#334155" stroke="#0F172A" strokeWidth="2.6" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#F97316" d="M25 46l7 12 7-12Z" />
          <path fill="#EF4444" stroke="#7F1D1D" strokeWidth="2.6" strokeLinejoin="round" d="M20 35 11 45l11 2Z M44 35l9 10-11 2Z" />
          <path fill="#FFFDF7" stroke="#1E3A8A" strokeWidth="3" strokeLinejoin="round" d="M32 8c9 8 13 20 12 36H20c-1-16 3-28 12-36Z" />
          <path fill="#EF4444" d="M32 8c4 4 7 9 9 14H23c2-5 5-10 9-14Z" />
          <circle cx="32" cy="30" r="6" fill="#38BDF8" stroke="#1E3A8A" strokeWidth="2.5" />
        </svg>
      );
  }
}

function readLang() {
  try {
    const saved = localStorage.getItem('peekaboo-lang');
    if (LANGS.includes(saved)) return saved;
  } catch { /* ignore */ }
  return 'zh';
}

function wordFor(entry, lang) {
  const [id, zh, pinyin, yue, jyut, en] = entry;
  if (lang === 'yue') return {id, primary: yue, sub: jyut, en};
  if (lang === 'en') return {id, primary: en, sub: zh, en: ''};
  return {id, primary: zh, sub: pinyin, en};
}

function playPopSound(combo, mega, audioRef) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioRef.current) audioRef.current = new AudioCtx();
    const ctx = audioRef.current;
    if (ctx.state === 'suspended') void ctx.resume();
    const now = ctx.currentTime;
    // Tactile bubble-pop bloop
    const pop = ctx.createOscillator();
    const popGain = ctx.createGain();
    pop.type = 'sine';
    pop.frequency.setValueAtTime(240, now);
    pop.frequency.exponentialRampToValueAtTime(680, now + 0.055);
    popGain.gain.setValueAtTime(0.001, now);
    popGain.gain.linearRampToValueAtTime(0.11, now + 0.01);
    popGain.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
    pop.connect(popGain).connect(ctx.destination);
    pop.start(now);
    pop.stop(now + 0.09);

    const base = PENTATONIC[Math.min(PENTATONIC.length - 1, Math.max(0, combo - 1))];
    const chord = mega ? [base, base * 1.25, base * 1.5, base * 2] : [base];
    chord.forEach((hz, i) => {
      const start = now + 0.03 + i * 0.055;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = mega ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(hz, start);
      g.gain.setValueAtTime(0.001, start);
      g.gain.linearRampToValueAtTime(mega ? 0.09 : 0.065, start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, start + (mega ? 0.28 : 0.18));
      osc.connect(g).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + (mega ? 0.3 : 0.2));
    });
  } catch { /* audio optional */ }
}

function speakWord(text, lang) {
  try {
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance !== 'function') return;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = SPEECH_LOCALE[lang] || 'zh-CN';
    utter.rate = 0.92;
    synth.speak(utter);
  } catch { /* speech optional */ }
}

const INIT_POS = [[18, 36], [52, 42], [82, 34], [24, 68], [62, 66], [42, 82]];

function makeBubble(id, toyIndex, slotIndex, opts = {}) {
  const toy = TOYS[toyIndex % TOYS.length];
  const preset = INIT_POS[slotIndex % INIT_POS.length];
  const x = opts.x ?? preset[0];
  const y = opts.y ?? preset[1];
  const size = opts.golden ? 74 : (62 + ((slotIndex * 4) % 12));
  return {
    id,
    toy,
    x,
    y,
    vx: ((slotIndex % 2 === 0 ? 1 : -1) * (4.5 + (slotIndex % 3) * 1.8)),
    vy: -(7.2 + (slotIndex % 4) * 2.0),
    phase: slotIndex * 1.35,
    size,
    golden: Boolean(opts.golden),
  };
}

export default function WaitingRoomGame({muted = false}) {
  const [lang, setLang] = useState(readLang);
  const [score, setScore] = useState(0);
  const [combo, setCombo] = useState(0);
  const [bonusIdx, setBonusIdx] = useState(0);
  const [bubbles, setBubbles] = useState(() => (
    Array.from({length: MAX_BUBBLES}, (_, i) => makeBubble(i + 1, i * 2, i, {golden: i === 5}))
  ));
  const [bursts, setBursts] = useState([]);
  const [wordPops, setWordPops] = useState([]);
  const [celebrating, setCelebrating] = useState(false);

  const nextId = useRef(MAX_BUBBLES + 1);
  const nextToy = useRef(1);
  const popCount = useRef(0);
  const lastPopAt = useRef(0);
  const audioRef = useRef(null);
  const stageRef = useRef(null);
  const bonusEntry = TOYS[bonusIdx % TOYS.length];

  // Live 60fps bubble buoyancy & gentle sway physics
  useEffect(() => {
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return undefined;
    let raf = 0;
    let prev = performance.now();
    const step = (now) => {
      const dt = Math.min(0.05, Math.max(0.004, (now - prev) / 1000));
      prev = now;
      setBubbles((list) => list.map((b) => {
        const phase = b.phase + dt * 2.1;
        let nx = b.x + (b.vx + Math.sin(phase) * 5.2) * dt;
        let ny = b.y + b.vy * dt;
        let vx = b.vx;
        if (nx < 10) { nx = 10; vx = Math.abs(vx); }
        if (nx > 90) { nx = 90; vx = -Math.abs(vx); }
        if (ny < 24) {
          // Wrap gracefully back to the meadow floor below the top HUD
          ny = 94;
          nx = 14 + ((b.id * 29 + Math.round(now / 17)) % 72);
        }
        return {...b, x: nx, y: ny, vx, phase};
      }));
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);

  const cycleLang = useCallback((event) => {
    event.stopPropagation();
    setLang((cur) => {
      const next = LANGS[(LANGS.indexOf(cur) + 1) % LANGS.length];
      try { localStorage.setItem('peekaboo-lang', next); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const popBubble = useCallback((bubble, event) => {
    event.stopPropagation();
    const now = performance.now();
    const nextCombo = now - lastPopAt.current < 2400 ? Math.min(8, combo + 1) : 1;
    lastPopAt.current = now;
    popCount.current += 1;

    const isBonus = bubble.golden || bubble.toy[0] === bonusEntry[0];
    const points = isBonus ? 3 : 1;
    const word = wordFor(bubble.toy, lang);
    const fxId = ++nextId.current;

    setCombo(nextCombo);
    setScore((prev) => {
      const total = prev + points;
      if (isBonus || Math.floor(total / 5) > Math.floor(prev / 5)) {
        setCelebrating(true);
        setTimeout(() => setCelebrating(false), 750);
      }
      return total;
    });

    if (!muted) {
      playPopSound(nextCombo, isBonus, audioRef);
      speakWord(word.primary, lang);
    }

    // Burst ring + particles + leaping toy at the bubble's exact position
    setBursts((prev) => [
      ...prev.slice(-6),
      {id: fxId, x: bubble.x, y: bubble.y, toyId: bubble.toy[0], mega: isBonus, points},
    ]);
    setWordPops((prev) => [
      ...prev.slice(-3),
      {id: fxId, x: Math.min(76, Math.max(24, bubble.x)), y: Math.max(32, bubble.y - 4), word, mega: isBonus},
    ]);
    setTimeout(() => {
      setBursts((prev) => prev.filter((item) => item.id !== fxId));
      setWordPops((prev) => prev.filter((item) => item.id !== fxId));
    }, 1350);

    // Replace popped bubble with a fresh rising bubble; guarantee next bonus toy stays in play
    setBubbles((prev) => {
      const rest = prev.filter((item) => item.id !== bubble.id);
      let nextBonus = bonusIdx;
      if (bubble.toy[0] === bonusEntry[0]) {
        nextBonus = (bonusIdx + 1 + (popCount.current % 3)) % TOYS.length;
        setBonusIdx(nextBonus);
      }
      const makeGolden = popCount.current % 5 === 0;
      const hasBonus = rest.some((item) => item.toy[0] === TOYS[nextBonus][0]);
      const pickIdx = hasBonus ? (nextToy.current++) % TOYS.length : nextBonus;
      const fresh = makeBubble(++nextId.current, pickIdx, popCount.current, {
        x: 14 + ((popCount.current * 23) % 72),
        y: 88,
        golden: makeGolden,
      });
      return [...rest, fresh];
    });
  }, [bonusEntry, bonusIdx, combo, lang, muted]);

  // Tapping empty sky blows a brand-new bubble right under the child's finger!
  const blowBubble = useCallback((event) => {
    event.stopPropagation();
    if (event.target?.closest?.('button')) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return;
    const x = Math.min(88, Math.max(12, ((event.clientX - rect.left) / rect.width) * 100));
    const y = Math.min(86, Math.max(24, ((event.clientY - rect.top) / rect.height) * 100));
    const fresh = makeBubble(++nextId.current, (nextToy.current++) % TOYS.length, popCount.current + 1, {x, y});
    setBubbles((prev) => [...prev.slice(-(MAX_BUBBLES)), fresh]);
    if (!muted) playPopSound(1, false, audioRef);
  }, [muted]);

  const bonusWord = wordFor(bonusEntry, lang);

  return (
    <section
      ref={stageRef}
      className={`cozy-room cozy-stage${celebrating ? ' is-mega' : ''}`}
      aria-label="Bubble pop waiting game"
      onPointerDown={blowBubble}
    >
      <div className="cozy-stage-clouds" aria-hidden="true">
        <span className="cozy-cloud c1" />
        <span className="cozy-cloud c2" />
      </div>
      <div className="cozy-stage-meadow" aria-hidden="true" />

      <div className="cozy-stage-hud">
        <button
          type="button"
          className="cozy-stage-bonus"
          aria-label={`Bonus ${bonusWord.primary} (+3)`}
          onClick={(e) => { e.stopPropagation(); if (!muted) speakWord(bonusWord.primary, lang); }}
        >
          <span className="cozy-stage-bonus-art"><ToyArt id={bonusEntry[0]} /></span>
          <span className="cozy-stage-bonus-pts">+3</span>
        </button>

        <div className="cozy-stage-right">
          {combo >= 2 && <span className="cozy-stage-combo" aria-hidden="true">×{combo}</span>}
          <span className={`cozy-room-score${celebrating ? ' is-pop' : ''}`} aria-live="polite">★ {score}</span>
          <button type="button" className="cozy-room-lang" onClick={cycleLang} aria-label="Switch language">
            {LANG_BADGE[lang]}
          </button>
        </div>
      </div>

      <div className="cozy-stage-field">
        {bubbles.map((b) => {
          const info = wordFor(b.toy, lang);
          const isTarget = b.toy[0] === bonusEntry[0];
          return (
            <button
              key={b.id}
              type="button"
              className={`cozy-bubble${b.golden ? ' is-golden' : ''}${isTarget ? ' is-target' : ''}`}
              style={{left: `${b.x}%`, top: `${b.y}%`, '--bs': `${b.size}px`}}
              aria-label={`Pop ${info.primary} (${b.toy[5]})`}
              onClick={(e) => popBubble(b, e)}
            >
              <span className="cozy-bubble-shine" aria-hidden="true" />
              <span className="cozy-bubble-toy"><ToyArt id={b.toy[0]} /></span>
            </button>
          );
        })}

        {bursts.map((fx) => (
          <div key={fx.id} className={`cozy-burst${fx.mega ? ' is-mega' : ''}`} style={{left: `${fx.x}%`, top: `${fx.y}%`}} aria-hidden="true">
            <span className="cozy-burst-ring" />
            <span className="cozy-burst-toy"><ToyArt id={fx.toyId} /></span>
            <span className="cozy-burst-pts">+{fx.points}</span>
            {CONFETTI_COLORS.map((col, idx) => (
              <i key={col} style={{'--a': `${idx * 60}deg`, '--c': col}} />
            ))}
          </div>
        ))}

        {wordPops.map((wp) => (
          <div
            key={wp.id}
            className={`cozy-wordpop${wp.mega ? ' is-mega' : ''}`}
            style={{left: `${wp.x}%`, top: `${wp.y}%`}}
            aria-live="polite"
          >
            <strong lang={SPEECH_LOCALE[lang]}>{wp.word.primary}</strong>
            <span>{wp.word.sub}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
