import { useRef, type CSSProperties } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Ear, Mic, Play, RotateCcw, Square, Volume2, X } from "lucide-react";
import { Strictness } from "../../../src/contracts/speech.ts";
import { Avatar, companionOf } from "../Avatar";
import type { CritterMood } from "../critters/Critter";
import type { ShadowRequest, ShellProps } from "../shell";
import { Surface } from "../theme/Surface";
import type { SurfaceName } from "../tone/palette";
import { answerVisible, nextTimer, type LoopState, type Phase } from "./machine";
import "./speech.css";
import { SyllableRow } from "./SyllableRow";
import { ToneCoachCard } from "./ToneCoachCard";
import { useSpeechLoop } from "./useSpeechLoop";

export interface ShadowSheetProps extends Pick<ShellProps, "prefs" | "onPrefsChange" | "onOpenCourseLesson"> {
  request: ShadowRequest | null;
  surface: SurfaceName;
  onClose: () => void;
}

const MAX_SYLLABLES = 40;
const strictnessNames: Record<Strictness, string> = { gentle: "Gentle", normal: "Normal", strict: "Strict" };

function statusText(state: LoopState): string {
  const { phase, outcome, micBlocked } = state;
  switch (phase) {
    case "prime":
      if (micBlocked) return "Allow the microphone, then try again";
      return answerVisible(state) ? "Listen, then say it back" : "Tap the mic and say it";
    case "listen":
      return "Listen";
    case "arm":
      return "Get ready";
    case "speak":
      return "Speak now";
    case "checking":
      return "Checking";
    case "interrupted":
      return "The microphone stopped. Tap to continue";
    case "quiet":
      return "Listen and follow along";
    case "retry":
      if (!outcome) return "Didn’t catch that. Let’s try again";
      return outcome.result.accuracy === null ? "Hard to hear. Let’s try again" : "Almost. One more time";
    case "pass":
    case "done":
      if (outcome && outcome.result.amber + outcome.result.red > 0) return "Good. A few to polish";
      return outcome?.result.mode === "tune_only" ? "Your tune is right" : "Sounds right";
  }
}

function Waveform() {
  return (
    <span className="sh-wave" aria-hidden="true">
      {[0.45, 0.8, 1, 0.7, 0.4].map((share, bar) => <i key={bar} style={{ "--share": share } as CSSProperties} />)}
    </span>
  );
}

const moods: Partial<Record<Phase, CritterMood>> = { speak: "listen", checking: "check", pass: "cheer" };

