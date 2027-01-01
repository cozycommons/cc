import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Bookmark, Captions, FileVideo, Monitor, Play, Repeat1, RotateCcw } from "lucide-react";
import { savedTimes, saveTimes } from "../library/savedLines";
import { formatTimeClock, friendlyMediaError } from "../library/displayText";
import { loadPlaybackRate, PLAYBACK_RATES, savePlaybackRate, showMediaKey, type PlaybackRate } from "../library/playbackStore";
import { ReadingLine } from "../library/ReadingLine";
import { LineCopy, TranscriptPanel } from "../library/TranscriptPanel";
import { cueAt, lastSpokenLine, MAX_SUBTITLE_BYTES, parseSubtitles, type Glossary, type Transcript } from "../library/transcript";
import { FridgeVideo, type NextUpAction } from "./FridgeVideo";
import "./screeningPlayer.css";

interface Props {
  id: string;
  title: string;
  userId: string | null;
  src?: string;
  poster?: string;
  autoPlay?: boolean;
  driveId?: string;
  nextUp?: NextUpAction | null;
  initialTime?: number;
  initialTrack?: Transcript;
  trackStatus?: string;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  onImport?: (track: Transcript | undefined) => void;
  imported?: Transcript;
  localVideoAction?: ReactNode;
  createTranscript?: ReactNode;
  retryTranscript?: () => void;
  extraOptions?: ReactNode;
  sourceError?: string;
  externalDrive?: boolean;
  localStart?: ReactNode;
  glossary?: Glossary;
}

