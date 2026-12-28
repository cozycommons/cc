import React, { useMemo, useSyncExternalStore } from 'react';
import { normalizeText } from './vodSearch.js';

export const RECENT_SEARCHES_KEY = 'cozy-fridge:recent-searches:v1';
export const MAX_RECENT_SEARCHES = 8;

const MAX_TERM_LEN = 120;
const EMPTY_RECENT = [];

const listeners = new Set();
let lastRaw = null;
let lastRecent = EMPTY_RECENT;

function readStorage(key) {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function cleanTerm(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_TERM_LEN);
}

export function readRecentSearches() {
  const raw = readStorage(RECENT_SEARCHES_KEY);
  if (raw === lastRaw) return lastRecent;
  if (!raw) {
    lastRaw = raw;
    lastRecent = EMPTY_RECENT;
    return lastRecent;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    lastRaw = raw;
    lastRecent = EMPTY_RECENT;
    return lastRecent;
  }
  if (!Array.isArray(parsed)) {
    lastRaw = raw;
    lastRecent = EMPTY_RECENT;
    return lastRecent;
  }
  const seen = new Set();
  const clean = [];
  for (const item of parsed) {
    const term = cleanTerm(item);
    if (!term) continue;
    const key = normalizeText(term);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    clean.push(term);
    if (clean.length >= MAX_RECENT_SEARCHES) break;
  }
  lastRaw = raw;
  lastRecent = clean.length > 0 ? clean : EMPTY_RECENT;
  return lastRecent;
}

function persistRecent(list) {
  const trimmed = list.slice(0, MAX_RECENT_SEARCHES);
  const serialized = JSON.stringify(trimmed);
  if (writeStorage(RECENT_SEARCHES_KEY, serialized)) {
    lastRaw = serialized;
    lastRecent = trimmed.length > 0 ? trimmed : EMPTY_RECENT;
  }
  notify();
  return trimmed;
}

export function addRecentSearch(term) {
  const clean = cleanTerm(term);
  const current = readRecentSearches();
  if (!clean) return current;
  const key = normalizeText(clean);
  if (!key) return current;
  const deduped = current.filter((item) => normalizeText(item) !== key);
  return persistRecent([clean, ...deduped]);
}

export function removeRecentSearch(term) {
  const key = normalizeText(cleanTerm(term));
  const current = readRecentSearches();
  if (!key) return current;
  const next = current.filter((item) => normalizeText(item) !== key);
  if (next.length === current.length) return current;
  return persistRecent(next);
}

export function clearRecentSearches() {
  return persistRecent([]);
}

function subscribe(listener) {
  listeners.add(listener);
  if (typeof window !== 'undefined') window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', listener);
  };
}

export function useRecentSearches() {
  const recent = useSyncExternalStore(subscribe, readRecentSearches, () => EMPTY_RECENT);
  return useMemo(
    () => ({
      recent,
      add: addRecentSearch,
      remove: removeRecentSearch,
      clear: clearRecentSearches,
    }),
    [recent],
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMatchRanges(text, words) {
  const cleanWords = [...new Set(words.map((word) => normalizeText(word)).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (cleanWords.length === 0) return [];

  let norm = '';
  const mapStart = [];
  const mapEnd = [];
  let offset = 0;
  for (const ch of text) {
    const piece = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    for (let i = 0; i < piece.length; i += 1) {
      norm += piece[i];
      mapStart.push(offset);
      mapEnd.push(offset + ch.length);
    }
    offset += ch.length;
  }
  if (!norm) return [];

  const pattern = new RegExp(cleanWords.map(escapeRegExp).join('|'), 'g');
  const ranges = [];
  let match;
  while ((match = pattern.exec(norm)) !== null) {
    if (match[0].length === 0) break;
    const start = mapStart[match.index];
    const end = mapEnd[match.index + match[0].length - 1];
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1]) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }
  return ranges;
}

export function HighlightText({ text, words }) {
  if (typeof text !== 'string' || !text) return text || null;
  if (!Array.isArray(words) || words.length === 0) return text;
  const ranges = findMatchRanges(text, words);
  if (ranges.length === 0) return text;

  const parts = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i];
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(React.createElement('mark', { key: `${start}-${end}`, className: 'fridge-mark' }, text.slice(start, end)));
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return React.createElement(React.Fragment, null, ...parts);
}
