import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Trash2, Volume2 } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { KnownWord, ReadingMode, SavedLine } from "../../../src/contracts/words.ts";
import type { ShellProps } from "../shell";
import { isKnown, type StudyItem } from "./session";

type ListName = "studying" | "known" | "sentences";

interface WordListsProps extends Pick<ShellProps, "onOpenClip" | "onOpenCourseLesson"> {
  items: readonly StudyItem[];
  known: readonly KnownWord[];
  lines: readonly SavedLine[];
  readingMode: ReadingMode;
  courseRefs: ReadonlyMap<string, CourseRef[]>;
  onPlayItem: (item: StudyItem) => void;
  onPlayLine: (line: SavedLine) => void;
  onKnow: (word: Pick<KnownWord, "lane" | "word" | "reading">, known: boolean) => void;
  onDeleteCard: (cardId: string) => void;
  onDeleteLine: (line: SavedLine) => void;
}

export function WordLists({
  items,
  known,
  lines,
  readingMode,
  courseRefs,
  onPlayItem,
  onPlayLine,
  onKnow,
  onDeleteCard,
  onDeleteLine,
  onOpenClip,
  onOpenCourseLesson,
}: WordListsProps) {
  const [list, setList] = useState<ListName>("studying");
  const [confirm, setConfirm] = useState<string | null>(null);

  const studying = items.filter((item) => !isKnown(item, known));
  const passed = items.filter((item) => !item.saved && isKnown(item, known));
  const script = (text: string, reading: string) =>
    readingMode === "reading" && reading ? reading : readingMode === "hanzi" || !reading ? text : `${text} · ${reading}`;

  const links = (clipId: string, lineId: string) =>
    clipId && (
      <>
        <Button className="wd-link" onClick={() => onOpenClip({ clipId, lineId: lineId || undefined })}>
          Watch clip
        </Button>
        {(courseRefs.get(clipId) ?? []).slice(0, 1).map((ref) => (
          <Button key={ref.lessonId} className="wd-link" onClick={() => onOpenCourseLesson(ref)}>
            Original course
          </Button>
        ))}
      </>
    );

  const itemRow = (item: StudyItem) => (
    <li key={item.card.id}>
      <div className="wd-item">
        <strong>{script(item.text, item.reading)}</strong>
        <span className="wd-dim">{item.card.english}</span>
        <div className="wd-row wd-row--start">
          {item.saved && links(item.saved.clip_id, item.saved.line_id)}
          {item.saved && !isKnown(item, known) && (
            <Button className="wd-link" onClick={() => onKnow(item.saved!, true)}>
              I know this
            </Button>
          )}
        </div>
      </div>
      <Button className="sf-icon-btn" aria-label={`Play ${item.text}`} onClick={() => onPlayItem(item)}>
        <Volume2 size={18} aria-hidden="true" />
      </Button>
      <Button
        className="sf-icon-btn"
        aria-label={confirm === item.card.id ? `Tap again to remove ${item.text}` : `Remove ${item.text}`}
        data-confirm={confirm === item.card.id}
        data-agent-confirm={confirm === item.card.id ? `Remove "${item.card.english}" from your words?` : undefined}
        onClick={() => {
          if (confirm !== item.card.id) setConfirm(item.card.id);
          else onDeleteCard(item.card.id);
        }}
      >
        <Trash2 size={18} aria-hidden="true" />
      </Button>
    </li>
  );

  return (
    <section className="wd-lists" aria-label="Your words">
      <SegmentedControl
        className="sf-seg"
        aria-label="Show"
        value={list}
        onValueChange={(value) => {
          if (value === "studying" || value === "known" || value === "sentences") setList(value);
        }}
      >
        <SegmentedControlItem value="studying">Studying</SegmentedControlItem>
        <SegmentedControlItem value="known">Known</SegmentedControlItem>
        <SegmentedControlItem value="sentences">Saved sentences</SegmentedControlItem>
      </SegmentedControl>

      {list === "studying" && (
        <>
          {studying.length === 0 && <p className="wd-dim">Nothing here yet. Words you save from Watch land here.</p>}
          <ul className="wd-list">{studying.map(itemRow)}</ul>
        </>
      )}

      {list === "known" && (
        <>
          {known.length + passed.length === 0 && (
            <p className="wd-dim">Three good reviews in a row moves a word here.</p>
          )}
          <ul className="wd-list">
            {known.map((word) => (
              <li key={`${word.lane} ${word.word} ${word.reading}`}>
                <div className="wd-item">
                  <strong>{script(word.word, word.reading)}</strong>
                </div>
                <Button className="wd-link" onClick={() => onKnow(word, false)}>
                  Study again
                </Button>
              </li>
            ))}
            {passed.map(itemRow)}
          </ul>
        </>
      )}

      {list === "sentences" && (
        <>
          {lines.length === 0 && <p className="wd-dim">Save a sentence while you watch to hear it again here.</p>}
          <ul className="wd-list">
            {lines.map((line) => (
              <li key={`${line.clip_id}/${line.line_id}`}>
                <div className="wd-item">
                  <strong lang="zh-Hant">{line.text}</strong>
                  <span className="wd-dim">{line.english}</span>
                  <div className="wd-row wd-row--start">{links(line.clip_id, line.line_id)}</div>
                </div>
                {line.clip_audio_ref && (
                  <Button className="sf-icon-btn" aria-label={`Play ${line.text}`} onClick={() => onPlayLine(line)}>
                    <Volume2 size={18} aria-hidden="true" />
                  </Button>
                )}
                <Button className="sf-icon-btn" aria-label={`Remove ${line.text}`} onClick={() => onDeleteLine(line)}>
                  <Trash2 size={18} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
