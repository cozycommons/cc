# Cozy Commons design system

Cozy Wabi is the chosen visual direction for Cozy Commons. Its warm washi
paper, iron glaze, editorial serif, and ledger-like labels now power the React
home page at `/` and the living component library at `/design`.

The `cozy-wabi/` folder remains the source reference for the shared tokens and
CSS artwork. The Clay and Skeuo folders are retained as historical explorations;
the comparison board is no longer part of the deployed app.

## Styles

New apps use **Quiet**: `class="commons-theme commons-quiet"` with
`cozy-wabi/quiet.css` imported after `commons-theme.css`. It overrides the shared
tokens, so the same components work in both styles. Existing apps keep Cozy Wabi
with `commons-theme` alone. Compare the two at `/design`. Geist is bundled under
its [OFL license](cozy-wabi/geist-LICENSE.txt).

## Preview

To inspect the original static Wabi reference locally:

```sh
cd packages/design-system/cozy-wabi
python3 -m http.server 4173 --bind 127.0.0.1
```

Then open <http://127.0.0.1:4173/index.html>. The production React app imports
the Wabi styles directly and adds the local interactions in React.

## Component libraries

The React component library lives in `projects/commons/web/src/components/ui/` and is
showcased at `/design` (`projects/commons/web/src/design/DesignIndex.jsx`):

- **Theme & tokens:** `packages/design-system/cozy-wabi/tokens.css` defines the Cozy Wabi
  palette (`--paper`, `--paper-light`, `--ink`, `--espresso`, `--moss-dark`,
  `--clay`, `--walnut`, `--amber`, `--butter`, `--blue-dusk`), radii, and
  shadows. `projects/commons/web/src/design/commons-theme.css` maps those tokens onto shadcn
  semantic roles under `.commons-theme` (supporting both light and dark modes).
- **Primitives:** Shared components in `projects/commons/web/src/components/ui/` combine
  shadcn Tailwind/CVA styling with `@ui-sdk/react` behaviors (`Button`, `Input`,
  `Textarea`, `Field`, `Select`, `Checkbox`, `Switch`, `RadioGroup`, `Tabs`,
  `SegmentedControl`, `Toggle`, `Dialog`, `AlertDialog`, `Collapsible`,
  `ToastViewport`, `Card`, `Badge`, `Skeleton`).
- **Agent-ready & WebMCP:** `registerPageAgent()` (`projects/commons/web/src/components/ui/agent.js`)
  exposes `snapshot`, `query`, and `act` via `@ui-sdk/react/agent`, while domain
  tools are registered with `useWebMCP` (`use-webmcp-tool`). Mark personal fields
  with `data-agent-secret` and destructive confirmations with
  `data-agent-confirm`.

The `cozy-wabi/` folder retains `components.html`, `components.css`, and
`components.js` as a static reference alongside the React library.

The Dice links retain `/dice` for eventual app integration. The standalone static
preview server does not host that app route. Room activity and sample records
are illustrative, not connected to live data.
