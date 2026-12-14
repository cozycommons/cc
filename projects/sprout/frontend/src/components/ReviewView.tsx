import React, { useMemo, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Plus, Trash2, Volume2 } from "lucide-react";
import type { EarCard, Lane } from "../api";
import { speakPhrase } from "../speech";

interface ReviewViewProps {
  lane: Lane;
  bridgeVisible: boolean;
  cards: EarCard[];
  onReview: (cardId: string, rating: 1 | 2 | 3 | 4) => Promise<void>;
  onDeleteCard: (cardId: string) => Promise<void>;
  onCreateCard: (card: {
    canto_trad?: string;
    canto_jyutping?: string;
    mando_trad?: string;
    mando_pinyin?: string;
    english: string;
    bridge_note?: string;
  }) => Promise<void>;
  onJumpSpeak: () => void;
}

export function ReviewView({
  lane,
  bridgeVisible,
  cards,
  onReview,
  onDeleteCard,
  onCreateCard,
  onJumpSpeak,
}: ReviewViewProps) {
  const [revealStep, setRevealStep] = useState<0 | 1 | 2>(0);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [hanzi, setHanzi] = useState("");
  const [reading, setReading] = useState("");
  const [english, setEnglish] = useState("");
  const [note, setNote] = useState("");

  const nowMs = Date.now();
  const dueCards = useMemo(() => cards.filter((c) => c.due_at <= nowMs), [cards, nowMs]);
  const activeCard = dueCards[0] ?? cards[0] ?? null;

  async function handleGrade(rating: 1 | 2 | 3 | 4) {
    if (!activeCard) return;
    setBusy(true);
    try {
      await onReview(activeCard.id, rating);
      setRevealStep(0);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(card: EarCard) {
    if (confirmDeleteId !== card.id) {
      setConfirmDeleteId(card.id);
      return;
    }
    setBusy(true);
    try {
      await onDeleteCard(card.id);
      setConfirmDeleteId(null);
      setRevealStep(0);
    } finally {
      setBusy(false);
    }
  }

  async function handleAddSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!hanzi.trim() || !english.trim()) return;
    setBusy(true);
    try {
      await onCreateCard(
        lane === "cantonese"
          ? { canto_trad: hanzi.trim(), canto_jyutping: reading.trim(), english: english.trim(), bridge_note: note.trim() }
          : { mando_trad: hanzi.trim(), mando_pinyin: reading.trim(), english: english.trim(), bridge_note: note.trim() },
      );
      setHanzi("");
      setReading("");
      setEnglish("");
      setNote("");
      setShowAdd(false);
    } finally {
      setBusy(false);
    }
  }

  const cardHanzi = activeCard
    ? lane === "cantonese"
      ? activeCard.canto_trad || activeCard.mando_trad
      : activeCard.mando_trad || activeCard.canto_trad
    : "";
  const cardReading = activeCard
    ? lane === "cantonese"
      ? activeCard.canto_jyutping || activeCard.mando_pinyin
      : activeCard.mando_pinyin || activeCard.canto_jyutping
    : "";
  const bridgeHanzi = activeCard
    ? lane === "cantonese"
      ? activeCard.mando_trad
      : activeCard.canto_trad
    : "";
  const bridgeReading = activeCard
    ? lane === "cantonese"
      ? activeCard.mando_pinyin
      : activeCard.canto_jyutping
    : "";

  return (
    <div className="sp-stack">
      <section className="sp-card sp-stack" aria-labelledby="review-heading">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">EAR-FIRST FSRS REVIEW</p>
            <h2 id="review-heading">
              {dueCards.length > 0 ? `${dueCards.length} due now` : "All caught up"}
            </h2>
          </div>
          <Button onClick={() => setShowAdd((v) => !v)}>
            <Plus size={16} aria-hidden="true" />
            {showAdd ? "Close form" : "Add custom phrase"}
          </Button>
        </div>

        {showAdd && (
          <form className="sp-phrase-row" onSubmit={handleAddSubmit}>
            <div className="sp-grid-2">
              <div className="sp-field">
                <label htmlFor="card-hanzi">
                  {lane === "cantonese" ? "Cantonese phrase" : "Taiwan Mandarin phrase"}
                </label>
                <input
                  id="card-hanzi"
                  className="sp-input"
                  value={hanzi}
                  onChange={(e) => setHanzi(e.target.value)}
                  placeholder={lane === "cantonese" ? "唔該借借" : "不好意思借過"}
                  required
                />
              </div>
              <div className="sp-field">
                <label htmlFor="card-reading">
                  {lane === "cantonese" ? "Jyutping (optional)" : "Pinyin (optional)"}
                </label>
                <input
                  id="card-reading"
                  className="sp-input"
                  value={reading}
                  onChange={(e) => setReading(e.target.value)}
                  placeholder={lane === "cantonese" ? "m4 goi1 ze3 ze3" : "bù hǎo yì si jiè guò"}
                />
              </div>
            </div>
            <div className="sp-grid-2">
              <div className="sp-field">
                <label htmlFor="card-english">Meaning</label>
                <input
                  id="card-english"
                  className="sp-input"
                  value={english}
                  onChange={(e) => setEnglish(e.target.value)}
                  placeholder="Excuse me, coming through"
                  required
                />
              </div>
              <div className="sp-field">
                <label htmlFor="card-note">Character hook or bridge note</label>
                <input
                  id="card-note"
                  className="sp-input"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional memory cue"
                />
              </div>
            </div>
            <div className="sp-row">
              <Button type="submit" className="sp-btn--primary" disabled={busy}>
                Save to Ear Review
              </Button>
            </div>
          </form>
        )}

        {!activeCard ? (
          <div className="sp-phrase-row">
            <p style={{ margin: 0 }}>
              Your review queue is empty. Queue an Open CC-BY Phrase Pack from Speak or add a personal phrase above.
            </p>
            <div className="sp-row">
              <Button className="sp-btn--primary" onClick={onJumpSpeak}>
                Browse Phrase Packs
              </Button>
            </div>
          </div>
        ) : (
          <div className="sp-phrase-row sp-stack">
            <div className="sp-row sp-row--between">
              <span className="sp-pill">
                Reps {activeCard.reps} · Stability {activeCard.stability}d
              </span>
              <Button
                className="sp-btn--sm sp-btn--danger"
                data-agent-confirm={
                  confirmDeleteId === activeCard.id
                    ? `Remove "${activeCard.english}" from Ear Review?`
                    : undefined
                }
                disabled={busy}
                onClick={() => handleDelete(activeCard)}
              >
                <Trash2 size={14} aria-hidden="true" />
                {confirmDeleteId === activeCard.id ? "Tap again to confirm remove" : "Remove"}
              </Button>
            </div>

            <div className="sp-row">
              <Button
                className="sp-btn--primary"
                onClick={() => speakPhrase(cardHanzi, lane, 0.9)}
              >
                <Volume2 size={18} aria-hidden="true" />
                Listen first
              </Button>
              <Button onClick={() => speakPhrase(cardHanzi, lane, 0.72)}>
                Slow (0.7x)
              </Button>
              {revealStep === 0 && (
                <Button onClick={() => setRevealStep(1)}>Reveal text &amp; reading</Button>
              )}
              {revealStep === 1 && (
                <Button onClick={() => setRevealStep(2)}>Reveal meaning</Button>
              )}
            </div>

            {revealStep >= 1 && (
              <div>
                <div className="sp-hanzi">{cardHanzi}</div>
                {cardReading && <div className="sp-reading">{cardReading}</div>}
              </div>
            )}

            {revealStep >= 2 && (
              <div className="sp-stack">
                <div>
                  <strong>{activeCard.english}</strong>
                </div>
                {bridgeVisible && bridgeHanzi && (
                  <div className="sp-bridge-box">
                    <strong>{lane === "cantonese" ? "Taiwan Mandarin:" : "HK Cantonese:"}</strong>{" "}
                    {bridgeHanzi} {bridgeReading ? `(${bridgeReading})` : ""}
                  </div>
                )}
                {activeCard.bridge_note && (
                  <p className="sp-muted" style={{ margin: 0 }}>
                    {activeCard.bridge_note}
                  </p>
                )}
              </div>
            )}

            <div className="sp-row" role="group" aria-label="Grade recall">
              <Button disabled={busy} onClick={() => handleGrade(1)}>
                Again
              </Button>
              <Button disabled={busy} onClick={() => handleGrade(2)}>
                Hard
              </Button>
              <Button className="sp-btn--primary" disabled={busy} onClick={() => handleGrade(3)}>
                Good
              </Button>
              <Button disabled={busy} onClick={() => handleGrade(4)}>
                Easy
              </Button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
