import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';

// Real nature & adventure vocabulary matching Cozy Kids (words.js):
// [id, zhHanzi, zhPinyin, yueHanzi, yueJyutping, english, noteHz]
const WORDS = [
  ['sun', '太阳', 'tàiyáng', '太陽', 'taai3 joeng4', 'Sun', 659.25],
  ['moon', '月亮', 'yuèliang', '月光', 'jyut6 gwong1', 'Moon', 587.33],
  ['star', '星星', 'xīngxing', '星星', 'sing1 sing1', 'Star', 783.99],
  ['flower', '花', 'huā', '花', 'faa1', 'Flower', 523.25],
  ['tree', '树', 'shù', '樹', 'syu6', 'Tree', 698.46],
  ['mountain', '山', 'shān', '山', 'saan1', 'Mountain', 493.88],
  ['boat', '船', 'chuán', '船', 'syun4', 'Boat', 523.25],
  ['fish', '鱼', 'yú', '魚', 'jyu2', 'Fish', 659.25],
  ['bird', '鸟', 'niǎo', '雀', 'zoek3', 'Bird', 783.99],
  ['frog', '青蛙', 'qīngwā', '青蛙', 'cing1 waa1', 'Frog', 587.33],
  ['apple', '苹果', 'píngguǒ', '蘋果', 'ping4 gwo2', 'Apple', 698.46],
  ['train', '火车', 'huǒchē', '火車', 'fo2 ce1', 'Train', 880],
];

const LANGS = ['zh', 'yue', 'en'];
const LANG_BADGE = {zh: '中', yue: '粵', en: 'EN'};
const SPEECH_LOCALE = {zh: 'zh-CN', yue: 'zh-HK', en: 'en-US'};
const DELAYS = ['0s', '-0.45s', '-0.95s', '-1.4s'];

