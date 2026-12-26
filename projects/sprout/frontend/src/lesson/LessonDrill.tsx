import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { Textarea } from "@ui-sdk/react/textarea";
import { Check, Mic, Volume2 } from "lucide-react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem } from "../api";
import { readStored, writeStored } from "../courseProgress";
import type { CatalogDrill } from "../roadmapModel";
import type { ShellProps } from "../shell";
import { syllablesOf } from "../words/syllables";
import { heardSyllables, loadDrill, sayRequest, type Drill, type DrillLine } from "./drill";
import { useDrillAudio } from "./useDrillAudio";
import "./drill.css";

type Results = Record<string, boolean>;

interface LessonDrillProps {
  lessonId: string;
  drill: CatalogDrill;
  library: FridgeLibraryItem | null;
  userId: string | null;
  onShadow: ShellProps["onShadow"];
  onFinished: () => void;
}

interface LinesProps {
  lane: LaneType;
  lines: DrillLine[];
  results: Results;
  onResult: (id: string, passed: boolean) => void;
  audio: ReturnType<typeof useDrillAudio>;
  onSay: (line: DrillLine, onPass: () => void) => (() => void) | null;
}

const SLOW = 0.7;
const langOf = (lane: LaneType) => (lane === "cantonese" ? "zh-HK" : "zh-TW");

function Written({ lane, line, heard }: { lane: LaneType; line: DrillLine; heard?: boolean[] }) {
  const syllables = syllablesOf(lane, line.text, line.reading);
  if (!syllables) {
    return (
      <div className="ld-plain" lang={langOf(lane)}>
        <p>{line.text}</p>
        <p>{line.reading}</p>
      </div>
    );
  }
  return (
    <ol className="ld-written" lang={langOf(lane)} aria-label={line.text}>
      {syllables.map((syllable, index) => (
        <li key={index} data-missed={heard ? !heard[index] : undefined}>
          <span className="ld-reading">{syllable.reading}</span>
          <span className="ld-char">{syllable.char}</span>
          {heard && !heard[index] && <span className="ld-hidden">missed</span>}
        </li>
      ))}
    </ol>
  );
}

