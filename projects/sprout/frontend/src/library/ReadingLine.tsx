import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import type { Glossary, TranscriptCue } from "./transcript";
import { LineCopy } from "./TranscriptPanel";

interface Segment {
  text: string;
  reading: string;
  meaning?: string;
}

// Prefer the longest word. Use the line's own pronunciations so context-sensitive readings survive.
function segment(line: TranscriptCue, glossary: Glossary): Segment[] {
  const characters = Array.from(line.text);
  const sounds = line.reading?.trim().split(/\s+/);
  const parts: Segment[] = [];
  let syllable = 0;
  for (let i = 0; i < characters.length;) {
    if (!/\p{Script=Han}/u.test(characters[i])) { i++; continue; }
    let word = characters[i];
    for (let n = Math.min(7, characters.length - i); n > 1; n--) {
      const candidate = characters.slice(i, i + n).join("");
      if (glossary[candidate]) { word = candidate; break; }
    }
    const size = Array.from(word).length;
    const entry = glossary[word];
    const reading = sounds?.slice(syllable, syllable + size).join(" ") || entry?.[0] || word;
    parts.push({ text: word, reading, meaning: entry?.[1] });
    i += size;
    syllable += size;
  }
  // Never attach a definition to the wrong syllable on a mixed-language or unaligned line.
  if (sounds && sounds.length !== syllable) return [];
  return parts.some((part) => part.meaning) ? parts : [];
}

export function ReadingLine({ line, glossary, onPause }: {
  line: TranscriptCue;
  glossary: Glossary;
  onPause: () => void;
}) {
  const [selected, select] = useState<number>();
  const parts = useMemo(() => segment(line, glossary), [line, glossary]);
  const choice = selected === undefined ? undefined : parts[selected];
  useEffect(() => {
    if (!choice) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); select(undefined); }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [choice]);
  if (!parts.length) return <LineCopy cue={line} />;
  return <div className="tr-copy tr-speaking">
    <span className="tr-words">
      {parts.map((part, i) => part.meaning ? (
        <button key={i} type="button" title={part.text} aria-pressed={selected === i}
          onClick={() => { onPause(); select(selected === i ? undefined : i); }}>{part.reading}</button>
      ) : <span key={i}>{part.reading}</span>)}
    </span>
    <span>{line.text}</span>
    {line.english && line.english !== line.text && <small>{line.english}</small>}
    {choice && <span className="tr-definition" role="status">
      <b>{choice.text} · {choice.reading}</b>
      <span>{choice.meaning}</span>
      <button type="button" aria-label="Close definition" onClick={() => select(undefined)}><X size={17} /></button>
    </span>}
  </div>;
}
