---
name: blast-radius
description: Trace what a Cozy Commons change could break across project and runtime boundaries. Run the real code to prove the dependency or behavior the change relies on.
---

# Blast radius

Start from the proposed change. Name the failure another caller could observe.
Trace actual imports, deployment inputs, and CI selection. Pick the riskiest
assumption and use the cheapest check that exercises the real boundary.

- For shared browser changes, follow the imports from
  `frontend/src/components/ui/` and `frontend/src/lib/` into the public Vite
  entry and Chat's separate build. Check Tailwind sources and theme imports in
  both entries. Run the public bundle budget and the Chat build.
- For Chat deployment, read `projects/chat/Dockerfile` and `scripts/ci-selection.py`.
  Verify the image copies every new build input and CI selects Chat when those
  inputs change. Run `python3 -m unittest scripts/test_ci_selection.py`. Build
  the Chat image and inspect the deployed assets when the risk is in packaging.
- For data changes, trace read and write callers, grants, existing rows, and
  rollback or retry behavior. Read `docs/security.md` before touching covered
  code. Preserve historical `backend/commons/migrations/` and test the schema
  contract against the loopback stack.
- For deployment or scripts, trace the real entry point, its build context,
  environment, and failure handling. Keep shared shell scripts compatible with
  Bash 3.2 and verify behavior on the supported paths.

Report who is affected, what command exercised the boundary, and any assumption
still unverified. A passing check should distinguish the intended behavior from
the failure you identified.
