import React, { useEffect, useState } from "react";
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
  const [fridgeCorpusTotal, setFridgeCorpusTotal] = useState(0);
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
          setFridgeCorpusTotal(rows.length);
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
      setErrorMsg(err instanceof Error ? err.message : "Could not load corpus");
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
          ? "Saved Fridge corpus sentence to your personal lake and Ear Review."
          : "Already in your personal lake.",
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
          ? `Saved to personal lake${res.cards_added ? " and queued for Ear Review" : ""}.`
          : "Already saved in your personal lake.",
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
        `Saved session "${res.session.title}" · extracted ${res.extracted_lines} Chinese lines (${res.ingested} new in lake).`,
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
      setStatusMsg(`Imported "${chat.title}" (${res.ingested} new phrases in lake).`);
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

  const shelfLang = lane === "cantonese" ? "yue" : "cmn";
  const filteredShelf = learnShelf.filter((item) => item.lang === shelfLang || item.lang === "both");

  return (
    <div className="sp-stack">
      {statusMsg && <div className="sp-banner" role="status">{statusMsg}</div>}
      {errorMsg && <div className="sp-alert" role="alert">{errorMsg}</div>}

      <section className="sp-card sp-stack" aria-labelledby="brief-heading">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">PRE-CLASS &amp; AI VOICE BRIEF</p>
            <h2 id="brief-heading">Share with a 1-on-1 tutor or voice agent</h2>
          </div>
          <Button className="sp-btn--primary" onClick={handleCopyBrief} disabled={!brief}>
            <Copy size={16} aria-hidden="true" />
            {copied ? "Copied brief" : "Copy Markdown"}
          </Button>
        </div>
        <pre className="sp-pre">{brief?.markdown ?? "Loading brief..."}</pre>
      </section>

      <section className="sp-card sp-stack" aria-labelledby="lake-heading">
        <div>
          <p className="sp-eyebrow">PERSONAL CORPUS LAKE + MCP INGEST</p>
          <h2 id="lake-heading">Dump phrases &amp; search your language lake</h2>
          <p className="sp-muted" style={{ margin: "4px 0 0" }}>
            Phrases saved here or pushed via Remote MCP (sprout_ingest_corpus) stay private in your personal Durable Object.
          </p>
        </div>

        <form className="sp-phrase-row sp-stack" onSubmit={handleDumpSubmit}>
          <div className="sp-grid-2">
            <div className="sp-field">
              <label htmlFor="dump-text">Phrase to save ({lane === "cantonese" ? "Cantonese" : "Taiwan Mandarin"})</label>
              <input
                id="dump-text"
                className="sp-input"
                value={dumpText}
                onChange={(e) => setDumpText(e.target.value)}
                placeholder={lane === "cantonese" ? "慢慢嚟，唔使急" : "慢慢來，不用急"}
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
                placeholder={lane === "cantonese" ? "maan6 maan2 lai4, m4 sai2 gap1" : "màn màn lái, bú yòng jí"}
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
              Also add to Ear Review
            </label>
            <Button type="submit" className="sp-btn--primary" disabled={busy}>
              Dump to Lake
            </Button>
          </div>
        </form>

        <form className="sp-row" onSubmit={handleSearch}>
          <input
            aria-label="Search personal lake and open CC-BY corpus"
            className="sp-input"
            style={{ flex: "1 1 240px" }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search personal phrases or CC-BY bridge pairs..."
          />
          <Button type="submit">
            <Search size={16} aria-hidden="true" />
            Search
          </Button>
        </form>

        {searchResult && (
          <div className="sp-stack">
            <div className="sp-row sp-row--between">
              <strong>Personal lake ({searchResult.items.length})</strong>
              <span className="sp-muted">Open CC-BY bridge matches: {searchResult.open_matches.length}</span>
            </div>
            {searchResult.items.length === 0 ? (
              <p className="sp-muted" style={{ margin: 0 }}>
                No personal phrases matched yet. Dump one above, paste tutor notes below, or call sprout_ingest_corpus from an agent.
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
                              ? `Delete "${item.text}" from your personal corpus lake?`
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
                Thawing {lane === "cantonese" ? "Cantonese" : "Mandarin"} corpus index from Cozy Fridge...
              </div>
            )}

            {fridgeHits.length > 0 && (
              <div className="sp-stack">
                <span className="sp-eyebrow">
                  FRIDGE CORPUS MATCHES
                  {fridgeCorpusTotal > 0 ? ` (${fridgeCorpusTotal.toLocaleString()} indexed)` : ""}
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
                          Save to lake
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
                <span className="sp-eyebrow">OPEN CC-BY BRIDGE MATCHES</span>
                <div className="sp-phrase-list">
                  {searchResult.open_matches.slice(0, 6).map((bp) => (
                    <div key={bp.id} className="sp-phrase-row">
                      <div className="sp-row sp-row--between">
                        <strong>
                          {lane === "cantonese" ? bp.canto_trad : bp.mando_trad}
                        </strong>
                        <span className="sp-pill">CC-BY 2.0</span>
                      </div>
                      <div className="sp-reading">
                        {lane === "cantonese" ? bp.canto_jyutping : bp.mando_pinyin}
                      </div>
                      <div className="sp-muted">
                        {bp.english} ·{" "}
                        {lane === "cantonese" ? bp.mando_trad : bp.canto_trad}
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
            <p className="sp-eyebrow">TUTOR &amp; VOICE NOTES</p>
            <h3 id="tutor-drop-heading">Paste a session transcript</h3>
          </div>
          <form className="sp-stack" onSubmit={handleTutorDrop}>
            <div className="sp-field">
              <label htmlFor="tutor-title">Session title</label>
              <input
                id="tutor-title"
                className="sp-input"
                value={tutorTitle}
                onChange={(e) => setTutorTitle(e.target.value)}
                placeholder="Tuesday tutor — ordering coffee"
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
              Extract &amp; save session
            </Button>
          </form>
          {tutorSessions.length > 0 && (
            <div className="sp-stack">
              <span className="sp-eyebrow">RECENT SESSIONS</span>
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
            <p className="sp-eyebrow">ON-DEVICE EXPORT PARSER</p>
            <h3 id="chatgpt-export-heading">Import ChatGPT voice chats locally</h3>
            <p className="sp-muted" style={{ margin: "4px 0 0" }}>
              Select conversations.json from a ChatGPT export. Parsing happens strictly in your browser — unrelated chats never leave your device.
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
                    Import into lake
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="sp-card sp-stack" aria-labelledby="learn-shelf-heading">
        <div>
          <p className="sp-eyebrow">LINK-ONLY EXTERNAL RESOURCES</p>
          <h2 id="learn-shelf-heading">Curated Learn Shelf ({filteredShelf.length})</h2>
          <p className="sp-muted" style={{ margin: "4px 0 0" }}>
            Sprout links to these creators without copying or scraping their work.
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
