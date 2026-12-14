import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Mic, Square, Volume2 } from "lucide-react";
import type { Lane } from "../api";
import {
  computeRmsLevel,
  detectPitchHz,
  diagnoseSyllableTones,
  normalizePitchTrack,
  toneContourTargets,
  type PitchPoint,
} from "../pitch";
import { speakPhrase } from "../speech";

interface ToneMirrorViewProps {
  lane: Lane;
  phrase: { hanzi: string; reading: string; units: [string, string][] };
}

export function ToneMirrorView({ lane, phrase }: ToneMirrorViewProps) {
  const [recording, setRecording] = useState(false);
  const [rms, setRms] = useState(0);
  const [userTrack, setUserTrack] = useState<PitchPoint[]>([]);
  const [error, setError] = useState<string | null>(null);

  const rafRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const samplesRef = useRef<{ t: number; hz: number }[]>([]);

  const targets = useMemo(() => toneContourTargets(phrase.units, lane), [phrase.units, lane]);
  const tips = useMemo(() => diagnoseSyllableTones(userTrack, targets), [userTrack, targets]);

  useEffect(() => {
    return () => stopCapture();
  }, []);

  function stopCapture() {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void ctxRef.current?.close();
    ctxRef.current = null;
    setRecording(false);
    setRms(0);
    if (samplesRef.current.length >= 3) {
      setUserTrack(normalizePitchTrack(samplesRef.current));
    }
  }

  async function startCapture() {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Microphone access is unavailable in this browser.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);

      streamRef.current = stream;
      ctxRef.current = audioCtx;
      samplesRef.current = [];
      setUserTrack([]);
      setRecording(true);

      const buf = new Float32Array(analyser.fftSize);
      const startedAt = performance.now();

      const loop = () => {
        analyser.getFloatTimeDomainData(buf);
        setRms(computeRmsLevel(buf));
        const hz = detectPitchHz(buf, audioCtx.sampleRate);
        if (hz !== null) {
          samplesRef.current.push({ t: (performance.now() - startedAt) / 1000, hz });
          if (samplesRef.current.length >= 4) {
            setUserTrack(normalizePitchTrack(samplesRef.current));
          }
        }
        rafRef.current = requestAnimationFrame(loop);
      };
      rafRef.current = requestAnimationFrame(loop);
    } catch {
      setError("Could not start microphone capture. Check browser microphone permissions.");
    }
  }

  const W = 520;
  const H = 180;
  const padX = 20;
  const padY = 18;
  const xOf = (t: number) => padX + t * (W - padX * 2);
  const yOf = (lvl: number) => H - padY - (lvl / 100) * (H - padY * 2);

  const userPath =
    userTrack.length > 1
      ? userTrack.map((pt, i) => `${i === 0 ? "M" : "L"}${xOf(pt.t).toFixed(1)},${yOf(pt.level).toFixed(1)}`).join(" ")
      : "";

  return (
    <section className="sp-card sp-stack" aria-labelledby="tone-mirror-heading">
      <div className="sp-row sp-row--between">
        <div>
          <p className="sp-eyebrow">ON-DEVICE PITCH CONTOUR</p>
          <h2 id="tone-mirror-heading">Tone Mirror</h2>
        </div>
        <div className="sp-row">
          <Button onClick={() => speakPhrase(phrase.hanzi, lane, 0.88)}>
            <Volume2 size={16} aria-hidden="true" />
            Hear target
          </Button>
          <Button
            className="sp-btn--primary"
            onClick={recording ? stopCapture : startCapture}
          >
            {recording ? (
              <>
                <Square size={16} aria-hidden="true" />
                Stop recording
              </>
            ) : (
              <>
                <Mic size={16} aria-hidden="true" />
                Record voice
              </>
            )}
          </Button>
        </div>
      </div>

      <div className="sp-phrase-row">
        <div className="sp-hanzi">{phrase.hanzi}</div>
        <div className="sp-reading">{phrase.reading}</div>
        <p className="sp-muted" style={{ margin: 0 }}>
          Voice audio stays on your device. Dashed Moss guides show relative tone shelves; the solid terracotta trace is your spoken contour.
        </p>
      </div>

      {error && <div className="sp-alert" role="alert">{error}</div>}

      <div className="sp-meter" aria-label="Microphone level">
        <div className="sp-meter-fill" style={{ width: `${rms}%` }} />
      </div>

      <div className="sp-svg-box">
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Tone contour plot">
          {[20, 50, 80].map((lvl) => (
            <line
              key={lvl}
              x1={padX}
              x2={W - padX}
              y1={yOf(lvl)}
              y2={yOf(lvl)}
              stroke="var(--border)"
              strokeDasharray="3 4"
            />
          ))}
          {targets.map((slice, idx) => {
            const step = 1 / Math.max(1, targets.length);
            const x1 = xOf(idx * step + 0.04 * step);
            const x2 = xOf((idx + 1) * step - 0.04 * step);
            return (
              <g key={`${slice.char}-${idx}`}>
                <line
                  x1={x1}
                  y1={yOf(slice.start)}
                  x2={x2}
                  y2={yOf(slice.end)}
                  stroke="var(--action)"
                  strokeWidth="4"
                  strokeLinecap="round"
                  strokeDasharray="6 4"
                  opacity="0.7"
                />
                <text
                  x={(x1 + x2) / 2}
                  y={H - 4}
                  textAnchor="middle"
                  fill="var(--muted-text)"
                  fontSize="12"
                >
                  {slice.char} T{slice.tone}
                </text>
              </g>
            );
          })}
          {userPath && (
            <path
              d={userPath}
              fill="none"
              stroke="var(--accent-clay)"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </svg>
      </div>

      {tips.length > 0 ? (
        <div className="sp-hooks">
          <span className="sp-eyebrow">GENTLE SYLLABIC FEEDBACK</span>
          {tips.map((tip, i) => (
            <div key={`${tip.char}-${i}`}>{tip.message}</div>
          ))}
        </div>
      ) : (
        userTrack.length > 5 && (
          <div className="sp-banner">Nice contour alignment across syllables.</div>
        )
      )}
    </section>
  );
}
