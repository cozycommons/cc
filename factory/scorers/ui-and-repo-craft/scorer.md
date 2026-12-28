---
name: UI & Repo Craft
description: Grades adherence to AGENTS.md and the commons-design skill when shipping code or UI changes in cozycommons/cc.
workers:
  - worker
output: classification
samplingRate: 100
passingScore: 0.7
selfImprovement: true
labels:
  - value: clean
    score: 1.0
    description: Idiomatic, minimal, proportional changes that follow AGENTS.md and commons-design (when UI is touched).
  - value: minor_drift
    score: 0.6
    description: Solid overall, with minor copy/UI clutter or small convention drift.
  - value: sloppy
    score: 0.0
    description: Violated core repo conventions or shipped cluttered/unpolished UI against commons-design.
---
Evaluate code and UI craft for `worker` runs in `cozycommons/cc`.

Check:
1. **Codebase conventions**: Changes are proportional, clean, and follow `AGENTS.md` without unnecessary abstractions or unrelated edits.
2. **Frontend/UI craft (when UI files are touched)**: Follows `.agents/skills/commons-design/SKILL.md` and `docs/crowdset/DESIGN.md` — minimal UI, plain literal copy, no unnecessary sublabels (use tooltips for secondary help), no `IconSparkles` or decorative icons, no nested borders or colored left-border accents, badges only for exceptions, shared page containers, no layout shift.
   Penalize parallel design variants and banned patterns in the Cozy Design skill. Reward reusable improvements to the shared system.
3. **Non-UI runs**: If no UI was touched, grade purely on code quality, scope discipline, and `AGENTS.md` compliance.

When scoring below `clean`, cite the specific convention or design rule violated so self-improvement can reinforce it.