function WordArt({id}) {
  switch (id) {
    case 'sun':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <g stroke="#F59E0B" strokeWidth="4" strokeLinecap="round">
            <line x1="32" y1="6" x2="32" y2="14" /><line x1="32" y1="50" x2="32" y2="58" />
            <line x1="6" y1="32" x2="14" y2="32" /><line x1="50" y1="32" x2="58" y2="32" />
            <line x1="13" y1="13" x2="19" y2="19" /><line x1="45" y1="45" x2="51" y2="51" />
            <line x1="51" y1="13" x2="45" y2="19" /><line x1="19" y1="45" x2="13" y2="51" />
          </g>
          <circle cx="32" cy="32" r="14" fill="#FFD43B" stroke="#D97706" strokeWidth="3" />
          <circle cx="27" cy="30" r="1.8" fill="#5A3A1A" /><circle cx="37" cy="30" r="1.8" fill="#5A3A1A" />
          <path d="M28 35q4 3.5 8 0" fill="none" stroke="#5A3A1A" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case 'moon':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#FFE066" stroke="#C58B16" strokeWidth="3" strokeLinejoin="round" d="M40 11a21 21 0 1 0 13 36A16 16 0 0 1 40 11Z" />
          <circle cx="46" cy="18" r="3" fill="#FFF3B0" />
          <circle cx="52" cy="28" r="2" fill="#FFF3B0" />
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
          <path d="M32 34v23" stroke="#3F9E4A" strokeWidth="4.5" strokeLinecap="round" />
          <path fill="#5EC269" stroke="#2D6E35" strokeWidth="2.2" d="M32 47q10-1 13-8-9-1-13 8ZM32 51q-10-1-13-8 9-1 13 8Z" />
          <g fill="#FF7AA2" stroke="#C23A66" strokeWidth="2.4">
            <circle cx="32" cy="16" r="8" /><circle cx="44" cy="24" r="8" />
            <circle cx="39" cy="36" r="8" /><circle cx="25" cy="36" r="8" />
            <circle cx="20" cy="24" r="8" />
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
          <circle cx="26" cy="24" r="2.8" fill="#EF4444" /><circle cx="39" cy="29" r="2.8" fill="#EF4444" />
        </svg>
      );
    case 'mountain':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#6BA4C8" stroke="#2F5973" strokeWidth="3" strokeLinejoin="round" d="M6 52 24 18l18 34Z" />
          <path fill="#84BC9C" stroke="#2D6A4F" strokeWidth="3" strokeLinejoin="round" d="M22 52 40 14l18 38Z" />
          <path fill="#FFFDF7" d="m40 16-5.5 11.5 3.5-2 2.5 3 2.5-3 3.5 2Z" />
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
          <circle cx="18.3" cy="28.3" r="0.9" fill="#FFFFFF" />
        </svg>
      );
    case 'bird':
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path fill="#F59E0B" stroke="#92400E" strokeWidth="2.4" strokeLinejoin="round" d="M47 26l9 3-9 4Z" />
          <path fill="#60A5FA" stroke="#1E4E8C" strokeWidth="3" strokeLinejoin="round" d="M14 36c0-11 9-18 20-18s16 7 16 15c0 10-8 16-20 16-10 0-16-5-16-13Z" />
          <path fill="#93C5FD" stroke="#1E4E8C" strokeWidth="2.6" d="M20 34q9-6 18 1-8 9-18-1Z" />
          <circle cx="40" cy="27" r="2.4" fill="#1E293B" />
          <path d="M28 49v7M35 49v7" stroke="#D97706" strokeWidth="3" strokeLinecap="round" />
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
    default:
      return (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <rect x="12" y="20" width="22" height="24" rx="4" fill="#EF4444" stroke="#7F1D1D" strokeWidth="2.8" />
          <rect x="34" y="26" width="20" height="18" rx="4" fill="#3B82F6" stroke="#1E3A8A" strokeWidth="2.8" />
          <rect x="42" y="15" width="7" height="11" rx="2" fill="#F59E0B" stroke="#78350F" strokeWidth="2.5" />
          <rect x="17" y="25" width="12" height="9" rx="2" fill="#FEF3C7" />
          <circle cx="21" cy="48" r="6" fill="#334155" stroke="#0F172A" strokeWidth="2.6" />
          <circle cx="44" cy="48" r="6" fill="#334155" stroke="#0F172A" strokeWidth="2.6" />
          <circle cx="21" cy="48" r="2" fill="#FDE68A" /><circle cx="44" cy="48" r="2" fill="#FDE68A" />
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
  const [id, zh, pinyin, yue, jyut, en, note] = entry;
  if (lang === 'yue') return {id, primary: yue, sub: jyut, en, note};
  if (lang === 'en') return {id, primary: en, sub: `${zh} · ${pinyin}`, en: '', note};
  return {id, primary: zh, sub: pinyin, en, note};
}

function dealRound(offset) {
  const picks = [];
  for (let i = 0; i < 4; i += 1) {
    picks.push(WORDS[(offset + i * 3) % WORDS.length]);
  }
  const target = picks[offset % picks.length];
  return {picks, target};
}

function playTone(freq, happy, audioRef) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioRef.current) audioRef.current = new AudioCtx();
    const ctx = audioRef.current;
    if (ctx.state === 'suspended') void ctx.resume();
    const notes = happy ? [freq, freq * 1.25, freq * 1.5] : [freq];
    notes.forEach((hz, idx) => {
      const start = ctx.currentTime + idx * 0.065;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(hz, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.08, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.19);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.21);
    });
  } catch { /* Audio is optional while waiting. */ }
}

function speakWord(text, lang) {
  try {
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance !== 'function') return;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = SPEECH_LOCALE[lang] || 'zh-CN';
    utter.rate = 0.88;
    synth.speak(utter);
  } catch { /* Speech is optional. */ }
}

