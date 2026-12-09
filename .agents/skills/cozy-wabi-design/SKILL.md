---
name: cozy-wabi-design
description: Design, implement, and review Cozy Commons interfaces using Cozy Wabi, the shared shadcn visual components, and UI SDK behavior.
user-invocable: false
---

# Cozy Wabi design

Start with the route, the user's task, and the patterns already on that surface.
Order content around what people need to read or do first. Carry that hierarchy
through to a 360px viewport. Use the [Crowdset copy
guidance](../../../docs/crowdset/DESIGN.md) for concise labels, useful error
messages, and actionable status text.

## Materials and components

- Use the warm paper-to-espresso neutral scale and Moss as the single brand and
  interaction color family. Reserve other earthy pigments for charts and artwork
  and red for destructive actions and errors. Read the
  [Cozy Wabi tokens](../../../packages/design-system/cozy-wabi/tokens.css)
  and use semantic role colors from
  [commons-theme.css](../../../projects/commons/web/src/design/commons-theme.css).
- In light mode use `--paper-light` for the canvas, `--paper-bright` for raised
  cards, popovers and sidebars, `--paper` for recessed, muted and secondary fills,
  and `--paper-deep` for decorative tracks and rules.
- Use Georgia for headings, Trebuchet MS for interface copy, and Courier New for
  code and metadata. Start at 16px with 1.55 body leading and use a 1.25 ratio for
  larger sizes. Use 1.1 display and 1.18 heading leading, balance headings, and
  use pretty wrapping and a 65ch maximum for prose. Track uppercase micro-labels
  at 0.08em and use tabular numbers for changing or comparable values.
- Use the `/design` gallery to compare semantic roles and component states.
  Apply `.commons-theme` and use semantic classes such as `bg-card`,
  `text-muted-foreground`, and `ring-ring`. Check system theme and explicit
  light and dark overrides. Keep the same tokens in overlays.
- Keep [shared UI](../../../projects/commons/web/src/components/ui/) strictly on
  `@ui-sdk/react` for interactive controls, with standard shadcn `badge`,
  `card`, and `skeleton` as visual primitives. Import shared controls from
  `@/components/ui/*`. Keep custom widgets and one-off variants inside the
  project directory, styled with `.commons-theme` tokens. Reuse shared
  interactive primitives instead of duplicating them locally.
- Follow the [UI SDK skill](../ui-sdk/SKILL.md). Read the installed React
  `docs/llms.txt` and the relevant component pages. Compose with `render`
  and style the documented data attributes.
- Both [the public CSS entry](../../../projects/commons/web/src/index.css) and
  [Chat's standalone entry](../../../projects/commons/web/src/chat/chat.css) start with
  `@layer ui-sdk;` and import
  [shadcn-theme.css](../../../projects/commons/web/src/design/shadcn-theme.css) for SDK state
  variants. Chat also imports the shared Commons theme and explicitly scans
  its own source and `../components/ui` for Tailwind utilities.

## Interaction and review

- Use landmarks, logical headings, persistent form labels, and accessible names
  for icon buttons. Use native links for navigation. Keep focus visible and
  clear of sticky content. Verify keyboard dismissal and focus restoration for
  overlays, including a logical fallback when the opener disappears.
- Associate hints and errors with their controls. Check loading, empty, pending,
  error and retry states, long unbroken text, and repeated actions. Announce
  meaningful asynchronous changes and keep controls reachable as content grows.
- Use solid Moss focus rings and meet WCAG AA contrast in light and dark themes.
  Text needs at least 4.5:1, and focus indicators and control boundaries need at
  least 3:1. Check both explicit and system themes, keyboard-only operation,
  360px and desktop layouts, 44px targets for coarse pointers, and reduced
  motion. Use transitions with named properties and a reduced-motion override.
- Keep state at the smallest owner. Avoid effects for derived values, keep keys
  stable, and check expensive rendering and public bundle budgets when
  extracting or sharing UI.