/** The parent keys this player by title. Only direct video sources have a clock we control. */
export function ScreeningPlayer({
  id, title, userId, src, driveId, poster, autoPlay = true, nextUp, initialTime, initialTrack,
  trackStatus, loading, error, onRetry, imported, onImport, glossary, localVideoAction, createTranscript, retryTranscript, extraOptions, sourceError, externalDrive, localStart,
}: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const chooseSubtitles = useRef<HTMLInputElement>(null);
  const chooseVideo = useRef<HTMLInputElement>(null);
  const importId = useRef(0);
  const [local, setLocal] = useState<string>();
  const [embed, setEmbed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [warning, setWarning] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [rate, setRate] = useState(() => loadPlaybackRate(userId));
  const [offset, setOffset] = useState(0);
  const [loop, setLoop] = useState<number>();
  const [seconds, setSeconds] = useState(initialTime ?? 0);
  const [selection, setSelection] = useState<number>();
  const [resume, setResume] = useState(initialTime);
  const [showCaption, setShowCaption] = useState(true);
  const track = imported ?? initialTrack;
  const lines = track?.cues;
  const source = local ?? src;
  const failure = loadError || (!local && error);
  const synced = Boolean(source && !failure);
  const spoken = lines ? cueAt(lines, seconds - offset) : -1;
  const current = spoken >= 0 || !lines ? spoken : lastSpokenLine(lines, seconds - offset);
  const active = !synced && selection !== undefined ? selection : current;
  const cue = lines?.[active];
  const [saved, setSaved] = useState(() => savedTimes(id, userId));
  const drive = driveId && /^[\w-]{10,150}$/.test(driveId) ? "https://drive.google.com/file/d/" + driveId : "";
  useEffect(() => () => { if (local) URL.revokeObjectURL(local); }, [local]);
  useEffect(() => () => { importId.current++; }, []);

  function seek(time: number) {
    const at = Math.max(0, time);
    setSeconds(at);
    setResume(at);
    const player = video.current;
    if (!player) return;
    player.currentTime = Math.min(at, player.duration || Infinity);
    void player.play().then(() => setWarning(""), (err) => {
      if (err?.name !== "AbortError" && player === video.current) setWarning("Press play to hear this line.");
    });
  }

  function choose(index: number) {
    const selected = lines?.[index];
    if (!selected) return;
    setLoop(undefined);
    setSelection(index);
    seek(selected.start + offset);
  }

  function updateTime(time: number) {
    if (!Number.isFinite(time)) return;
    const target = loop === undefined ? undefined : lines?.[loop];
    if (target && time >= target.end + offset && !video.current?.seeking) {
      seek(target.start + offset);
      return;
    }
    setSeconds(time);
  }

  function handleSeeking(time: number) {
    const target = loop === undefined ? undefined : lines?.[loop];
    if (target && (time < target.start + offset - 0.05 || time >= target.end + offset)) setLoop(undefined);
  }

  function replaceTrack(next: Transcript | undefined) {
    importId.current++;
    setLoop(undefined);
    setOffset(0);
    setSelection(undefined);
    setWarning("");
    onImport?.(next);
  }

  async function addFiles(files: File[]) {
    if (!files.length) return;
    const media = files.find((file) => /\.(mp4|m4v|mov|webm)$/i.test(file.name));
    const subs = files.find((file) => /\.(srt|vtt|json)$/i.test(file.name));
    setWarning("");
    if (!subs && !media) setWarning("Choose a video or an SRT, VTT or Sprout JSON transcript.");
    if (media) {
      setLocal(URL.createObjectURL(media));
      setEmbed(false);
      setLoadError(false);
      setResume(seconds);
      setLoop(undefined);
    }
    if (!subs) return;
    const job = ++importId.current;
    if (subs.size > MAX_SUBTITLE_BYTES) {
      setWarning("Choose a subtitle file up to 4 MB.");
      return;
    }
    try {
      const next = parseSubtitles(await subs.text());
      if (job === importId.current) replaceTrack(next);
    } catch {
      if (job === importId.current) setWarning("No readable lines. Choose a timed SRT, WebVTT or Sprout JSON file.");
    }
  }

  function retry(at: number) {
    // Failure before the first time update must not override a saved position with zero.
    setResume(at > 0 ? at : resume);
    setLoadError(false);
    setAttempt((x) => x + 1);
    if (!local) onRetry?.();
  }

  const localButton = <button type="button" className="tr-action" onClick={() => chooseVideo.current?.click()}>
    <FileVideo size={16} /> {local ? "Choose another video" : "Use local video"}
  </button>;
  const next = lines && !cue ? lines.findIndex((item) => item.start + offset > seconds) : -1;

  return <section className="tr-studio" data-expanded={expanded} aria-label="Watch with transcript"
    onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={(event) => {
      event.preventDefault();
      void addFiles(Array.from(event.dataTransfer.files));
    }}>
    <input hidden type="file" ref={chooseSubtitles} accept=".srt,.vtt,.json" aria-label="Add subtitle file"
      onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
    <input hidden type="file" ref={chooseVideo} accept=".mp4,.m4v,.mov,.webm" aria-label="Choose local video"
      onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
    <div className="tr-main">
      {failure ? (
        <div className="tr-placeholder" role="alert">
          <strong>{local ? "This video didn’t play. Try an MP4 with H.264 video and AAC audio." : error || sourceError || friendlyMediaError(null, "video")}</strong>
          <button type="button" className="tr-action" onClick={() => retry(seconds)}>Try again</button>
          {local && src && <button type="button" className="tr-action" onClick={() => { setLocal(undefined); retry(seconds); }}>Use library video</button>}
        </div>
      ) : source ? (
        <FridgeVideo key={source + "#" + attempt} src={source} userId={userId} mediaKey={showMediaKey(id)}
          title={title} testId="screening-player" mediaRef={video} autoPlay={autoPlay} nativeControlsOnly poster={poster}
          initialTimeSec={resume} onTimeChange={updateTime} onReady={() => setWarning("")}
          onRetry={retry} onError={() => setLoadError(true)} onSeeking={handleSeeking}
          onEnded={() => {
            const target = loop === undefined ? undefined : lines?.[loop];
            if (target) seek(target.start + offset);
          }}
          nextUp={loop === undefined ? nextUp : null} />
      ) : loading ? <div className="tr-placeholder" role="status">Opening the video…</div>
        : embed && drive ? (
          <iframe title={title + " in Google Drive"} src={drive + "/preview"} className="tr-embed" allow="autoplay; fullscreen"
            referrerPolicy="no-referrer" allowFullScreen />
        ) : (
          <div className="tr-placeholder">
            {localStart || <>
            <strong>Watch with Google Drive</strong>
            <p>{cue ? "Go to " + formatTimeClock(cue.start + offset) + " in Drive to hear this line."
              : track ? "Read along here. Use a local copy for synced playback." : "Playback uses your Google account."}</p>
            {drive && (externalDrive ? (
              <a className="tr-action tr-primary" target="_blank" rel="noopener noreferrer" href={drive + "/view"}>
                <ArrowUpRight size={16} /> Open in Drive
              </a>
            ) : <button type="button" className="tr-action tr-primary" onClick={() => setEmbed(true)}>
              <Play size={16} fill="currentColor" /> Play from Drive
            </button>)}
            </>}
          </div>
        )}

      {track && showCaption && (cue || synced) && <div className="tr-now">
        {cue ? (glossary
          ? <ReadingLine key={active} line={cue} glossary={glossary} onPause={() => video.current?.pause()} />
          : <LineCopy cue={cue} />)
          : synced && next >= 0 ? <button type="button" className="tr-link" onClick={() => choose(next)}>
            <Play size={14} fill="currentColor" /> {next === 0 ? "First line" : "Next line"} · {formatTimeClock(lines![next].start + offset)}
          </button> : <span className="tr-hint">{synced ? "End of transcript" : "Choose a line to read along."}</span>}
      </div>}

      {(synced || cue || (track && embed)) && <div className="tr-tools" role="group" aria-label="Watch options">
        {synced && lines && <>
          <button type="button" className="tr-action" disabled={!cue} onClick={() => choose(active)} aria-label="Replay line">
            <RotateCcw size={17} /> Replay
          </button>
          <button type="button" className="tr-action" disabled={!cue && loop === undefined} aria-label="Loop line"
            aria-pressed={loop !== undefined} onClick={() => {
              if (loop !== undefined) setLoop(undefined);
              else if (cue) { setLoop(active); seek(cue.start + offset); }
            }}><Repeat1 size={18} /> Loop</button>
        </>}
        {track && <button type="button" className="tr-action" aria-label="Save line" disabled={!cue}
          aria-pressed={cue ? saved.includes(cue.start) : false} onClick={() => {
            if (!cue) return;
            const changes = saved.includes(cue.start) ? saved.filter((s) => s !== cue.start) : [cue.start, ...saved].slice(0, 500);
            setSaved(changes);
            saveTimes(id, userId, changes);
          }}><Bookmark size={17} fill={cue && saved.includes(cue.start) ? "currentColor" : "none"} />
          {cue && saved.includes(cue.start) ? "Saved" : "Save"}
        </button>}
        {synced && <select aria-label="Playback speed" value={rate} onChange={(event) => {
          const value = Number(event.target.value) as PlaybackRate;
          if (video.current) video.current.playbackRate = value;
          savePlaybackRate(userId, value);
          setRate(value);
        }}>{PLAYBACK_RATES.map((value) => <option key={value} value={value}>{value}×</option>)}</select>}
        {track && <button type="button" className="tr-action tr-icon" aria-label="Show current line" aria-pressed={showCaption}
          onClick={() => setShowCaption(!showCaption)}><Captions size={19} /></button>}
        {(synced || embed) && <button type="button" className="tr-action tr-icon tr-expand" aria-pressed={expanded}
          aria-label="Theater mode" title="Theater mode" onClick={() => setExpanded(!expanded)}><Monitor size={18} /></button>}
      </div>}
      {warning && <p className="tr-warning" role="alert">{warning}</p>}
      {drive && (!synced || !!local) && <div className="tr-source">
        {embed && <p>{cue ? "Go to " + formatTimeClock(cue.start + offset) + " in Drive. " : "Read along manually. "}
          If sign-in is required, open Drive in a new tab.</p>}
        {(!src || failure || local) && (localVideoAction ?? localButton)}
        {embed && <button className="tr-link" type="button" onClick={() => { setEmbed(false); setExpanded(false); }}>Close Drive preview</button>}
        {(!externalDrive || failure || local || localStart) && <a className="tr-link" target="_blank" rel="noopener noreferrer" href={drive + "/view"}>Open in Drive <ArrowUpRight size={15} /></a>}
      </div>}
    </div>
    <TranscriptPanel key={imported ? "local" : "library"} track={track} status={trackStatus}
      extraOptions={extraOptions} createTranscript={createTranscript} onRetry={retryTranscript}
      synced={synced} active={active} saved={saved} onSelect={choose} onImport={() => chooseSubtitles.current?.click()}
      onRestore={imported && initialTrack ? () => replaceTrack(undefined) : undefined}
      offset={offset} shift={(value) => { setLoop(undefined); setOffset(value); }} />
  </section>;
}