export default function WaitingRoomGame({muted = false}) {
  const [lang, setLang] = useState(readLang);
  const [roundIdx, setRoundIdx] = useState(0);
  const [score, setScore] = useState(0);
  const [picked, setPicked] = useState(null);
  const [banner, setBanner] = useState(null);
  const timerRef = useRef(null);
  const audioRef = useRef(null);

  const round = useMemo(() => dealRound(roundIdx), [roundIdx]);
  const target = useMemo(() => wordFor(round.target, lang), [round.target, lang]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    audioRef.current?.close?.().catch?.(() => {});
  }, []);

  const cycleLang = useCallback((event) => {
    event.stopPropagation();
    setLang((prev) => {
      const next = LANGS[(LANGS.indexOf(prev) + 1) % LANGS.length];
      try { localStorage.setItem('peekaboo-lang', next); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const sayTarget = useCallback((event) => {
    event.stopPropagation();
    if (!muted) {
      playTone(target.note, false, audioRef);
      speakWord(target.primary, lang);
    }
  }, [lang, muted, target.note, target.primary]);

  const choose = useCallback((entry, event) => {
    event.stopPropagation();
    const info = wordFor(entry, lang);
    const match = info.id === target.id;
    setPicked({id: info.id, match, key: Date.now()});
    setBanner({info, match});
    if (!muted) {
      playTone(info.note, match, audioRef);
      speakWord(info.primary, lang);
    }
    if (match) {
      setScore((n) => n + 1);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setPicked(null);
        setRoundIdx((n) => n + 1);
      }, 1050);
    }
  }, [lang, muted, target.id]);

  const promptPrefix = lang === 'en' ? 'Find' : '找一找';

  return (
    <section className="cozy-room" aria-label="Language waiting room">
      <div className="cozy-room-head">
        <button type="button" className="cozy-room-target" onClick={sayTarget} aria-label={`Speak ${target.primary}`}>
          <span className="cozy-room-ask">{promptPrefix}</span>
          <strong className="cozy-room-hanzi" lang={SPEECH_LOCALE[lang]}>{target.primary}</strong>
          <span className="cozy-room-pinyin">{target.sub}</span>
          {target.en && <span className="cozy-room-en">{target.en}</span>}
        </button>
        <div className="cozy-room-controls">
          <button type="button" className="cozy-room-lang" onClick={cycleLang} aria-label="Switch language">
            {LANG_BADGE[lang]}
          </button>
          <span className="cozy-room-score" aria-live="polite">★ {score}</span>
        </div>
      </div>

      <div className="cozy-room-grid">
        {round.picks.map((entry, idx) => {
          const info = wordFor(entry, lang);
          const isHit = picked?.id === info.id && picked.match;
          const isPeek = picked?.id === info.id && !picked.match;
          return (
            <button
              key={`${roundIdx}-${info.id}`}
              type="button"
              className={`cozy-room-card${isHit ? ' is-hit' : ''}${isPeek ? ' is-peek' : ''}`}
              style={{'--d': DELAYS[idx]}}
              aria-label={`${info.primary} (${entry[5]})`}
              onClick={(event) => choose(entry, event)}
            >
              {isHit && <span key={picked.key} className="cozy-room-burst" aria-hidden="true" />}
              <span className="cozy-room-art"><WordArt id={info.id} /></span>
              <span className="cozy-room-word" lang={SPEECH_LOCALE[lang]}>{info.primary}</span>
              <span className="cozy-room-sub">{info.sub}</span>
            </button>
          );
        })}
      </div>

      <p className="cozy-room-say" aria-live="polite">
        {banner
          ? (banner.match
            ? `★ ${banner.info.primary} (${banner.info.sub}${banner.info.en ? ` · ${banner.info.en}` : ''})!`
            : `${banner.info.primary} · ${banner.info.sub}${banner.info.en ? ` · ${banner.info.en}` : ''}`)
          : (lang === 'en'
            ? 'Tap a picture while the game loads!'
            : lang === 'yue'
              ? '點一點圖片，一邊等一邊學廣東話！'
              : '点一点图片，一边等一边学中文！')}
      </p>
    </section>
  );
}
