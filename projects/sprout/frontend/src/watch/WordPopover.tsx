import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Textarea } from "@ui-sdk/react/textarea";
import { Toggle } from "@ui-sdk/react/toggle";
import { BookOpen, Bookmark, Check, Mic, Pencil, Play, Volume2, X } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import { BridgeCard } from "../bridge/BridgeCard";
import { lookupBridgeByWord } from "../bridge/entries";
import { CharacterBreakdown } from "../characters/CharacterBreakdown";
import type { Graph } from "../graph/model";
import { RubyText, RubyWord } from "../tone/RubyText";
import { hasCharacters } from "./cues";
import type { ClipExamples, ExampleRef } from "./feed";
import type { Vocabulary, WordTarget } from "./useVocabulary";

interface WordPopoverProps {
  target: WordTarget;
  opts: DisplayOpts;
  readingMode?: ReadingMode;
  graph?: Graph;
  examples: ClipExamples | null;
  course: CourseRef | undefined;
  vocabulary: Vocabulary;
  onReplay: () => void;
  onPlayExample: (ref: ExampleRef) => void;
  onOpenExample: (ref: ExampleRef) => void;
  onShadow: (() => void) | null;
  onOpenCourse: (ref: CourseRef) => void;
  onClose: () => void;
}

type PanelKey = "meaning" | "characters" | "examples";

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function Meaning({
  target,
  opts,
  course,
  vocabulary,
  onOpenCourse,
}: Pick<WordPopoverProps, "target" | "opts" | "course" | "vocabulary" | "onOpenCourse">) {
  const { clip, word, entry } = target;
  const trick = vocabulary.savedCard(word)?.memory_trick ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const meaning = word.gloss || entry.senses[0];
  const others = entry.senses.filter((sense) => sense !== meaning);
  const tags = [entry.pos, entry.register === "neutral" ? null : entry.register].filter((tag) => tag !== null);
  const bridge = lookupBridgeByWord({ lane: clip.lane, word: word.text, reading: entry.reading, lexKey: word.lexKey });
  return (
    <>
      <p className="wt-meaning">{meaning}</p>
      {others.length > 0 && <p className="wt-senses">{others.join("; ")}</p>}
      {tags.length > 0 && (
        <ul className="wt-tags" aria-label="Word type">
          {tags.map((tag) => <li key={tag}>{capital(tag)}</li>)}
        </ul>
      )}
      {bridge && <BridgeCard entry={bridge} currentLane={clip.lane} opts={opts} variant="popover" />}
      <div className="wt-links">
        {draft === null ? (
          <Button className="wt-trick" onClick={() => setDraft(trick)}>
            <Pencil size={16} aria-hidden="true" />
            {trick || "Add a memory trick"}
          </Button>
        ) : (
          <form
            className="wt-trick-form"
            onSubmit={(event) => {
              event.preventDefault();
              void vocabulary.saveTrick(target, draft.trim()).then((ok) => { if (ok) setDraft(null); });
            }}
          >
            <Textarea
              aria-label="Memory trick"
              autoFocus
              maxLength={500}
              rows={2}
              value={draft}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <Button type="submit" className="wt-action">Save trick</Button>
          </form>
        )}
        {course && (
          <Button className="wt-trick" title={course.title} onClick={() => onOpenCourse(course)}>
            <BookOpen size={16} aria-hidden="true" />
            Learn from course
          </Button>
        )}
      </div>
    </>
  );
}

export function WordPopover({
  target,
  opts,
  readingMode = "both",
  graph,
  examples,
  course,
  vocabulary,
  onReplay,
  onPlayExample,
  onOpenExample,
  onShadow,
  onOpenCourse,
  onClose,
}: WordPopoverProps) {
  const [chosen, setChosen] = useState<PanelKey>("meaning");
  const { clip, line, word, entry } = target;
  const panels: [PanelKey, string][] = [["meaning", "Meaning"]];
  if (hasCharacters(word, entry)) panels.push(["characters", "Characters"]);
  if (examples) panels.push(["examples", "Examples"]);
  const panel = panels.some(([key]) => key === chosen) ? chosen : "meaning";

  return (
    <section className="wt-pop" role="dialog" aria-label={`Look up ${word.text}`} data-testid="word-popover">
      <header className="wt-pop-head">
        <RubyText opts={{ ...opts, textStep: 1, wordUnderlines: false }} readingMode="both">
          <RubyWord lane={clip.lane} word={word} />
        </RubyText>
        <Button className="sf-icon-btn" aria-label={`Play ${word.text}`} onClick={onReplay}>
          <Volume2 size={20} aria-hidden="true" />
        </Button>
        {onShadow && (
          <Button className="sf-icon-btn" aria-label="Shadow this line" onClick={onShadow}>
            <Mic size={20} aria-hidden="true" />
          </Button>
        )}
        <Button className="sf-icon-btn wt-pop-close" aria-label="Close word lookup" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </Button>
      </header>

      <Tabs
        className="wt-pop-tabs"
        value={panel}
        onValueChange={(value) => {
          const next = panels.find(([key]) => key === value);
          if (next) setChosen(next[0]);
        }}
      >
        <TabsList className="wt-pop-list" aria-label="Word details">
          {panels.map(([key, name]) => <TabsTab key={key} value={key}>{name}</TabsTab>)}
        </TabsList>
        <TabsPanel value="meaning" className="wt-pop-panel">
          <Meaning key={word.id} target={target} opts={opts} course={course} vocabulary={vocabulary} onOpenCourse={onOpenCourse} />
        </TabsPanel>
        <TabsPanel value="characters" className="wt-pop-panel">
          <CharacterBreakdown
            text={word.text}
            lane={clip.lane}
            opts={opts}
            readingMode={readingMode}
            syllables={word.syllables}
            lexChars={entry.chars}
            graph={graph}
            variant="popover"
          />
        </TabsPanel>
        <TabsPanel value="examples" className="wt-pop-panel">
          {examples && (
            <>
              <p className="wt-senses">Also in {examples.otherClips} {examples.otherClips === 1 ? "clip" : "clips"}</p>
              <ul className="wt-examples">
                {examples.refs.map((ref) => (
                  <li key={`${ref.clipId}/${ref.wordId}`}>
                    <Button className="sf-icon-btn" aria-label={`Play ${ref.text}`} onClick={() => onPlayExample(ref)}>
                      <Play size={18} aria-hidden="true" />
                    </Button>
                    <Button className="wt-example" onClick={() => onOpenExample(ref)}>
                      <span>{ref.text}</span>
                      <span className="wt-senses">{ref.english}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </TabsPanel>
      </Tabs>

      <footer className="wt-pop-foot">
        <Toggle
          className="wt-action"
          pressed={vocabulary.isKnown(word)}
          onPressedChange={() => void vocabulary.toggleKnown(target)}
        >
          <Check size={16} aria-hidden="true" />
          I know this
        </Toggle>
        <Toggle
          className="wt-action"
          data-primary="true"
          pressed={vocabulary.savedCard(word) !== undefined}
          onPressedChange={() => void vocabulary.toggleWord(target)}
        >
          <Bookmark size={16} aria-hidden="true" />
          Save word
        </Toggle>
        <Toggle
          className="wt-action"
          pressed={vocabulary.isLineSaved(clip, line)}
          onPressedChange={() => void vocabulary.toggleLine(clip, line)}
        >
          Save sentence
        </Toggle>
      </footer>
    </section>
  );
}
