import type { ReactNode } from "react";

const paths = {
  home: <path d="M3 11l9-7 9 7M5 10v10h14V10" />,
  review: (
    <>
      <rect x="4" y="5" width="13" height="15" rx="2" />
      <path d="M8 3h11a2 2 0 0 1 2 2v12" />
    </>
  ),
  chart: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
  video: (
    <>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="M16 10l5-3v10l-5-3" />
    </>
  ),
  arrow: <path d="M5 12h14M13 6l6 6-6 6" />,
  back: <path d="M15 6l-6 6 6 6" />,
  target: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1" />
    </>
  ),
  trophy: (
    <path d="M8 4h8v6a4 4 0 0 1-8 0zM8 6H4a4 4 0 0 0 4 5M16 6h4a4 4 0 0 1-4 5M12 14v4M8 21h8" />
  ),
  star: <path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L2.1 9.5l6.1-.9z" />,
  sparkle: (
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" />
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  book: <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11" />,
  speak: <path d="M4 5h16v11H9l-5 4z" />,
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6M12 7h.01" />
    </>
  ),
  tv: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 3l4 4 4-4" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </>
  ),
  task: <path d="M5 5h14v16H5zM9 5V3h6v2M9 11l2 2 4-4M9 17h6" />,
  list: <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />,
  quiz: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1.5 1.1-1.5 2M12 17h.01" />
    </>
  ),
  page: <path d="M6 3h9l4 4v14H6zM14 3v5h5" />,
  headphones: (
    <>
      <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
      <rect x="3" y="14" width="5" height="7" rx="2" />
      <rect x="16" y="14" width="5" height="7" rx="2" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </>
  ),
  check: <path d="M5 12l5 5 9-10" />,
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
  wave: <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />,
  scissors: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M8.5 7.5L20 19M8.5 16.5L20 5" />
    </>
  ),
  library: (
    <>
      <path d="M4 5h6a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H4z" />
      <path d="M20 5h-6a2 2 0 0 0-2 2v13a2 2 0 0 1 2-2h6z" />
    </>
  ),
  map: <path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2zM9 4v14M15 6v14" />,
  feed: (
    <>
      <path d="M4 4a16 16 0 0 1 16 16M4 11a9 9 0 0 1 9 9" />
      <circle cx="5" cy="19" r="1" />
    </>
  ),
  feedback: (
    <path d="M5 4h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2zm3 6h8m-8 4h5" />
  ),
};
export type IconName = keyof typeof paths;
export function Icon({
  name,
  size = "desktop",
}: {
  name: IconName;
  size?: "desktop" | "phone" | "course" | "search" | "outline";
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className={
        size === "outline"
          ? "ph-icon ph-more-arrow"
          : size === "course"
            ? "ph-icon ph-chev"
            : size === "search"
              ? "desk-icon desk-search-icon"
              : size === "phone"
                ? "ph-icon"
                : "desk-icon"
      }
    >
      {paths[name]}
    </svg>
  );
}
export function Label({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "accent" | "yue" | "cmn" | "onDark" | "tag";
}) {
  return (
    <span
      className={
        tone === "onDark"
          ? "label-on-dark"
          : tone === "tag"
            ? "label-tag"
            : tone === "yue"
              ? "pn-lang pn-lang-yue"
              : tone === "cmn"
                ? "pn-lang pn-lang-cmn"
                : tone === "accent"
                  ? "label-accent"
                  : "label-muted"
      }
    >
      {children}
    </span>
  );
}
export function Progress({
  value,
  label,
  shape = "bar",
  display,
  green,
}: {
  value: number;
  label?: string;
  shape?: "bar" | "xs" | "sm" | "lg" | "node";
  display?: string;
  green?: boolean;
}) {
  const percent = Math.max(0, Math.min(100, value));
  if (shape === "bar") {
    return (
      <svg
        width="100%"
        height="7"
        preserveAspectRatio="none"
        className={green ? "desk-bar desk-bar-green" : "desk-bar"}
        viewBox="0 0 100 7"
        role="progressbar"
        aria-label={label}
        aria-valuenow={percent}
      >
        <rect width={percent} height="7" />
      </svg>
    );
  }
  return (
    <span
      role={label ? "progressbar" : undefined}
      aria-label={label}
      aria-valuenow={label ? percent : undefined}
      className={"ph-ring ph-ring-" + shape + (percent ? "" : " empty")}
    >
      <svg viewBox="0 0 36 36" aria-hidden="true">
        <circle cx="18" cy="18" r="15.5" className="ph-ring-track" />
        <circle
          cx="18"
          cy="18"
          r="15.5"
          className="ph-ring-fill"
          pathLength="100"
          strokeDasharray={percent + " 100"}
        />
      </svg>
      {display && <span className="ph-ring-label">{display}</span>}
    </span>
  );
}
