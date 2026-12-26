---
name: cozy-wabi-design
description: Design, implement, and review Cozy Commons interfaces using Cozy Wabi, the shared shadcn visual components, and UI SDK behavior.
user-invocable: false
---

# Cozy Wabi design

Start with the route, the user's task, and the patterns already on that surface.
Order content around what people need to read or do first, keep main content
above the fold on a 14-inch laptop, and carry that hierarchy through to a 360px
viewport. Apply every shared improvement across all sibling pages. See also the
[Crowdset copy guidance](../../../docs/crowdset/DESIGN.md).

## Choose the style

- **New apps and pages use Quiet:** add `commons-quiet` beside `commons-theme`
  and import [quiet.css](../../../packages/design-system/cozy-wabi/quiet.css)
  after `commons-theme.css`. `npm run cozy:create` sets this up. Quiet uses
  near-neutral surfaces, one sans font (Geist), 12px corners, one soft card
  shadow, and green for interaction. Separate content with space and surface
  shifts, and let the content bring the color.
- **Existing apps keep Cozy Wabi** (`commons-theme` alone). Do not restyle one as
  a side effect of other work. Move a whole app to Quiet in its own PR.
- Everything below applies to both, except the paper colors and the Georgia,
  Trebuchet MS and Courier New fonts, which are Cozy Wabi only.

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
- Use the warm paper-to-espresso neutral scale and Moss as the single brand and
  interaction color family. Use color only for meaning (other earthy pigments
  for charts and artwork, red for destructive actions and errors). Read the
  [Cozy Wabi tokens](../../../packages/design-system/cozy-wabi/tokens.css) and
  use semantic role colors from
  [commons-theme.css](../../../projects/commons/web/src/design/commons-theme.css).
- In light mode use `--paper-light` for the canvas, `--paper-bright` for raised
  cards, popovers and sidebars, `--paper` for recessed, muted and secondary
  fills, and `--paper-deep` for tracks and rules.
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
- Use Georgia for headings and Trebuchet MS for interface copy, dropdowns, and
  menu options. Use Courier New (monospace) only for literal machine text (code,
  commands, IDs) and the existing button and badge themes. Start at 16px with
  1.55 body leading and a 1.25 scale ratio, 1.1 display and 1.18 heading
  leading, balanced headings, and tabular numbers for changing or comparable
  values. Keep uppercase tracking at `0.08em` where uppercase badges or display
  labels are used.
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

- Every page shows the shared account control (`<SiteHeader>`, `<AccountMenu>` in a
  custom header, or `<ArcadeAccount>` in arcade pages). Never write a custom header
  sign-in/sign-out button; build return URLs with `returnHere()` from
  `src/auth/googleSignIn.js`. `accountCoverage.test.js` enforces this; document real
  exceptions there.
- Register page agent tools with `registerPageAgent()` (`src/components/ui/agent.js`)
  and custom WebMCP tools with `useWebMCP` (`use-webmcp-tool`). Mark sensitive fields
  `data-agent-secret` and destructive confirmations `data-agent-confirm`.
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
- Use solid Moss focus rings and meet WCAG AA contrast in light and dark themes
  (at least 4.5:1 for text and 3:1 for focus indicators and control boundaries).
  Check explicit and system themes, keyboard-only operation, 360px and 14-inch
  laptop layouts (above the fold), 44px targets for coarse pointers, zero layout
  shift, and reduced motion. Use transitions with named properties and a
  reduced-motion override.
- Keep state at the smallest owner. Avoid effects for derived values, keep keys
  stable, and check expensive rendering and public bundle budgets when
  extracting or sharing UI.
