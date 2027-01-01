import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Eye,
  Headphones,
  Radio,
  RotateCcw,
  Square,
  Volume2,
} from 'lucide-react';

const TRIGGER_LABELS = {
  bed_enter: 'Bedtime · Situational',
  low_health: 'Low HP · Watch out!',
  rare_ore: 'Rare Ore · Discovery',
  weather_rain: 'Rain · Weather',
  join: 'Check-In · Co-op',
  prompt: 'In-game /s · Sprout',
  radio: 'Mining Radio · Sprout',
};

const RATINGS = [
  { value: 1, label: '1 Again', tone: 'again' },
  { value: 2, label: '2 Hard', tone: 'hard' },
  { value: 3, label: '3 Good', tone: 'good' },
  { value: 4, label: '4 Easy', tone: 'easy' },
];

function speakText(text, lane) {
  if (
    typeof window === 'undefined'
    || !('speechSynthesis' in window)
    || typeof window.SpeechSynthesisUtterance !== 'function'
    || !text
  ) {
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utterance = new window.SpeechSynthesisUtterance(text);
    const langTag = lane === 'cantonese' ? 'zh-HK' : 'zh-TW';
    utterance.lang = langTag;
    utterance.rate = 0.92;
    const voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
    const exact = voices.find((v) => String(v.lang || '').toLowerCase() === langTag.toLowerCase());
    const fallback = voices.find((v) => (
      lane === 'cantonese'
        ? /zh[-_]hk|yue/i.test(String(v.lang || ''))
        : /zh[-_]tw|zh[-_]cn/i.test(String(v.lang || ''))
    ));
    if (exact || fallback) {
      utterance.voice = exact || fallback;
    }
    window.speechSynthesis.speak(utterance);
  } catch {
    // Ignore browser speech synthesis failures in unsupported environments.
  }
}