function Listening({ lane, lines, results, onResult, onRestart, audio, onSay }: LinesProps & { onRestart: (ids: string[]) => void }) {
  const [at, setAt] = useState(() => lines.findIndex((line) => !(line.id in results)));
  const [answer, setAnswer] = useState("");
  const [heard, setHeard] = useState<boolean[] | null>(null);
  const next = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const line = lines[at];
  const following = lines.slice(at + 1).find((entry) => !(entry.id in results));

  useEffect(() => {
    if (line?.audio) void audio.load(line.audio.path).catch(() => undefined);
    if (following?.audio) void audio.load(following.audio.path).catch(() => undefined);
  }, [line, following, audio.load]);

  useEffect(() => {
    if (heard) next.current?.focus();
  }, [heard]);

  if (!line?.audio) {
    const missed = lines.filter((entry) => !results[entry.id]);
    const restart = (again: DrillLine[]) => {
      onRestart(again.map((entry) => entry.id));
      setAt(lines.indexOf(again[0]));
    };
    return (
      <div className="ld-end">
        <h3>{missed.length === 0 ? "You caught every sentence" : `You caught ${lines.length - missed.length} of ${lines.length}`}</h3>
        <div className="ld-actions">
          {missed.length > 0 && missed.length < lines.length && (
            <Button className="sp-btn--primary" onClick={() => restart(missed)}>
              Try the {missed.length} you missed
            </Button>
          )}
          <Button onClick={() => restart(lines)}>Start again</Button>
        </div>
      </div>
    );
  }

  const path = line.audio.path;
  const check = (given: string) => {
    const result = heardSyllables(line, given);
    setHeard(result);
    onResult(line.id, result.length > 0 && result.every(Boolean));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (answer.trim()) check(answer);
    else input.current?.focus();
  };
  const move = () => {
    setHeard(null);
    setAnswer("");
    setAt(following ? lines.indexOf(following) : -1);
    if (following?.audio) void audio.play(following.audio.path);
    else audio.stop();
  };
  const caught = heard?.filter(Boolean).length ?? 0;
  const say = onSay(line, () => undefined);

  return (
    <div className="ld-listen">
      <p className="ld-count">
        Sentence {at + 1} of {lines.length}
      </p>
      <div className="ld-actions">
        <Button className="ld-play" data-on={audio.playing === path} onClick={() => void audio.play(path)}>
          <Volume2 size={24} aria-hidden="true" />
          Play
        </Button>
        <Button onClick={() => void audio.play(path, SLOW)}>Slower</Button>
      </div>
      {heard ? (
        <>
          <p className="ld-verdict" role="status">
            {caught === heard.length
              ? "You caught all of it"
              : answer.trim()
                ? `You caught ${caught} of ${heard.length}`
                : "Here it is. Play it again and follow along"}
          </p>
          <Written lane={lane} line={line} heard={answer.trim() ? heard : undefined} />
          <p className="ld-english">{line.english}</p>
          {answer.trim() && caught < heard.length && <p className="ld-given">You typed: {answer}</p>}
          <div className="ld-actions">
            <Button ref={next} className="sp-btn--primary" onClick={move}>
              {following ? "Next sentence" : "Finish"}
            </Button>
            {say && (
              <Button onClick={say}>
                <Mic size={18} aria-hidden="true" />
                Say it
              </Button>
            )}
          </div>
        </>
      ) : (
        <form className="ld-form" onSubmit={submit}>
          <Input
            ref={input}
            className="ld-input"
            aria-label="What you hear"
            placeholder={lane === "cantonese" ? "Type the Jyutping or characters" : "Type the Pinyin or characters"}
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            value={answer}
            onValueChange={setAnswer}
          />
          <div className="ld-actions">
            <Button type="submit" className="sp-btn--primary">Check</Button>
            <Button
              className="sp-btn--ghost"
              onClick={() => {
                setAnswer("");
                check("");
              }}
            >
              Show me
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function Saying({ lane, lines, results, onResult, audio, onSay }: LinesProps) {
  return (
    <ol className="ld-lines">
      {lines.map((line) => {
        const say = onSay(line, () => onResult(line.id, true));
        const path = line.audio?.path;
        return (
          <li key={line.id} data-done={results[line.id] ?? false}>
            <Written lane={lane} line={line} />
            <p className="ld-english">
              {line.english}
              {results[line.id] && (
                <span className="ld-said">
                  <Check size={16} aria-hidden="true" />
                  Said
                </span>
              )}
            </p>
            <div className="ld-actions">
              {path && (
                <Button data-on={audio.playing === path} aria-label={`Play: ${line.english}`} onClick={() => void audio.play(path)}>
                  <Volume2 size={18} aria-hidden="true" />
                  Play
                </Button>
              )}
              {say && (
                <Button className="sp-btn--primary" aria-label={`Say: ${line.english}`} onClick={say}>
                  <Mic size={18} aria-hidden="true" />
                  Say it
                </Button>
              )}
              {line.audio && !line.audio.coach && <span className="ld-made">Computer voice</span>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Writing({ lessonId, prompt, userId }: { lessonId: string; prompt: string; userId: string | null }) {
  const [draft, setDraft] = useState(() => {
    const saved = readStored(userId, `draft:${lessonId}`);
    return typeof saved === "string" ? saved : "";
  });
  return (
    <div className="ld-listen">
      <p className="ld-prompt">{prompt}</p>
      <Textarea
        className="ld-input"
        aria-label="Your sentences"
        placeholder="Write your sentences here"
        rows={7}
        value={draft}
        onValueChange={(value) => {
          setDraft(value);
          writeStored(userId, `draft:${lessonId}`, value);
        }}
      />
      <p className="ld-count">Saved on this device</p>
    </div>
  );
}

const headings: Record<CatalogDrill["kind"], string> = {
  listen: "Listen and type",
  say: "Listen and say",
  write: "Write your own",
};

function Practice({ lessonId, drill, library, userId, onShadow, onFinished }: LessonDrillProps & { library: FridgeLibraryItem }) {
  const audio = useDrillAudio(library.library_id);
  const [ready, setReady] = useState<Drill | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [results, setResults] = useState<Results>(() => {
    const saved = readStored(userId, `drill:${lessonId}`);
    if (!saved || typeof saved !== "object") return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
  });

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    loadDrill(library.library_id, drill.fridgePath, controller.signal).then(setReady, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [library.library_id, drill.fridgePath, attempt]);

  if (failed) {
    return (
      <div className="cl-alert-box" role="alert">
        <p>This practice did not open. Your place is saved.</p>
        <Button onClick={() => setAttempt((count) => count + 1)}>Try again</Button>
      </div>
    );
  }
  if (!ready) return <p role="status">Opening the practice</p>;
  if (ready.kind === "write") return <Writing lessonId={lessonId} prompt={ready.prompt} userId={userId} />;

  const save = (next: Results) => {
    setResults(next);
    writeStored(userId, `drill:${lessonId}`, next);
  };
  const lines: LinesProps = {
    lane: ready.lane,
    lines: ready.lines,
    results,
    audio,
    onResult: (id, passed) => {
      const next = { ...results, [id]: passed };
      save(next);
      if (ready.lines.every((line) => line.id in next)) onFinished();
    },
    onSay: (line, onPass) => {
      const request = sayRequest(ready.lane, line, drill.fridgeLabel, onPass);
      return (
        request &&
        (() => {
          audio.stop();
          onShadow(request);
        })
      );
    },
  };
  return (
    <>
      {audio.problem && <p role="alert">{audio.problem}</p>}
      {ready.kind === "listen" ? (
        <Listening
          {...lines}
          onRestart={(ids) => save(Object.fromEntries(Object.entries(results).filter(([id]) => !ids.includes(id))))}
        />
      ) : (
        <Saying {...lines} />
      )}
    </>
  );
}

export function LessonDrill({ library, ...props }: LessonDrillProps) {
  return (
    <section className="ld sp-card" aria-labelledby="lesson-practice" data-testid="sprout-lesson-drill">
      <h2 id="lesson-practice">{headings[props.drill.kind]}</h2>
      {library ? (
        <Practice {...props} library={library} />
      ) : (
        <p>This practice is still being added. Check back in a little while.</p>
      )}
    </section>
  );
}
