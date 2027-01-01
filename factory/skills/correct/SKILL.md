---
name: correct
description: Turn recurring Cozy Commons mistakes into architectural boundaries, actionable lint failures, or behavioral regression tests.
---

# Correct recurring mistakes

Find a real example of the mistake and trace how it reached production code.
Prefer the first enforcement layer that addresses the cause.

1. **Architecture.** Make the correct path the obvious import, runtime entry,
   or shared implementation. Eliminate duplicate state and style definitions
   where a single owner can serve all callers.
2. **Lint.** For invalid imports, composition, or build inputs, stop the change
   with a rule whose message names the replacement and where to put it. Run the
   rule against the original violation before fixing it.
3. **Test.** For behavior a lint cannot observe, reproduce it through the real
   entry point. Check that the test fails for the old behavior and passes for
   the fix.
4. **Docs.** Record the policy where contributors make the relevant decision.
   Use `AGENTS.md` for repository-wide guidance and the relevant skill or
   project docs for details.

Use `npm run lint --prefix frontend` and
`npm test --prefix frontend -- --run` for frontend enforcement,
`python3 -m unittest scripts/test_ci_selection.py` for selection, and
`npm test --prefix projects/chat` for Chat behavior. Include `npm run build:check
--prefix frontend` when a shared import could affect the public bundle.
