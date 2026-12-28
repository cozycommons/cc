import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { useEffect, useRef, useState } from "react";
import { decodePhotoCode, suggestPhotoCodes } from "../../../../packages/cozy-perf/src/photoCode.mjs";
import { useDetail } from "./api";
import { ago, plain, subject } from "./format";
import { Command, Launches } from "./parts";
import type { Go } from "./route";
import type { CodeAnswer, Snapshot } from "./types";
import { launchesOf, meaning } from "./waterfall";

const REASON: Record<string, string> = { length: "A code has 8 characters after CZ.", symbol: "It has a character that no code uses.", checksum: "One character is wrong." };

export function Codes({ snapshot, id, go }: { snapshot: Snapshot; id: string | null; go: Go }) {
  const [text, setText] = useState(id ?? "");
  const [from, setFrom] = useState(id);
  const input = useRef<HTMLInputElement>(null);
  if (from !== id) {
    setFrom(id);
    if (id) setText(id);
  }
  useEffect(() => { if (!id && matchMedia("(pointer: fine)").matches) input.current?.focus(); }, []);

  const found = decodePhotoCode(text);
  const code = found.ok ? found.normalized ?? null : null;
  const suggestions = found.ok ? [] : suggestPhotoCodes(text, 6);
  const answer = useDetail<CodeAnswer>(code && `code/${code}`);
  const recent = [...new Map(snapshot.incidents.flatMap((event) => (event.photo_code ? [[event.photo_code, event]] : []))).entries()];

  const type = (value: string) => {
    setText(value);
    const next = decodePhotoCode(value);
    go({ view: "codes", id: next.ok ? next.normalized ?? null : null }, true);
  };

  return (
    <div className="page codes">
      <header className="pane-head"><h1>Codes</h1></header>
      <label className="code-field"><span>Photo code</span>
        <Input ref={input} value={text} onValueChange={type} placeholder="CZ-XXXX-XXXX" spellCheck={false} autoComplete="off" autoCapitalize="characters" aria-describedby="code-says" />
      </label>
      <div id="code-says" className="code-says" aria-live="polite">
        {code && found.ok && <p><strong>{meaning(found.stage ?? "", found.errorClass ?? "")}</strong> <span className="muted">Trace starts with <span className="mono">{found.tracePrefix}</span></span></p>}
        {!code && !text.trim() && <p className="muted">Type the code from the player's screen or photo. The first answer comes from the code itself and needs no network.</p>}
        {!code && text.trim() && <p>{REASON[found.reason ?? ""] ?? "This is not a code."}{suggestions.length > 0 && " Did they mean:"}</p>}
        {suggestions.length > 0 && <p className="tags">{suggestions.map((each) => <Button key={each} className="tag" onClick={() => type(each)}>{each}</Button>)}</p>}
      </div>
      {code && (
        <>
          <Command text={`cozy perf repro ${code}`} />
          {answer.loading && <p className="muted" role="status">Looking for the load…</p>}
          {answer.error && <p role="alert">{answer.error} What the code says is still right.</p>}
          {answer.data && answer.data.events.length === 0 && <p className="empty">No report of this load came in. The player may have been offline, or it was more than 90 days ago.</p>}
          {answer.data && launchesOf(answer.data.events).length > 1 && <p className="muted">More than one load fits this code. The newest is first.</p>}
          {answer.data && <Launches events={answer.data.events} />}
        </>
      )}
      {!code && recent.length > 0 && (
        <section className="recent"><h2>Recent codes</h2>
          <ul>{recent.map(([each, event]) => (
            <li key={each}><button type="button" onClick={() => type(each)}><b className="mono">{each}</b><span>{subject(event)}, {plain(event.outcome ?? String(event.status))} in {plain(event.stage)}</span><span className="muted">{ago(event.at)}</span></button></li>
          ))}</ul>
        </section>
      )}
    </div>
  );
}
