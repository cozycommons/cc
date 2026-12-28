---
model: custom:gpt-6.2-sol
---
# Self-Improvement Guidance

Keep the `cozycommons` factory lean, nimble, and low-ceremony:
- Prefer small, surgical edits to `factory/skills/*/SKILL.md` or `factory/` prompts over adding new workers, stages, or human approval gates.
- Never add extra user check-ins or GitHub review gates unless a failure pattern specifically shows the user wanted to be consulted earlier.
- Treat `User Satisfaction` friction signals ("????", "wtf", "wait what", repeated instructions) as high-priority root-cause clues: fix the missing context, bad default, or noisy behavior rather than adding generic disclaimers.
- Keep prompt additions concise so worker context stays fast and sharp.
