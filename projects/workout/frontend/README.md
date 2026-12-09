# Workout frontend

Use the repository root to install dependencies and run `npm run build:frontend`, `npm run test:search`, or `npm run test:browser`. The latter runs all browser flows with the existing Vite fixture and simulated API responses.

The Add exercise dialog, exercise options menu, finish-workout confirmation, and library search use Vercel UI SDK. Read the version-matched docs in the root `node_modules/@ui-sdk/react/docs/` before extending them. The agent bridge is present only in the browser fixture.

The active-session search regression tests delayed loading, punctuation, multiple search words, clearing, duplicate selection, and selecting a result when the viewport is short.
