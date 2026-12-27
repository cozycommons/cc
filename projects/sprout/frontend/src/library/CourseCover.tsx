import { useState, type ReactNode } from "react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { getLanguage, hasStarterContent, labelOf, type StarterLanguage } from "../languages";
import { cleanDisplayTitle } from "./displayText";

const LANE_SEAL: Record<StarterLanguage, string> = { cantonese: "粵", mandarin: "華" };
const sealOf = (lane: LaneType) => (hasStarterContent(lane) ? LANE_SEAL[lane] : getLanguage(lane).nativeLabel.slice(0, 2));

function stableVariant(seed: string, fallbackIndex: number): number {
  if (Number.isInteger(fallbackIndex) && fallbackIndex >= 0) return fallbackIndex % 4;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) % 4;
  }
  return Math.abs(hash) % 4;
}

function CoverMotif({ lane, variant }: { lane: LaneType; variant: number }) {
  if (lane === "cantonese") {
    if (variant === 0) {
      return (
        <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <circle cx="264" cy="40" r="56" className="cl-cover-glow" />
          <path d="M0 128 Q80 96 160 124 T320 112 L320 180 L0 180 Z" className="cl-cover-wave-a" />
          <path d="M0 148 Q95 122 185 144 T320 136 L320 180 L0 180 Z" className="cl-cover-wave-b" />
          <rect x="218" y="20" width="76" height="76" rx="18" className="cl-cover-line" />
          <rect x="232" y="34" width="48" height="48" rx="10" className="cl-cover-line" />
        </svg>
      );
    }
    if (variant === 1) {
      return (
        <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <circle cx="256" cy="54" r="42" className="cl-cover-glow" />
          <path d="M0 144 L76 92 L152 134 L236 78 L320 128 L320 180 L0 180 Z" className="cl-cover-wave-a" />
          <path d="M0 156 Q110 130 220 154 T320 146 L320 180 L0 180 Z" className="cl-cover-wave-b" />
        </svg>
      );
    }
    if (variant === 2) {
      return (
        <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <path d="M180 0 A120 120 0 0 0 320 120 L320 0 Z" className="cl-cover-glow" />
          <path d="M36 180 A68 68 0 0 1 172 180" className="cl-cover-line" />
          <path d="M132 180 A88 88 0 0 1 308 180" className="cl-cover-line" />
          <path d="M0 138 Q160 108 320 138 L320 180 L0 180 Z" className="cl-cover-wave-b" />
        </svg>
      );
    }
    return (
      <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <circle cx="268" cy="48" r="68" className="cl-cover-line" />
        <circle cx="268" cy="48" r="42" className="cl-cover-glow" />
        <path d="M0 132 C90 112 190 156 320 118 L320 180 L0 180 Z" className="cl-cover-wave-a" />
        <path d="M0 154 C110 134 210 166 320 144 L320 180 L0 180 Z" className="cl-cover-wave-b" />
      </svg>
    );
  }

  if (variant === 0) {
    return (
      <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <circle cx="262" cy="44" r="46" className="cl-cover-glow" />
        <path d="M0 118 C85 88 180 126 320 94 L320 180 L0 180 Z" className="cl-cover-wave-a" />
        <path d="M0 142 C105 114 210 148 320 124 L320 180 L0 180 Z" className="cl-cover-wave-b" />
        <path d="M24 148 C120 124 220 152 320 136" className="cl-cover-line" />
      </svg>
    );
  }
  if (variant === 1) {
    return (
      <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <circle cx="250" cy="46" r="52" className="cl-cover-glow" />
        <path d="M0 136 Q92 84 186 128 T320 104 L320 180 L0 180 Z" className="cl-cover-wave-a" />
        <path d="M206 18 C246 46 270 84 276 132" className="cl-cover-line" />
        <path d="M226 14 C264 40 288 76 296 122" className="cl-cover-line" />
      </svg>
    );
  }
  if (variant === 2) {
    return (
      <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <path d="M210 0 L210 180 M246 0 L246 180 M282 0 L282 180" className="cl-cover-line" />
        <circle cx="258" cy="48" r="44" className="cl-cover-glow" />
        <path d="M0 134 Q140 106 320 138 L320 180 L0 180 Z" className="cl-cover-wave-a" />
        <path d="M0 156 Q160 134 320 156 L320 180 L0 180 Z" className="cl-cover-wave-b" />
      </svg>
    );
  }
  return (
    <svg className="cl-cover-art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <circle cx="264" cy="44" r="64" className="cl-cover-line" />
      <circle cx="264" cy="44" r="36" className="cl-cover-glow" />
      <path d="M0 138 L94 98 L178 130 L264 88 L320 120 L320 180 L0 180 Z" className="cl-cover-wave-a" />
      <path d="M0 158 Q160 132 320 152 L320 180 L0 180 Z" className="cl-cover-wave-b" />
    </svg>
  );
}