function stopSpeech() {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function primaryText(card, lane) {
  if (!card) return '';
  return lane === 'cantonese'
    ? (card.canto_trad || card.mando_trad || '')
    : (card.mando_trad || card.canto_trad || '');
}

function primaryReading(card, lane) {
  if (!card) return '';
  return lane === 'cantonese'
    ? (card.canto_jyutping || card.mando_pinyin || '')
    : (card.mando_pinyin || card.canto_jyutping || '');
}

function bridgeText(card, lane) {
  if (!card) return '';
  return lane === 'cantonese' ? (card.mando_trad || '') : (card.canto_trad || '');
}

function bridgeReading(card, lane) {
  if (!card) return '';
  return lane === 'cantonese' ? (card.mando_pinyin || '') : (card.canto_jyutping || '');
}

export default function SproutCompanion({ api, supabase, request }) {
  const [active, setActive] = useState(false);
  const [streamState, setStreamState] = useState('idle'); // idle | connecting | live | error
  const [deck, setDeck] = useState(null);
  const [lane, setLane] = useState('cantonese');
  const [situationalOn, setSituationalOn] = useState(true);
  const [radioOn, setRadioOn] = useState(false);
  const [radioSeconds, setRadioSeconds] = useState(60);
  const [autoReveal, setAutoReveal] = useState(false);

  const [current, setCurrent] = useState(null);
  const [revealed, setRevealed] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [grading, setGrading] = useState(false);
  const [savingCard, setSavingCard] = useState(false);
  const [savedIds, setSavedIds] = useState({});

  const cursorsRef = useRef({});
  const deckRef = useRef(null);
  const laneRef = useRef(lane);
  const situationalOnRef = useRef(situationalOn);
  const autoRevealRef = useRef(autoReveal);
  const currentRef = useRef(current);

  useEffect(() => {
    deckRef.current = deck;
  }, [deck]);
  useEffect(() => {
    laneRef.current = lane;
  }, [lane]);
  useEffect(() => {
    situationalOnRef.current = situationalOn;
  }, [situationalOn]);
  useEffect(() => {
    autoRevealRef.current = autoReveal;
  }, [autoReveal]);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  const pickNext = useCallback((bucketKey, list) => {
    if (!Array.isArray(list) || list.length === 0) return null;
    const idx = cursorsRef.current[bucketKey] || 0;
    cursorsRef.current[bucketKey] = (idx + 1) % list.length;
    return list[idx];
  }, []);

  const playCard = useCallback((card, triggerKey, isFsrs) => {
    if (!card) return;
    const nextItem = { ...card, triggerKey, isFsrs: Boolean(isFsrs) };
    setCurrent(nextItem);
    currentRef.current = nextItem;
    setRevealed(autoRevealRef.current);
    speakText(primaryText(nextItem, laneRef.current), laneRef.current);
  }, []);

  const pickPromptCard = useCallback((triggerKey) => {
    const d = deckRef.current;
    if (!d) return;
    if (d.due_cards && d.due_cards.length > 0) {
      const card = pickNext('due', d.due_cards);
      playCard(card, triggerKey, true);
      return;
    }
    if (d.all_cards && d.all_cards.length > 0) {
      const card = pickNext('all', d.all_cards);
      playCard(card, triggerKey, true);
      return;
    }
    if (d.phrase_packs && d.phrase_packs.length > 0) {
      const item = pickNext('packs', d.phrase_packs);
      playCard(item, triggerKey, false);
      return;
    }
    const flat = Object.values(d.situational || {}).flat();
    const item = pickNext('situational_all', flat);
    playCard(item, triggerKey, false);
  }, [pickNext, playCard]);

  const handleGrade = useCallback(async (rating) => {
    const card = currentRef.current;
    if (!card) return;
    setRevealed(true);
    if (!card.isFsrs) {
      setStatusMsg(`Marked "${card.english}" (${RATINGS[rating - 1]?.label || rating}).`);
      return;
    }
    setGrading(true);
    try {
      await request('sprout/review', 'POST', { card_id: card.id, rating });
      setStatusMsg(`Saved ${RATINGS[rating - 1]?.label || rating} to your Sprout FSRS deck.`);
      setDeck((prev) => {
        if (!prev) return prev;
        const remaining = (prev.due_cards || []).filter((c) => c.id !== card.id);
        return {
          ...prev,
          due_cards: remaining,
          stats: {
            ...prev.stats,
            due_cards: Math.max(0, Number(prev.stats?.due_cards || 1) - 1),
          },
        };
      });
    } catch (err) {
      setStatusMsg(err.message || 'Could not save FSRS review to Sprout.');
    } finally {
      setGrading(false);
    }
  }, [request]);

  const handleMinecraftEvent = useCallback((evt) => {
    if (!evt || !evt.event) return;
    const kind = evt.event;
    if (kind === 'replay') {
      if (currentRef.current) {
        speakText(primaryText(currentRef.current, laneRef.current), laneRef.current);
        setStatusMsg('Replayed active phrase.');
      }
      return;
    }
    if (kind === 'reveal') {
      setRevealed(true);
      setStatusMsg('Revealed active phrase.');
      return;
    }
    if (kind === 'grade' && evt.rating >= 1 && evt.rating <= 4) {
      void handleGrade(evt.rating);
      return;
    }
    if (kind === 'prompt') {
      pickPromptCard('prompt');
      return;
    }
    if (!situationalOnRef.current) return;
    const list = deckRef.current?.situational?.[kind];
    if (Array.isArray(list) && list.length > 0) {
      const phrase = pickNext(`sit:${kind}`, list);
      playCard(phrase, kind, false);
      setStatusMsg(`${evt.player ? `${evt.player} · ` : ''}${TRIGGER_LABELS[kind] || kind}`);
    } else {
      pickPromptCard(kind);
    }
  }, [handleGrade, pickNext, pickPromptCard, playCard]);

  // Open live SSE stream + load Sprout deck while companion is active.
  useEffect(() => {
    if (!active) {
      setStreamState('idle');
      stopSpeech();
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();

    async function start() {
      setStreamState('connecting');
      setStatusMsg('Loading Sprout deck…');
      try {
        const loaded = await request('sprout/deck');
        if (cancelled) return;
        setDeck(loaded);
        deckRef.current = loaded;
        if (loaded.lane === 'cantonese' || loaded.lane === 'mandarin') {
          setLane(loaded.lane);
        }
        setStatusMsg(
          loaded.connected
            ? `Synced with Sprout · ${loaded.stats?.due_cards ?? 0} due FSRS cards.`
            : (loaded.reason || 'Using built-in HK Cantonese and TW Mandarin survival phrases.')
        );
      } catch (err) {
        if (!cancelled) {
          setStatusMsg(err.message || 'Could not load Sprout deck.');
        }
      }

      const { data: res } = await supabase.auth.getSession();
      const token = res?.session?.access_token;
      if (!token || cancelled) return;

      try {
        const resp = await fetch(`${api}/arcade/minecraft/companion/stream`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body || typeof resp.body.getReader !== 'function') {
          if (!cancelled) setStreamState('live');
          return;
        }
        if (!cancelled) setStreamState('live');
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            let eventName = 'message';
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (eventName === 'minecraft' && dataLine) {
              try {
                handleMinecraftEvent(JSON.parse(dataLine));
              } catch {
                // Ignore malformed event frames.
              }
            }
          }
        }
      } catch (err) {
        if (!cancelled && err?.name !== 'AbortError') {
          setStreamState('error');
        }
      }
    }

    void start();
    return () => {
      cancelled = true;
      controller.abort();
      stopSpeech();
    };
  }, [active, api, supabase, request, handleMinecraftEvent]);

  // Mining Radio gentle background timer
  useEffect(() => {
    if (!active || !radioOn || !deck) return undefined;
    const id = setInterval(() => {
      pickPromptCard('radio');
    }, Math.max(15, Number(radioSeconds) || 60) * 1000);
    return () => clearInterval(id);
  }, [active, radioOn, radioSeconds, deck, pickPromptCard]);

  async function handleSimulate(eventKind) {
    try {
      const res = await request('companion/test-event', 'POST', { event: eventKind });
      if (!res?.delivered && res?.event) {
        handleMinecraftEvent(res.event);
      }
    } catch {
      handleMinecraftEvent({ event: eventKind, player: 'Preview' });
    }
  }

  async function handleSaveToSprout() {
    if (!current || !deck?.connected) return;
    setSavingCard(true);
    try {
      await request('sprout/save', 'POST', {
        pack_id: 'mc-situational',
        canto_trad: current.canto_trad || '',
        canto_jyutping: current.canto_jyutping || '',
        mando_trad: current.mando_trad || '',
        mando_pinyin: current.mando_pinyin || '',
        english: current.english || 'Minecraft phrase',
        bridge_note: current.bridge_note || '',
      });
      setSavedIds((prev) => ({ ...prev, [current.id]: true }));
      setStatusMsg('Added phrase to your Sprout FSRS review deck!');
    } catch (err) {
      setStatusMsg(err.message || 'Could not save phrase to Sprout.');
    } finally {
      setSavingCard(false);
    }
  }

  return (
    <section className="mc-card mc-sprout" aria-labelledby="mc-sprout-heading">
      <div className="mc-sprout-head">
        <div>
          <h2 id="mc-sprout-heading">
            <Headphones size={18} aria-hidden="true" /> Sprout Ear-First Audio Companion
            <span className={`mc-sprout-pill is-${active ? streamState : 'idle'}`}>
              {!active ? 'Standby' : streamState === 'live' ? 'Listening live' : streamState === 'connecting' ? 'Connecting…' : 'Ready'}
            </span>
          </h2>
          <p className="mc-muted mc-sprout-sub">
            Hear real HK Cantonese &amp; Taiwan Mandarin speech while you play — triggered by survival
            moments (bedtime, low HP, rare ore, rain) or gentle Mining Radio FSRS ear-reviews. No client mod required.
          </p>
        </div>
        <button
          type="button"
          className={`mc-btn ${active ? 'mc-btn-secondary' : 'mc-btn-primary'}`}
          onClick={() => setActive((prev) => !prev)}
        >
          {active ? <><Square size={14} aria-hidden="true" /> Stop Audio Companion</> : <><Headphones size={15} aria-hidden="true" /> Start Audio Companion</>}
        </button>
      </div>

      {active && (
        <div className="mc-sprout-body">
          <div className="mc-sprout-controls">
            <div className="mc-sprout-seg" role="group" aria-label="Spoken language lane">
              <button
                type="button"
                className={lane === 'cantonese' ? 'is-active' : ''}
                aria-pressed={lane === 'cantonese'}
                onClick={() => setLane('cantonese')}
              >
                HK Cantonese
              </button>
              <button
                type="button"
                className={lane === 'mandarin' ? 'is-active' : ''}
                aria-pressed={lane === 'mandarin'}
                onClick={() => setLane('mandarin')}
              >
                TW Mandarin
              </button>
            </div>

            <label className="mc-sprout-toggle">
              <input
                type="checkbox"
                checked={situationalOn}
                onChange={(e) => setSituationalOn(e.target.checked)}
              />
              <span>Situational triggers</span>
            </label>

            <label className="mc-sprout-toggle">
              <input
                type="checkbox"
                checked={radioOn}
                onChange={(e) => setRadioOn(e.target.checked)}
              />
              <Radio size={14} />
              <span>Mining Radio</span>
            </label>

            {radioOn && (
              <select
                className="mc-sprout-select"
                aria-label="Mining Radio interval"
                value={radioSeconds}
                onChange={(e) => setRadioSeconds(Number(e.target.value))}
              >
                <option value={45}>Every 45s</option>
                <option value={60}>Every 60s</option>
                <option value={90}>Every 90s</option>
                <option value={120}>Every 2m</option>
              </select>
            )}

            <label className="mc-sprout-toggle">
              <input
                type="checkbox"
                checked={autoReveal}
                onChange={(e) => setAutoReveal(e.target.checked)}
              />
              <span>Auto-show text</span>
            </label>
          </div>

          <div className="mc-sprout-triggers" aria-label="Test live gameplay triggers">
            <span className="mc-sprout-triggers-label">Try a trigger:</span>
            <button type="button" className="mc-btn mc-btn-secondary" onClick={() => handleSimulate('bed_enter')}>
              Bedtime
            </button>
            <button type="button" className="mc-btn mc-btn-secondary" onClick={() => handleSimulate('low_health')}>
              Watch out!
            </button>
            <button type="button" className="mc-btn mc-btn-secondary" onClick={() => handleSimulate('rare_ore')}>
              Found diamonds
            </button>
            <button type="button" className="mc-btn mc-btn-secondary" onClick={() => handleSimulate('weather_rain')}>
              Rain
            </button>
            <button type="button" className="mc-btn mc-btn-secondary" onClick={() => pickPromptCard('prompt')}>
              <Volume2 size={13} aria-hidden="true" /> Speak Sprout Card
            </button>
          </div>

          {current ? (
            <div className="mc-sprout-stage">
              <div className="mc-sprout-stage-top">
                <span className="mc-sprout-badge">
                  {TRIGGER_LABELS[current.triggerKey] || 'Sprout Phrase'}
                  {current.isFsrs ? ' · FSRS' : ''}
                </span>
                <div className="mc-sprout-stage-actions">
                  <button
                    type="button"
                    className="mc-btn mc-btn-secondary"
                    onClick={() => speakText(primaryText(current, lane), lane)}
                  >
                    <Volume2 size={14} /> Replay
                  </button>
                  {!revealed && (
                    <button
                      type="button"
                      className="mc-btn mc-btn-secondary"
                      onClick={() => setRevealed(true)}
                    >
                      <Eye size={14} /> Reveal
                    </button>
                  )}
                  {!current.isFsrs && deck?.connected && !savedIds[current.id] && (
                    <button
                      type="button"
                      className="mc-btn mc-btn-secondary"
                      disabled={savingCard}
                      onClick={handleSaveToSprout}
                    >
                      <BookmarkPlus size={14} /> {savingCard ? 'Saving…' : 'Save to Sprout'}
                    </button>
                  )}
                </div>
              </div>

              {revealed ? (
                <div className="mc-sprout-phrase">
                  <p className="mc-sprout-hanzi">{primaryText(current, lane)}</p>
                  <p className="mc-sprout-reading">{primaryReading(current, lane)}</p>
                  <p className="mc-sprout-english">{current.english}</p>
                  {bridgeText(current, lane) && (
                    <p className="mc-sprout-bridge">
                      <strong>{lane === 'cantonese' ? 'TW Mandarin:' : 'HK Cantonese:'}</strong>{' '}
                      {bridgeText(current, lane)}{' '}
                      <span className="mc-sprout-bridge-read">({bridgeReading(current, lane)})</span>
                    </p>
                  )}
                  {current.bridge_note && (
                    <p className="mc-sprout-note">{current.bridge_note}</p>
                  )}
                </div>
              ) : (
                <div className="mc-sprout-ear-hidden">
                  <p>Listen first — click <strong>Reveal</strong> or type <code>/s ?</code> in Minecraft chat to check.</p>
                </div>
              )}

              <div className="mc-sprout-grade-row">
                {RATINGS.map((r) => (
                  <button
                    key={r.value}
                    type="button"
                    className={`mc-btn mc-btn-secondary mc-grade-${r.tone}`}
                    disabled={grading}
                    onClick={() => handleGrade(r.value)}
                  >
                    {r.label}
                  </button>
                ))}
                <button
                  type="button"
                  className="mc-btn mc-btn-secondary"
                  onClick={() => pickPromptCard('prompt')}
                >
                  <RotateCcw size={13} /> Next
                </button>
              </div>
            </div>
          ) : (
            <p className="mc-muted mc-sprout-empty">
              Companion is listening! Tap any trigger above, turn on <strong>Mining Radio</strong>, or type{' '}
              <code>/s</code> inside Minecraft chat.
            </p>
          )}

          <div className="mc-sprout-foot">
            <span>{statusMsg}</span>
            <span className="mc-sprout-chat-hint">
              In Minecraft chat: <code>/s</code> speak · <code>/s r</code> replay · <code>/s ?</code> reveal · <code>/s 1-4</code> grade FSRS
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