function SpeechStage({ request, prefs, onPrefsChange, onOpenCourseLesson, onClose }: ShadowSheetProps & { request: ShadowRequest }) {
  const stage = useRef<HTMLDivElement>(null);
  const canSpeak = request.syllables.length > 0 && request.syllables.length <= MAX_SYLLABLES;
  const loop = useSpeechLoop(request, prefs, canSpeak, stage, onClose);
  const { state, online, sent } = loop;
  const { phase, outcome } = state;
  const visible = answerVisible(state);
  const shown = visible ? outcome : null;
  const finished = phase === "pass" || phase === "retry";
  const timer = finished ? nextTimer(state) : null;
  const tuneOnly = finished && outcome ? outcome.result.mode === "tune_only" : online === false;

  const onDevice = phase === "checking" || finished ? !sent : online === false;

  const playable = request.audio !== null || (request.deviceVoice ?? true);

  const main = !canSpeak || phase === "quiet"
    ? { label: playable ? "Play the line" : "No recording yet", icon: <Volume2 size={30} />, run: playable ? loop.playLine : null }
    : phase === "speak"
      ? { label: "Stop and check", icon: <Square size={26} fill="currentColor" />, run: loop.stopSpeaking }
      : phase === "retry"
        ? { label: "Try again", icon: <RotateCcw size={28} />, run: loop.again }
        : phase === "pass"
          ? { label: "Say it again", icon: <RotateCcw size={28} />, run: loop.again }
          : phase === "listen"
            ? { label: "Playing the line", icon: <Ear size={30} />, run: null }
            : { label: "Start speaking", icon: <Mic size={30} />, run: phase === "prime" || phase === "interrupted" ? loop.start : null };

  return (
    <div className="sh-stage" data-phase={phase} ref={stage}>
      <div className="sh-vignette" data-on={phase === "speak"} aria-hidden="true" />
      <div className="sf-sheet-head">
        <Avatar id={companionOf(prefs)} size={40} mood={moods[phase] ?? "idle"} />
        <DialogTitle>{!canSpeak ? "Listen to this line" : request.recall ? "Say it from memory" : "Say this line"}</DialogTitle>
        <DialogClose className="sf-icon-btn" aria-label="Close speaking practice">
          <X size={20} aria-hidden="true" />
        </DialogClose>
      </div>

      <div className="sh-words">
        <SyllableRow
          request={request}
          readingMode={prefs.reading_mode}
          opts={prefs.display_opts}
          hidden={!visible}
          sweepMs={phase === "listen" ? loop.nativeMs : null}
          verdicts={shown?.result.syllables ?? null}
        />
        <DialogDescription className="sh-english">{request.english}</DialogDescription>
        {!visible && <Button className="sh-link" onClick={loop.reveal}>Show the answer</Button>}
      </div>

      {canSpeak && tuneOnly && phase !== "quiet" && <p className="sh-banner">Checking tune only</p>}

      <div className="sh-control">
        <p className="sh-status" role="status">{canSpeak ? statusText(state) : "Listen and follow along"}</p>
        <div className="sh-control-row">
          <Waveform />
          <Button
            className="sh-main"
            aria-label={main.label}
            disabled={main.run === null || loop.opening}
            focusableWhenDisabled
            data-timed={timer !== null}
            style={{ "--timer": `${timer?.afterMs ?? 0}ms` } as CSSProperties}
            onClick={() => main.run?.()}
          >
            {main.icon}
          </Button>
          <Waveform />
        </div>
        {(phase === "pass" || phase === "quiet" || !canSpeak) && <Button className="sf-btn" onClick={onClose}>Done</Button>}
      </div>

      {finished && visible && loop.abReplay.hasTake && (
        <div className="sh-ab" data-ab-phase={loop.abReplay.phase} role="group" aria-label="Compare actor and your voice">
          {loop.hasActorAudio && (
            <Button
              className="sh-ab-btn sh-ab-primary"
              aria-pressed={loop.abReplay.mode === "ab" && loop.abReplay.phase !== "idle"}
              data-active={loop.abReplay.mode === "ab" && loop.abReplay.phase !== "idle"}
              onClick={loop.playActorThenMe}
            >
              {loop.abReplay.mode === "ab" && loop.abReplay.phase !== "idle"
                ? <Square size={15} fill="currentColor" aria-hidden="true" />
                : <Play size={15} fill="currentColor" aria-hidden="true" />}
              <span className="sh-ab-pair">
                <span className="sh-ab-who" data-speaking={loop.abReplay.phase === "actor"}>
                  {loop.abReplay.phase === "actor" ? "Actor…" : "Actor"}
                </span>
                <span className="sh-ab-arrow" aria-hidden="true">→</span>
                <span className="sh-ab-who" data-speaking={loop.abReplay.mode === "ab" && loop.abReplay.phase === "me"}>
                  {loop.abReplay.mode === "ab" && loop.abReplay.phase === "me" ? "You…" : "Me"}
                </span>
              </span>
            </Button>
          )}
          <Button
            className="sh-ab-btn"
            aria-label={loop.abReplay.mode === "me" && loop.abReplay.phase === "me" ? "Stop replaying your voice" : "Replay my voice"}
            aria-pressed={loop.abReplay.mode === "me" && loop.abReplay.phase === "me"}
            data-active={loop.abReplay.mode === "me" && loop.abReplay.phase === "me"}
            onClick={loop.playMe}
          >
            {loop.abReplay.mode === "me" && loop.abReplay.phase === "me"
              ? <Square size={14} fill="currentColor" aria-hidden="true" />
              : <Play size={14} fill="currentColor" aria-hidden="true" />}
            <span>{loop.abReplay.mode === "me" && loop.abReplay.phase === "me" ? "You…" : "Me"}</span>
          </Button>
          <span className="sh-hidden" aria-live="polite">
            {loop.abReplay.phase === "actor"
              ? "Playing actor"
              : loop.abReplay.phase === "me"
                ? "Playing your voice"
                : ""}
          </span>
        </div>
      )}

      {shown && <ToneCoachCard outcome={shown} onHold={loop.hold} />}

      {finished && visible && (request.courseRefs?.length ?? 0) > 0 && (
        <div className="sh-lessons">
          {request.courseRefs?.map((lesson) => (
            <Button key={`${lesson.libraryLabel}/${lesson.lessonId}`} className="sh-link" onClick={() => onOpenCourseLesson(lesson)}>
              Learn more: {lesson.title}
            </Button>
          ))}
        </div>
      )}

      {canSpeak && (
        <footer className="sh-foot">
          {!finished && phase !== "quiet" && (
            <SegmentedControl
              className="sf-seg"
              aria-label="How strict to be"
              value={prefs.strictness}
              onValueChange={(value) => {
                const next = Strictness.safeParse(value);
                if (next.success) void onPrefsChange({ strictness: next.data });
              }}
            >
              {Strictness.options.map((option) => (
                <SegmentedControlItem key={option} value={option}>{strictnessNames[option]}</SegmentedControlItem>
              ))}
            </SegmentedControl>
          )}
          <Button className="sh-link" disabled={loop.opening} onClick={phase === "quiet" ? loop.start : loop.cannotSpeak}>
            {phase === "quiet" ? "I can speak now" : "I can't speak right now"}
          </Button>
          <p>
            {onDevice
              ? "Your recording stays on this device."
              : "Your recording is checked, then deleted. It is never saved."}
          </p>
        </footer>
      )}
    </div>
  );
}

export function ShadowSheet(props: ShadowSheetProps) {
  const { request, surface, onClose } = props;
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent className="sf-sheet">
        <Surface name={surface} className="sf-sheet-body">
          {request && <SpeechStage key={`${request.lane}:${request.text}`} {...props} request={request} />}
        </Surface>
      </DialogContent>
    </Dialog>
  );
}
