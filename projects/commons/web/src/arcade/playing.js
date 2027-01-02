import {isAutomated} from '../perf/automated.js';
import {buildSha} from '../perf/incident.js';
import {deviceFacts} from '../perf/forensics.js';

// iOS closes a page that uses too much memory without a word. So a game on the screen leaves a note that it is being
// played and takes it back when it ends in any normal way. A note that is still there on the next visit is a page that died.
// An automated browser neither leaves a note nor takes one: its games are not reported, and a person's note is for their next visit.
const NOTE = 'cozy-kids-playing';
const TAB = 'cozy-kids-tab';
const BEAT_MS = 15_000;
// Without locks, a note this fresh may be of a game in another tab.
const FRESH_MS = 3 * BEAT_MS;
const STALE_MS = 24 * 60 * 60_000;

function readNote() {
  try {
    const note = JSON.parse(localStorage.getItem(NOTE));
    return note && typeof note.game === 'string' && Number.isFinite(note.startedAt) && Number.isFinite(note.lastAliveAt) ? note : null;
  } catch {
    return null;
  }
}

function writeNote(note) {
  try {
    if (note) localStorage.setItem(NOTE, JSON.stringify(note));
    else localStorage.removeItem(NOTE);
  } catch {
    // Without storage there is no note, and nothing to tell on the next visit.
  }
}

// Stays the same when the page loads again in this tab, as iOS does by itself after it closed one.
function tabId() {
  try {
    const known = sessionStorage.getItem(TAB);
    if (known) return known;
    const made = Math.random().toString(36).slice(2, 12);
    sessionStorage.setItem(TAB, made);
    return made;
  } catch {
    return null;
  }
}

/** Keeps the note while a game is on the screen. The answer ends it. */
export function startPlaying(facts) {
  if (isAutomated()) return () => {};
  const startedAt = Date.now();
  const note = {...facts, tab: tabId(), build: buildSha(), device: deviceFacts(), startedAt};
  let beat = null;
  let release = () => {};
  const forget = () => { if (readNote()?.launchId === note.launchId) writeNote(null); };
  const rest = () => { clearInterval(beat); beat = null; forget(); };
  const live = () => writeNote({...note, lastAliveAt: Date.now()});
  // A page that is not on the screen is closed all the time, to make room, and nobody sees that.
  const follow = () => {
    if (document.visibilityState === 'hidden') return rest();
    if (beat) return undefined;
    live();
    beat = setInterval(live, BEAT_MS);
    return undefined;
  };
  // The browser gives a lock back when its page dies, however that happens.
  void navigator.locks?.request?.(NOTE, {mode: 'shared'}, () => new Promise((resolve) => { release = resolve; }))?.catch?.(() => {});
  document.addEventListener('visibilitychange', follow);
  window.addEventListener('pageshow', follow);
  window.addEventListener('pagehide', rest);
  window.addEventListener('beforeunload', forget);
  follow();
  return () => {
    document.removeEventListener('visibilitychange', follow);
    window.removeEventListener('pageshow', follow);
    window.removeEventListener('pagehide', rest);
    window.removeEventListener('beforeunload', forget);
    rest();
    release();
  };
}

async function playedElsewhere(note) {
  if (typeof navigator.locks?.query === 'function') {
    try {
      const {held} = await navigator.locks.query();
      return held.some(({name}) => name === NOTE);
    } catch {
      // Then the note itself has to say.
    }
  }
  return note.tab !== tabId() && Date.now() - note.lastAliveAt < FRESH_MS;
}

/** The game that the device closed on the last visit, once. Null when there was none, or it is still being played. */
export async function takeKilledGame() {
  if (isAutomated()) return null;
  const note = readNote();
  if (!note) return null;
  if (await playedElsewhere(note)) return null;
  if (readNote()?.launchId === note.launchId) writeNote(null);
  const silentMs = Date.now() - note.lastAliveAt;
  if (silentMs > STALE_MS || silentMs < 0) return null;
  const playMs = Math.max(0, note.lastAliveAt - note.startedAt);
  return {
    report: {outcome: 'killed', surface: 'kids', game: note.game, trace: note.trace, build: note.build, play_ms: Math.min(86_400_000, playMs)},
    forensics: {
      error_detail: `oom_or_kill: the page ended without a word with the game on the screen, last seen ${Math.round(silentMs / 1000)} s before this visit`,
      device: typeof note.device === 'string' ? note.device : undefined,
    },
  };
}
