import type { ReactNode } from "react";

export type PictureId =
  | "cat"
  | "dog"
  | "book"
  | "pillow"
  | "fruit"
  | "shoes"
  | "soup"
  | "tea"
  | "home"
  | "sugar";

const ink = "#4a2f22";

const drawings: Record<PictureId, ReactNode> = {
  cat: (
    <>
      <ellipse cx="60" cy="96" rx="34" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <path d="M84 84c18 2 22-14 14-24" fill="none" stroke="#d9823c" strokeWidth="9" strokeLinecap="round" />
      <ellipse cx="58" cy="76" rx="28" ry="20" fill="#fff6e6" stroke={ink} strokeWidth="3" />
      <path d="M36 62 32 38l18 12Z" fill="#f09a45" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M80 62 84 38 66 50Z" fill="#5e4942" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <ellipse cx="58" cy="60" rx="25" ry="20" fill="#fff8ec" stroke={ink} strokeWidth="3" />
      <path d="M35 54c4-11 16-15 24-12-4 9-12 14-24 12Z" fill="#f09a45" />
      <circle cx="49" cy="58" r="3.2" fill={ink} />
      <circle cx="67" cy="58" r="3.2" fill={ink} />
      <ellipse cx="58" cy="63" rx="3.2" ry="2.2" fill="#e9807a" />
      <path d="M53 67q5 4 10 0" fill="none" stroke={ink} strokeWidth="2.4" strokeLinecap="round" />
      <path d="M28 60h10M29 66l9-1M88 60H78M87 66l-9-1" stroke={ink} strokeWidth="2.2" strokeLinecap="round" />
    </>
  ),
  dog: (
    <>
      <ellipse cx="60" cy="98" rx="32" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <path d="M84 82c15 0 18-14 10-20" fill="none" stroke="#eda552" strokeWidth="9" strokeLinecap="round" />
      <ellipse cx="58" cy="79" rx="24" ry="18" fill="#eda552" stroke={ink} strokeWidth="3" />
      <ellipse cx="58" cy="83" rx="14" ry="12" fill="#fff6e6" />
      <path d="M38 52 34 30l17 12Z" fill="#eda552" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M78 52 82 30 65 42Z" fill="#eda552" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <ellipse cx="58" cy="57" rx="25" ry="20" fill="#eda552" stroke={ink} strokeWidth="3" />
      <ellipse cx="58" cy="65" rx="18" ry="11" fill="#fff6e6" />
      <circle cx="49" cy="54" r="3.2" fill={ink} />
      <circle cx="67" cy="54" r="3.2" fill={ink} />
      <ellipse cx="58" cy="60" rx="4.2" ry="3" fill={ink} />
      <path d="M52 66q6 5 12 0" fill="none" stroke={ink} strokeWidth="2.4" strokeLinecap="round" />
    </>
  ),
  book: (
    <>
      <ellipse cx="60" cy="96" rx="38" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <path d="M18 36c14-6 30-4 42 4v50c-12-8-28-10-42-4Z" fill="#fffdf8" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M102 36c-14-6-30-4-42 4v50c12-8 28-10 42-4Z" fill="#fff7e6" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M26 48c9-2 17-1 25 3M26 60c9-2 17-1 25 3M26 72c9-2 17-1 25 3" fill="none" stroke="#c8b498" strokeWidth="3" strokeLinecap="round" />
      <path d="M94 48c-9-2-17-1-25 3M94 60c-9-2-17-1-25 3M94 72c-9-2-17-1-25 3" fill="none" stroke="#c8b498" strokeWidth="3" strokeLinecap="round" />
      <path d="M72 34v28l6-5 6 5V34Z" fill="#d9534f" stroke={ink} strokeWidth="2.5" strokeLinejoin="round" />
    </>
  ),
  pillow: (
    <>
      <ellipse cx="60" cy="96" rx="38" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <path
        d="M24 38c18-6 54-6 72 0 7 12 7 32 0 44-18 6-54 6-72 0-7-12-7-32 0-44Z"
        fill="#f7e7ce"
        stroke={ink}
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <path
        d="M32 45c14-4 42-4 56 0 4 9 4 21 0 30-14 4-42 4-56 0-4-9-4-21 0-30Z"
        fill="#fffdf8"
        stroke="#d8bfa0"
        strokeWidth="2.5"
        strokeDasharray="6 5"
      />
      <path d="M46 58c8 5 20 5 28 0" fill="none" stroke="#d8bfa0" strokeWidth="3" strokeLinecap="round" />
    </>
  ),
  fruit: (
    <>
      <ellipse cx="60" cy="98" rx="34" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <circle cx="44" cy="56" r="17" fill="#e5594c" stroke={ink} strokeWidth="3" />
      <path d="M44 39c0-6 3-10 7-12" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
      <path d="M47 34c6-5 13-4 15 2-6 4-12 3-15-2Z" fill="#5cb974" stroke={ink} strokeWidth="2.5" strokeLinejoin="round" />
      <circle cx="74" cy="58" r="16" fill="#f5a631" stroke={ink} strokeWidth="3" />
      <circle cx="79" cy="52" r="3" fill="#ffd98a" />
      <path d="M24 68h72c-4 18-16 27-36 27S28 86 24 68Z" fill="#d99a5f" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M32 76h56" stroke="#fff3dc" strokeWidth="3" strokeLinecap="round" />
    </>
  ),
  shoes: (
    <>
      <ellipse cx="60" cy="96" rx="40" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <g transform="translate(-10 -8)">
        <path d="M30 56c0 16 4 24 22 24h26c6 0 10-4 10-9 0-6-6-9-16-11l-14-12H40c-6 0-10 3-10 8Z" fill="#4f9b86" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
        <path d="M30 74h58c0 5-4 8-10 8H40c-6 0-10-3-10-8Z" fill="#fffdf8" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
        <path d="M54 53l6 4M60 58l6 4" stroke="#fffdf8" strokeWidth="3" strokeLinecap="round" />
      </g>
      <g transform="translate(8 8)">
        <path d="M30 56c0 16 4 24 22 24h26c6 0 10-4 10-9 0-6-6-9-16-11l-14-12H40c-6 0-10 3-10 8Z" fill="#e06652" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
        <path d="M30 74h58c0 5-4 8-10 8H40c-6 0-10-3-10-8Z" fill="#fffdf8" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
        <path d="M54 53l6 4M60 58l6 4" stroke="#fffdf8" strokeWidth="3" strokeLinecap="round" />
      </g>
    </>
  ),
  soup: (
    <>
      <ellipse cx="60" cy="98" rx="34" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <path d="M44 26c-4 6 4 10 0 16M60 22c-4 6 4 10 0 16M76 26c-4 6 4 10 0 16" fill="none" stroke="#cfa982" strokeWidth="3" strokeLinecap="round" />
      <path d="M74 52 94 34" stroke="#fffdf8" strokeWidth="8" strokeLinecap="round" />
      <path d="M74 52 94 34" stroke={ink} strokeWidth="3" strokeLinecap="round" />
      <path d="M22 54h76c-2 24-15 38-38 38S24 78 22 54Z" fill="#d95c48" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <ellipse cx="60" cy="54" rx="38" ry="10" fill="#f7c45f" stroke={ink} strokeWidth="3" />
      <circle cx="48" cy="54" r="3.5" fill="#5cb974" />
      <circle cx="64" cy="56" r="3.5" fill="#5cb974" />
      <circle cx="72" cy="52" r="3" fill="#fffdf8" />
      <path d="M44 92h32" stroke={ink} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  tea: (
    <>
      <ellipse cx="60" cy="98" rx="30" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <path d="M68 20 62 42" stroke="#c2372d" strokeWidth="6" strokeLinecap="round" />
      <path d="M36 42h48l-6 48c-12 5-24 5-36 0Z" fill="#e0a467" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M37 46h46l-2 15c-14 5-28 5-42 0Z" fill="#fff5e4" />
      <rect x="31" y="37" width="58" height="9" rx="4.5" fill="#fffdf8" stroke={ink} strokeWidth="3" />
      <circle cx="48" cy="80" r="4.5" fill={ink} />
      <circle cx="60" cy="83" r="4.5" fill={ink} />
      <circle cx="71" cy="79" r="4.5" fill={ink} />
    </>
  ),
  home: (
    <>
      <ellipse cx="60" cy="98" rx="38" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <rect x="74" y="28" width="12" height="22" rx="3" fill="#d97254" stroke={ink} strokeWidth="3" />
      <rect x="28" y="54" width="64" height="40" rx="6" fill="#fff7e6" stroke={ink} strokeWidth="3" />
      <path d="M20 58 60 26l40 32Z" fill="#d95c48" stroke={ink} strokeWidth="3" strokeLinejoin="round" />
      <path d="M51 94V70c0-5 4-9 9-9s9 4 9 9v24Z" fill="#a86d42" stroke={ink} strokeWidth="3" />
      <circle cx="65" cy="79" r="2.2" fill="#f7c45f" />
      <rect x="35" y="64" width="11" height="11" rx="2" fill="#9bd0d9" stroke={ink} strokeWidth="2.5" />
      <rect x="74" y="64" width="11" height="11" rx="2" fill="#9bd0d9" stroke={ink} strokeWidth="2.5" />
    </>
  ),
  sugar: (
    <>
      <ellipse cx="60" cy="98" rx="30" ry="8" fill="rgb(74 47 34 / 0.12)" />
      <rect x="36" y="42" width="48" height="50" rx="14" fill="#fffdf8" stroke={ink} strokeWidth="3" />
      <rect x="40" y="30" width="40" height="12" rx="5" fill="#f0b63c" stroke={ink} strokeWidth="3" />
      <rect x="44" y="68" width="14" height="14" rx="3" fill="#f5e6d0" stroke="#c8ae8d" strokeWidth="2" />
      <rect x="61" y="65" width="14" height="14" rx="3" fill="#f5e6d0" stroke="#c8ae8d" strokeWidth="2" />
      <rect x="52" y="53" width="14" height="14" rx="3" fill="#fff6e6" stroke="#c8ae8d" strokeWidth="2" />
    </>
  ),
};

export function PictureSvg({ id, label }: { id: PictureId; label?: string }) {
  return (
    <svg
      className="kd-picture"
      viewBox="0 0 120 120"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {drawings[id]}
    </svg>
  );
}
