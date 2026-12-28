import React, { useEffect, useState } from "react";
import { bridgeNames, bundledText, getLanguage, phraseNames, type LanguageText } from "../languages";
import { Button } from "@ui-sdk/react/button";
import { Copy, ExternalLink, Search, Trash2, Upload } from "lucide-react";
import {
  sproutApi,
  type CorpusSearchResult,
  type FridgeLibraryItem,
  type Lane,
  type LearnShelfItem,
  type TutorBrief,
  type TutorSession,
} from "../api";
import { parseChatGptExportClientSide, type ExportedLanguageChat } from "../exportParser";
import { loadFridgeCorpusLane, searchFridgeCorpus, type FridgeCorpusHit } from "../fridgeData";

const examples: Record<Lane, LanguageText> = {
  cantonese: { text: "慢慢嚟，唔使急", reading: "maan6 maan2 lai4, m4 sai2 gap1" },
  mandarin: { text: "慢慢來，不用急", reading: "màn màn lái, bú yòng jí" },
};

interface CorpusViewProps {
  lane: Lane;
  tutorSessions: TutorSession[];
  learnShelf: LearnShelfItem[];
  fridgeCorpusLib?: FridgeLibraryItem | null;
  onRefreshState: () => Promise<void>;
}

export function CorpusView({
  lane,
  tutorSessions,
  learnShelf,
  fridgeCorpusLib = null,
  onRefreshState,
}: CorpusViewProps) {
  const [brief, setBrief] = useState<TutorBrief | null>(null);
  const [copied, setCopied] = useState(false);

  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<CorpusSearchResult | null>(null);
  const [fridgeHits, setFridgeHits] = useState<FridgeCorpusHit[]>([]);
  const [fridgeCorpusThawing, setFridgeCorpusThawing] = useState(false);

  const [dumpText, setDumpText] = useState("");
  const [dumpReading, setDumpReading] = useState("");
  const [dumpEnglish, setDumpEnglish] = useState("");
  const [dumpQueue, setDumpQueue] = useState(true);

  const [tutorTitle, setTutorTitle] = useState("");
  const [tutorNotes, setTutorNotes] = useState("");

  const [exportChats, setExportChats] = useState<ExportedLanguageChat[]>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void loadBriefAndCorpus("");
  }, [lane, fridgeCorpusLib]);

  async function loadBriefAndCorpus(q: string) {
    try {
      const [b, c] = await Promise.all([
        sproutApi.brief(),
        sproutApi.searchCorpus(q, lane),
      ]);
      setBrief(b);
      setSearchResult(c);

      if (fridgeCorpusLib && q.trim()) {
        setFridgeCorpusThawing(false);
        try {
          const rows = await loadFridgeCorpusLane(fridgeCorpusLib, lane, {
            onThawing: () => setFridgeCorpusThawing(true),
          });
          setFridgeHits(searchFridgeCorpus(rows, lane, q, 20));
        } catch {
          setFridgeHits([]);
        } finally {
          setFridgeCorpusThawing(false);
        }
      } else {
        setFridgeHits([]);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not load your phrases");
    }
  }

  async function handleSaveFridgeHit(hit: FridgeCorpusHit) {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await sproutApi.ingestCorpus(
        [
          {
            language: lane,
            text: hit.text,
            reading: hit.reading,
            english: hit.english,
            source_label: `fridge:${hit.source || "corpus"}`,
          },
        ],
        true,
      );
      setStatusMsg(
        res.inserted > 0
          ? "Saved to your phrases and review."
          : "Already in your saved phrases.",
      );
      await onRefreshState();
      await loadBriefAndCorpus(query);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not save sentence");
    } finally {
      setBusy(false);
    }
  }

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    await loadBriefAndCorpus(query);
  }

  async function handleCopyBrief() {
    if (!brief) return;
    await navigator.clipboard?.writeText(brief.markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  async function handleDumpSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!dumpText.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await sproutApi.ingestCorpus(
        [
          {
            language: lane,
            text: dumpText.trim(),
            reading: dumpReading.trim(),
            english: dumpEnglish.trim(),
            source_label: "personal-dump",
          },
        ],
        dumpQueue,
      );
      setStatusMsg(
        res.inserted > 0
          ? `Saved phrase${res.cards_added ? " and queued for Ear Review" : ""}.`
          : "Already in your saved phrases.",
      );
      setDumpText("");
      setDumpReading("");
      setDumpEnglish("");
      await onRefreshState();
      await loadBriefAndCorpus(query);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not save phrase");
    } finally {
      setBusy(false);
    }
  }

  async function handleTutorDrop(e: React.FormEvent) {
    e.preventDefault();
    if (!tutorTitle.trim() || !tutorNotes.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await sproutApi.saveTutorSession({
        lane,
        title: tutorTitle.trim(),
        raw_notes: tutorNotes.trim(),
        ingest_lines: true,
        add_to_review: false,
      });
      setStatusMsg(
        `Saved session "${res.session.title}" · extracted ${res.extracted_lines} Chinese lines (${res.ingested} new saved).`,
      );
      setTutorTitle("");
      setTutorNotes("");
      await onRefreshState();
      await loadBriefAndCorpus(query);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not save tutor session");
    } finally {
      setBusy(false);
    }
  }

  async function handleExportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    try {
      const text = await file.text();
      const chats = parseChatGptExportClientSide(text);
      setExportChats(chats);
      setStatusMsg(`Parsed on-device: found ${chats.length} conversations containing Chinese lines.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not parse conversations.json");
    }
  }

  async function handleImportExportChat(chat: ExportedLanguageChat) {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await sproutApi.saveTutorSession({
        lane: chat.detectedLane,
        title: chat.title.slice(0, 120),
        raw_notes: chat.rawNotes,
        ingest_lines: true,
        add_to_review: false,
      });
      setStatusMsg(`Imported "${chat.title}" (${res.ingested} new phrases saved).`);
      await onRefreshState();
      await loadBriefAndCorpus(query);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCorpus(id: string) {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      return;
    }
    setBusy(true);
    try {
      await sproutApi.deleteCorpusItem(id);
      setConfirmDeleteId(null);
      await onRefreshState();
      await loadBriefAndCorpus(query);
    } finally {
      setBusy(false);
    }
  }

  const [shelfLang] = getLanguage(lane).contentTags;
  const filteredShelf = learnShelf.filter((item) => item.lang === shelfLang || item.lang === "both");

  return (
    <div className="sp-stack">
      {statusMsg && <div className="sp-banner" role="status">{statusMsg}</div>}
      {errorMsg && <div className="sp-alert" role="alert">{errorMsg}</div>}

      <section className="sp-card sp-stack" aria-labelledby="lake-heading">
        <div>
          <h2 id="lake-heading">My phrases</h2>
          <p className="sp-muted" style={{ margin: "4px 0 0" }}>
            Save anything you want to say. Only you can see it.
          </p>
        </div>

        <form className="sp-phrase-row sp-stack" onSubmit={handleDumpSubmit}>
          <div className="sp-grid-2">
            <div className="sp-field">
              <label htmlFor="dump-text">Phrase to save ({phraseNames[lane]})</label>
              <input
                id="dump-text"
                className="sp-input"
                value={dumpText}
                onChange={(e) => setDumpText(e.target.value)}
                placeholder={examples[lane].text}
                required
              />
            </div>
            <div className="sp-field">
              <label htmlFor="dump-reading">Reading (optional)</label>
              <input
                id="dump-reading"
                className="sp-input"
                value={dumpReading}
                onChange={(e) => setDumpReading(e.target.value)}
                placeholder={examples[lane].reading}
              />
            </div>
          </div>
          <div className="sp-row sp-row--between">
            <div className="sp-field" style={{ flex: "1 1 240px" }}>
              <label htmlFor="dump-english">Meaning or context</label>
              <input
                id="dump-english"
                className="sp-input"
                value={dumpEnglish}
                onChange={(e) => setDumpEnglish(e.target.value)}
                placeholder="Take your time, no rush"
              />
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, minHeight: 44, fontSize: "var(--text-sm)" }}>
              <input type="checkbox" checked={dumpQueue} onChange={(e) => setDumpQueue(e.target.checked)} />
              Also add to review
            </label>
            <Button type="submit" className="sp-btn--primary" disabled={busy}>
              Save phrase
            </Button>
          </div>
        </form>

        <form className="sp-row" onSubmit={handleSearch}>
          <input
            aria-label="Search phrases"
            className="sp-input"
            style={{ flex: "1 1 240px" }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search phrases"
          />
          <Button type="submit">
            <Search size={16} aria-hidden="true" />
            Search
          </Button>
        </form>

        {searchResult && (
          <div className="sp-stack">
            <div className="sp-row sp-row--between">
              <strong>Saved phrases ({searchResult.items.length})</strong>
            </div>
            {searchResult.items.length === 0 ? (
              <p className="sp-muted" style={{ margin: 0 }}>
                Nothing saved here yet. Add a phrase above, or paste notes from a class below.
              </p>
            ) : (
              <div className="sp-phrase-list">
                {searchResult.items.map((item) => (
                  <div key={item.id} className="sp-phrase-row">
                    <div className="sp-row sp-row--between">
                      <div>
                        <div className="sp-hanzi">{item.text}</div>
                        {item.reading && <div className="sp-reading">{item.reading}</div>}
                        {item.english && <div>{item.english}</div>}
                      </div>
                      <div className="sp-row">
                        <span className="sp-pill">{item.source_label}</span>
                        <Button
                          className="sp-btn--sm sp-btn--danger"
                          aria-label={
                            confirmDeleteId === item.id
                              ? `Confirm delete ${item.text}`
                              : `Delete ${item.text}`
                          }
                          data-agent-confirm={
                            confirmDeleteId === item.id
                              ? `Delete "${item.text}" from your saved phrases?`
                              : undefined
                          }
                          onClick={() => handleDeleteCorpus(item.id)}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          {confirmDeleteId === item.id ? "Confirm delete" : null}
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {fridgeCorpusThawing && (
              <div className="sp-banner" role="status">
                Getting more examples. They show up here by themselves.
              </div>
            )}

            {fridgeHits.length > 0 && (
              <div className="sp-stack">
                <span className="sp-eyebrow">
                  MORE EXAMPLES
                </span>
                <div className="sp-phrase-list">
                  {fridgeHits.slice(0, 8).map((hit, idx) => (
                    <div key={hit.id || `${hit.text}-${idx}`} className="sp-phrase-row">
                      <div className="sp-row sp-row--between">
                        <strong>{hit.text}</strong>
                        <Button
                          className="sp-btn--sm"
                          disabled={busy}
                          onClick={() => handleSaveFridgeHit(hit)}
                        >
                          Save phrase
                        </Button>
                      </div>
                      {hit.reading && <div className="sp-reading">{hit.reading}</div>}
                      {hit.english && <div className="sp-muted">{hit.english}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {searchResult.open_matches.length > 0 && (
              <div className="sp-stack">
                <span className="sp-eyebrow">EVERYDAY EXAMPLES</span>
                <div className="sp-phrase-list">
                  {searchResult.open_matches.slice(0, 6).map((bp) => (
                    <div key={bp.id} className="sp-phrase-row">
                      <div className="sp-row sp-row--between">
                        <strong>
                          {bundledText(bp, lane).text}
                        </strong>
                        <span className="sp-pill">CC-BY 2.0</span>
                      </div>
                      <div className="sp-reading">
                        {bundledText(bp, lane).reading}
                      </div>
                      <div className="sp-muted">
                        {bp.english} ·{" "}
                        {bundledText(bp, bridgeNames[lane].to).text}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <div className="sp-grid-2">
        <section className="sp-card sp-stack" aria-labelledby="tutor-drop-heading">
          <div>
            <h3 id="tutor-drop-heading">Paste notes from a class</h3>
          </div>
          <form className="sp-stack" onSubmit={handleTutorDrop}>
            <div className="sp-field">
              <label htmlFor="tutor-title">Session title</label>
              <input
                id="tutor-title"
                className="sp-input"
                value={tutorTitle}
                onChange={(e) => setTutorTitle(e.target.value)}
                placeholder="Tuesday class: ordering coffee"
                required
              />
            </div>
            <div className="sp-field">
              <label htmlFor="tutor-notes">Notes or voice transcript</label>
              <textarea
                id="tutor-notes"
                className="sp-textarea"
                value={tutorNotes}
                onChange={(e) => setTutorNotes(e.target.value)}
                placeholder="Paste Chinese sentences or tutor corrections..."
                required
              />
            </div>
            <Button type="submit" className="sp-btn--primary" disabled={busy}>
              Save the phrases
            </Button>
          </form>
          {tutorSessions.length > 0 && (
            <div className="sp-stack">
              <span className="sp-eyebrow">RECENT CLASSES</span>
              {tutorSessions.slice(0, 4).map((s) => (
                <div key={s.id} className="sp-row sp-row--between sp-muted">
                  <span>{s.title}</span>
                  <span>{s.extracted_count} lines</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="sp-card sp-stack" aria-labelledby="chatgpt-export-heading">
          <div>
            <h3 id="chatgpt-export-heading">Bring in ChatGPT voice chats</h3>
            <p className="sp-muted" style={{ margin: "4px 0 0" }}>
              Select conversations.json from a ChatGPT export. It is read on this device, and unrelated chats never leave it.
            </p>
          </div>
          <label className="sp-btn" style={{ width: "fit-content" }}>
            <Upload size={16} aria-hidden="true" />
            Choose conversations.json
            <input
              type="file"
              accept=".json,application/json"
              onChange={handleExportFile}
              style={{ display: "none" }}
            />
          </label>
          {exportChats.length > 0 && (
            <div className="sp-phrase-list">
              {exportChats.slice(0, 8).map((chat) => (
                <div key={chat.id} className="sp-phrase-row">
                  <div className="sp-row sp-row--between">
                    <strong>{chat.title}</strong>
                    <span className="sp-pill">
                      {chat.detectedLane} · {chat.chineseLineCount} lines
                    </span>
                  </div>
                  <div className="sp-muted">{chat.previewLines.slice(0, 2).join(" / ")}</div>
                  <Button
                    className="sp-btn--sm"
                    disabled={busy}
                    onClick={() => handleImportExportChat(chat)}
                  >
                    Import phrases
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="sp-card sp-stack" aria-labelledby="brief-heading">
        <div className="sp-row sp-row--between">
          <div>
            <h2 id="brief-heading">Going to a class?</h2>
            <p className="sp-muted" style={{ margin: "4px 0 0" }}>
              Copy a short summary of your level and phrases for a tutor or a voice assistant.
            </p>
          </div>
          <Button className="sp-btn--primary" onClick={handleCopyBrief} disabled={!brief}>
            <Copy size={16} aria-hidden="true" />
            {copied ? "Copied" : "Copy summary"}
          </Button>
        </div>
      </section>

      <section className="sp-card sp-stack" aria-labelledby="learn-shelf-heading">
        <div>
          <h2 id="learn-shelf-heading">Good places to learn more</h2>
          <p className="sp-muted" style={{ margin: "4px 0 0" }}>
            These open on the creators' own sites.
          </p>
        </div>
        <div className="sp-grid-2">
          {filteredShelf.map((item) => (
            <article key={item.id} className="sp-phrase-row">
              <div className="sp-row sp-row--between">
                <strong>{item.title}</strong>
                <span className="sp-pill">{item.job}</span>
              </div>
              <p className="sp-muted" style={{ margin: 0 }}>
                {item.why}
              </p>
              <div className="sp-row">
                <a className="sp-back" href={item.url} target="_blank" rel="noreferrer">
                  Open resource
                  <ExternalLink size={14} aria-hidden="true" />
                </a>
                {item.first_pick && item.first_pick.url !== item.url && (
                  <a className="sp-back" href={item.first_pick.url} target="_blank" rel="noreferrer">
                    First pick
                    <ExternalLink size={14} aria-hidden="true" />
                  </a>
                )}
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
