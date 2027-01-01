---
name: commons-design
description: Design, implement, and review Cozy Commons interfaces using Commons, the shared shadcn visual components, and UI SDK behavior.
user-invocable: false
---

# Cozy Design

Start with the route, the user's task, and the patterns already on that surface.
Order content around what people need to read or do first, keep main content
above the fold on a 14-inch laptop, and carry that hierarchy through to a 360px
viewport. Apply every shared improvement across all sibling pages. See also the
[Crowdset copy guidance](../../../docs/crowdset/DESIGN.md).

## One shared system

Extend Cozy Design rather than creating another design variant. Reuse shared
tokens and components first. When several surfaces need the same new behavior
or visual role, add it to the shared system and document it in `/design`.
Keep existing product identity scoped to the product: artwork, domain-specific
colors and local widgets are not separate shared themes.

Use `.commons-theme` and the [Commons tokens](../../../packages/design-system/commons/tokens.css).
Keep the distinct identities of the Cozy Commons home page, Dice, Bikes, Fridge, Arcade, Workout and Perf.
Use warm tan-stone light canvases (`--background`) with crisp white cards,
neutral dark canvases, and muted wells. Use ink primary buttons in light mode
and chalk in dark mode. Reserve cobalt for links, focus, selected indicators
and the first chart series. Keep hover fills neutral. Use semantic success,
warning and destructive colors for status.

Use Geist Variable throughout, 600 weight headings with tight tracking, 650 or
700 page titles, and tabular numerals for comparable values. Reserve system
monospace for code. Space on a 4px grid. Use symmetric 8px controls, 12px cards
and 6px badges. Keep resting cards and buttons flat with thin borders where
needed. Only menus, dialogs and toasts use `--shadow-overlay`.

## Banned Patterns

Do not reintroduce retired design variants. No olive or moss primaries, muddy legacy
paper palettes, Georgia, Trebuchet or Courier UI fonts, uneven four-value or
slash radii, tilted cards, 3D key shadows, inset wells or walnut shelves.

## Text and copy

- Delete all text the user can act without. Do not over-explain, especially with
  sublabels.
- Use words people understand, with one term per concept on every surface. Never
  leak codebase details, file paths, or infrastructure jargon into the UI.
- Put helpful secondary explanations in tooltips rather than directly on the
  page as sublabels or walls of text.
- Show each fact once per page.
- HTML inputs only need 1 persistent label. Do not add a sublabel except when
  displaying a validation error.
- Write plain, literal copy. No slogans, cute headings, or "X, not Y" phrasing.
- Buttons name the exact action (`Create trip`, not `Submit`).
- No eyebrow labels or zero-padded numbering (`01`, `02`).
- Never join words with separator characters (`word · word`, `a | b`). Use a
  layout that fits the content.

## Less UI, materials, and typography

- Be as minimal as reasonably possible so pages never feel busy or text-heavy.
  Keep pages simple but not bland, with one strong visual anchor and one
  dominant element per view.
- Delete low-value data—unnecessary counts or timestamps, KPI tiles, and share
  bars—unless the user can act on them.
- Use the fewest borders possible, and never nest them. Never use a colored left
  border as an accent.
- Use a badge only for an exception the user must notice, never for the default
  case or plain metadata.
- No glows, gradients, pulsing dots, or decorative icons.
- Never use `Sparkles` (`IconSparkles`); pick an icon that matches the meaning.
  Show brand logos instead of words whenever possible for brands, dependencies,
  and integrations.
- Hide a section that does not apply. Show an empty state with a CTA only when
  the user can add the missing data.
- Draw charts with straight lines and square marks, and always show isolated
  points.

## Layout and components

- Apply the proximity principle everywhere: related items sit close together,
  with larger gaps between groups to give the page visual breaks.
- Put each control next to the thing it changes.
- Use the shared page container. Inside it, use the available width before
  wrapping or truncating, and do not add extra max-widths to text.
- Align items exactly, and give sibling controls the same size.
- Prevent layout shift: reserve space for loading, hover, and selected states,
  and never change font weight on selection.
- Use the `/design` gallery to compare semantic roles and component states.
  Apply `.commons-theme` and use semantic classes such as `bg-card`,
  `text-muted-foreground`, and `ring-ring`. Check system theme and explicit
  light and dark overrides, keeping the same tokens in overlays.
- Keep [shared UI](../../../projects/commons/web/src/components/ui/) strictly on
  `@ui-sdk/react` for interactive controls, with standard shadcn `badge`,
  `card`, and `skeleton` as visual primitives. Import shared controls from
  `@/components/ui/*`. Reuse existing shared interactive primitives instead of
  duplicating them locally; keep one-off custom widgets inside the project
  directory styled with `.commons-theme` tokens.
- Follow the [UI SDK skill](../ui-sdk/SKILL.md). Read the installed React
  `docs/llms.txt` and the relevant component pages. Compose with `render` and
  style the documented data attributes.
- Both [the public CSS entry](../../../projects/commons/web/src/index.css) and
  [Chat's standalone entry](../../../projects/commons/web/src/chat/chat.css)
  start with `@layer ui-sdk;` and import
  [shadcn-theme.css](../../../projects/commons/web/src/design/shadcn-theme.css)
  for SDK state variants. Chat also imports the shared Commons theme and
  explicitly scans its own source and `../components/ui` for Tailwind utilities.

## Behavior, interaction, and review

- Use one filled primary button per view.
- Make the full row clickable, with a cue visible before hover.
- Show a summary first, and cap long lists with "Show more".
- Use one skeleton that matches the final layout. Never chain skeletons or flash
  an empty state while loading.
- Never nest modals; find or propose a different mechanism (such as inline
  confirmation or a step transition).
- Keep tabs and filters in the URL so views are shareable and survive a refresh.
- Use landmarks, logical headings, persistent single form labels, and accessible
  names for icon buttons. Use native links for navigation. Keep focus visible
  and clear of sticky content. Verify keyboard dismissal and focus restoration
  for overlays, including a logical fallback when the opener disappears.
- Associate validation errors with their controls. Check loading, empty,
  pending, error and retry states, long unbroken text, and repeated actions.
  Announce meaningful asynchronous changes and keep controls reachable as
  content grows.
- **Show screenshots as you work:** Whenever presenting UI changes or design
  reviews (including delegated work from other models), capture headless
  screenshots of the affected screens and embed them directly in your update.
- Use solid 2px cobalt focus rings and meet WCAG AA contrast in light and dark themes
  (at least 4.5:1 for text and 3:1 for focus indicators and control boundaries).
  Check explicit and system themes, keyboard-only operation, 360px and 14-inch
  laptop layouts (above the fold), 44px targets for coarse pointers, zero layout
  shift, and reduced motion. Use transitions with named properties and a
  reduced-motion override.
- Keep state at the smallest owner. Avoid effects for derived values, keep keys
  stable, and check expensive rendering and public bundle budgets when
  extracting or sharing UI.
