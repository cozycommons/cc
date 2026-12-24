import type { ReactNode } from "react";
import type { AvatarId } from "../../../src/contracts/table.ts";

export const props: Partial<Record<AvatarId, ReactNode>> = {
  "brown-bear": (
    <g transform="translate(148 172)">
      <path d="M8-34 14-8" stroke="#c2372d" strokeWidth="4" strokeLinecap="round" />
      <path d="M-13-16h28l-4 32c-6 3-14 3-20 0Z" fill="#d99a5f" stroke="#8a5429" strokeWidth="2.500" strokeLinejoin="round" />
      <path d="M-12.500-12h27l-1.200 9c-8 3-17 3-24.500 0Z" fill="#fff4e3" />
      <rect x="-16" y="-20" width="34" height="6" rx="3" fill="#fffdf8" stroke="#8a5429" strokeWidth="2" />
    </g>
  ),
  "formosan-bear": (
    <g transform="translate(152 168)">
      <path d="M-14 8c-5-16-3-30 4-35 7-4 17-4 24 0 7 5 9 19 4 35-9 5-23 5-32 0Z" fill="#f2683c" stroke="#a83a1e" strokeWidth="2.500" />
      <path d="M-6 9C-9-6-8-20-4-29M10 9c3-15 2-29-2-38" stroke="#ffb27a" strokeWidth="2.500" fill="none" />
      <ellipse cx="2" cy="4" rx="9" ry="6" fill="#ffe08a" />
    </g>
  ),
  "calico-cat": (
    <g transform="translate(150 166) rotate(14)">
      <path d="M0 26V-40" stroke="#c79a5c" strokeWidth="4" strokeLinecap="round" />
      {[-30, -13, 4].map((y) => (
        <circle key={y} cy={y} r="9.500" fill="#f3c063" stroke="#b97a22" strokeWidth="2.500" />
      ))}
      <path d="M-5-35q5 6 10 0M-5-18q5 6 10 0" stroke="#a2461c" strokeWidth="3" fill="none" strokeLinecap="round" />
    </g>
  ),
  shiba: (
    <g transform="translate(154 178)">
      <circle r="17" fill="#ea7a32" stroke="#96420f" strokeWidth="2.500" />
      <path d="M-17 0h34M0-17v34M-11-13c8 7 8 19 0 26M11-13c-8 7-8 19 0 26" stroke="#96420f" strokeWidth="2" fill="none" />
    </g>
  ),
  panda: (
    <g transform="translate(150 164) rotate(16)">
      <path d="M0 34V-42" stroke="#3f8f4a" strokeWidth="9" strokeLinecap="round" />
      <path d="M0 34V-42" stroke="#79c46f" strokeWidth="5" strokeLinecap="round" />
      <path d="M-4 12h8M-4-12h8" stroke="#3f8f4a" strokeWidth="3" />
      <path d="M2-18c10-12 20-12 26-8-6 10-16 14-26 8ZM-2-32c-8-12-18-14-24-11 4 10 14 16 24 11Z" fill="#5cb974" stroke="#2f7a45" strokeWidth="2" />
    </g>
  ),
  frog: (
    <g transform="translate(155 184) rotate(16) scale(0.82)">
      <path d="M0 30C2 0 2-20 0-46" stroke="#417f3d" strokeWidth="5" strokeLinecap="round" fill="none" />
      <path d="M-34-42c4-22 64-24 70 0-8 5-14-2-18 2-5 4-10 4-16 0-5-4-10 3-16 1-7-3-12 3-20-3Z" fill="#3f9d63" stroke="#256b41" strokeWidth="2.500" strokeLinejoin="round" />
      <path d="M0-58c-8 4-16 9-22 14M2-58c8 3 16 8 22 13M1-58v14" stroke="#86d19a" strokeWidth="2" strokeLinecap="round" fill="none" />
    </g>
  ),
  bunny: (
    <g transform="translate(152 176)">
      <path d="M-17 4c-3-6 0-11 5-12 2-6 10-8 14-4 6-2 12 2 12 8 5 3 5 10 0 13-8 7-24 6-31-5Z" fill="#dd9a45" stroke="#93561b" strokeWidth="2.500" />
      <circle cx="0" cy="0" r="8" fill="none" stroke="#93561b" strokeWidth="2" />
      <path d="M-4 0h8M0-4v8" stroke="#93561b" strokeWidth="2" strokeLinecap="round" />
    </g>
  ),
};
