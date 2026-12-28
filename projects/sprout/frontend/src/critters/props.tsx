import type { ReactNode } from "react";
import type { AvatarId } from "../../../src/contracts/table.ts";

export const props: Partial<Record<AvatarId, ReactNode>> = {
  "brown-bear": (
    <g transform="translate(150 172)">
      <path d="M7-36 14-6" stroke="#c2372d" strokeWidth="4.5" strokeLinecap="round" />
      <path d="M-13-16h28l-4 33c-6 3-14 3-20 0Z" fill="#d99a5f" stroke="#8a5429" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M-12-12h26l-1.5 10c-8 3-15 3-23 0Z" fill="#fff4e3" />
      <path d="M-9-11v24" stroke="#fffdf8" strokeWidth="2.2" strokeLinecap="round" opacity="0.45" />
      <g fill="#42241a">
        <circle cx="-6" cy="11" r="2.7" />
        <circle cx="1" cy="13" r="2.7" />
        <circle cx="7" cy="11" r="2.7" />
        <circle cx="-2" cy="7" r="2.4" />
        <circle cx="5" cy="6.5" r="2.4" />
      </g>
      <path d="M-15-17c0-6 32-6 32 0Z" fill="#fffdf8" stroke="#8a5429" strokeWidth="2" />
      <rect x="-16.5" y="-19" width="35" height="5.5" rx="2.7" fill="#fffdf8" stroke="#8a5429" strokeWidth="2" />
    </g>
  ),
  "formosan-bear": (
    <g transform="translate(152 168)">
      <circle cx="1" cy="-6" r="23" fill="#ffd98a" opacity="0.26" />
      <path d="M-14 8c-5-16-3-30 4-35 7-4 17-4 24 0 7 5 9 19 4 35-9 5-23 5-32 0Z" fill="#f2683c" stroke="#a83a1e" strokeWidth="2.5" />
      <path d="M-6 9c-3-15-2-29 2-38M10 9c3-15 2-29-2-38" stroke="#ffb27a" strokeWidth="2.2" fill="none" />
      <ellipse cx="2" cy="3" rx="10" ry="6.5" fill="#ffe496" />
      <ellipse cx="2" cy="5" rx="5.5" ry="3.5" fill="#fff8d6" />
      <path d="M-10 8h24" stroke="#8a2c16" strokeWidth="2" strokeLinecap="round" />
    </g>
  ),
  "calico-cat": (
    <g transform="translate(150 166) rotate(14)">
      <path d="M0 28V-42" stroke="#c79a5c" strokeWidth="4" strokeLinecap="round" />
      {[-30, -13, 4].map((y) => (
        <g key={y}>
          <circle cy={y} r="9.5" fill="#f3c063" stroke="#b97a22" strokeWidth="2.5" />
          <path d={`M-6 ${y - 3}q6 5 12 0`} stroke="#b85420" strokeWidth="2.6" fill="none" strokeLinecap="round" />
          <circle cx="-3.5" cy={y - 3.5} r="2.2" fill="#fff6d6" opacity="0.7" />
        </g>
      ))}
    </g>
  ),
  shiba: (
    <g transform="translate(154 178)">
      <circle r="17" fill="#ea7a32" stroke="#96420f" strokeWidth="2.5" />
      <path d="M-12-9a14 14 0 0 1 18-4" fill="none" stroke="#ffb673" strokeWidth="3" strokeLinecap="round" opacity="0.65" />
      <path d="M-17 0h34M0-17v34M-11-13c8 7 8 19 0 26M11-13c-8 7-8 19 0 26" stroke="#96420f" strokeWidth="2" fill="none" />
    </g>
  ),
  panda: (
    <g transform="translate(150 164) rotate(16)">
      <path d="M0 34V-42" stroke="#337a3e" strokeWidth="9.5" strokeLinecap="round" />
      <path d="M0 34V-42" stroke="#79c46f" strokeWidth="5.2" strokeLinecap="round" />
      <path d="M-4.5 14h9M-4.5-6h9M-4.5-24h9" stroke="#2a6734" strokeWidth="2.8" strokeLinecap="round" />
      <path d="M2-16c10-12 21-12 27-7-6 10-17 14-27 7ZM-2-30c-9-12-19-14-25-10 4 10 15 16 25 10ZM3 0c8-8 16-8 21-4-5 7-13 10-21 4Z" fill="#5cb974" stroke="#2f7a45" strokeWidth="2" strokeLinejoin="round" />
    </g>
  ),
  frog: (
    <g transform="translate(155 184) rotate(16) scale(0.84)">
      <path d="M0 30c2-30 2-50 0-76" stroke="#366f34" strokeWidth="5" strokeLinecap="round" fill="none" />
      <path d="M-35-42c4-23 66-25 72 0-8 5-14-2-18 2-5 4-10 4-16 0-5-4-10 3-16 1-7-3-13 3-22-3Z" fill="#3f9d63" stroke="#256b41" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M0-58c-9 4-17 9-23 14M2-58c9 3 17 8 23 13M1-58v15" stroke="#86d19a" strokeWidth="2" strokeLinecap="round" fill="none" />
      <circle cx="-14" cy="-50" r="2.8" fill="#d9f6ff" />
    </g>
  ),
  bunny: (
    <g transform="translate(152 176)">
      <path d="M-17 4c-3-6 0-11 5-12 2-6 10-8 14-4 6-2 12 2 12 8 5 3 5 10 0 13-8 7-24 6-31-5Z" fill="#dd9a45" stroke="#93561b" strokeWidth="2.5" />
      <circle cx="0" cy="0" r="9.5" fill="#e8ab54" stroke="#93561b" strokeWidth="1.8" />
      <path d="M-4.5 0h9M0-4.5v9M-3-3l6 6M3-3l-6 6" stroke="#93561b" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="-6" cy="-5" r="2" fill="#fff0c4" opacity="0.65" />
    </g>
  ),
};