export interface CourseCoverProps {
  title: string;
  lane: LaneType;
  seed?: string;
  rank?: number;
  imageUrl?: string;
  badge?: string;
  compact?: boolean;
  progress?: number;
  children?: ReactNode;
}

export function CourseCover({
  title,
  lane,
  seed,
  rank,
  imageUrl,
  badge,
  compact = false,
  progress,
  children,
}: CourseCoverProps) {
  const [imageReady, setImageReady] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const label = cleanDisplayTitle(title, "Course");
  const variant = stableVariant(seed ?? label, rank ?? -1);
  const showImage = Boolean(imageUrl) && !imageFailed;

  return (
    <div
      className={compact ? "cl-cover cl-cover--compact" : "cl-cover"}
      data-cover-lane={lane}
      data-cover-variant={variant}
    >
      <CoverMotif lane={lane} variant={variant} />
      {showImage && (
        <img
          className="cl-cover-img"
          src={imageUrl}
          alt=""
          loading="lazy"
          data-ready={imageReady ? "true" : "false"}
          onLoad={() => setImageReady(true)}
          onError={() => {
            setImageReady(false);
            setImageFailed(true);
          }}
        />
      )}
      <div className="cl-cover-top" aria-hidden="true">
        <span className="cl-cover-tag">{badge ?? labelOf(lane)}</span>
        <span className="cl-cover-seal" lang="zh-Hant">{sealOf(lane)}</span>
      </div>
      {!(compact && showImage) && <span className="cl-cover-title" aria-hidden="true">{label}</span>}
      {children}
      {progress !== undefined && progress > 0 && (
        <span className="cl-cover-progress" aria-hidden="true">
          <i style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
        </span>
      )}
    </div>
  );
}

export interface ShowCoverProps {
  title: string;
  kind: "Movie" | "TV" | "Other";
  seed: string;
  tag?: string;
  progress?: number;
  children?: ReactNode;
}

export function ShowCover({ title, kind, seed, tag, progress, children }: ShowCoverProps) {
  const label = cleanDisplayTitle(title, "Show");
  const variant = stableVariant(seed, -1);
  const tone = kind === "Movie" ? "movie" : kind === "TV" ? "tv" : "other";

  return (
    <span className="cl-show-cover" data-show-tone={tone} data-cover-variant={variant}>
      <svg className="cl-cover-art" viewBox="0 0 240 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <circle cx="192" cy="56" r="64" className="cl-cover-glow" />
        <path d="M0 216 Q88 182 164 212 T240 198 L240 320 L0 320 Z" className="cl-cover-wave-a" />
        <path d="M0 248 Q112 220 240 246 L240 320 L0 320 Z" className="cl-cover-wave-b" />
        <rect x="20" y="20" width="200" height="280" rx="14" className="cl-cover-line" />
      </svg>
      {tag && <span className="cl-cover-tag cl-show-tag">{tag}</span>}
      <span className="cl-show-title" aria-hidden="true">{label}</span>
      {children}
      {progress !== undefined && progress > 0 && (
        <span className="cl-cover-progress" aria-hidden="true">
          <i style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
        </span>
      )}
    </span>
  );
}
