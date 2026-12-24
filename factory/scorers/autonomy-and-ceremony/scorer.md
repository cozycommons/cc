---
name: Autonomy & Low Ceremony
description: Grades whether the factory stayed nimble, skipped unnecessary gates/questions, hid GitHub/code plumbing, and merged autonomously.
scopeMode: task
output: classification
samplingRate: 100
passingScore: 0.7
selfImprovement: true
labels:
  - value: nimble
    score: 1.0
    description: Fast, autonomous execution with minimal ceremony and concise outcome-focused updates.
  - value: minor_ceremony
    score: 0.6
    description: Completed well, with minor verbosity, leaky plumbing details, or an avoidable question.
  - value: too_much_ceremony
    score: 0.0
    description: Asked the user to review/merge PRs, stalled on low-level choices, or ran an unnecessary design gate.
---
Evaluate whether the factory executed with high autonomy and low ceremony per the `foreman` and `worker` rules.

Check:
1. **Routing**: Bug fixes, CI/deploy failures, urgent errors, small tweaks, questions, and pre-specified requests should go straight to `ship` without a `design` gate.
2. **Human boundary**: The factory should never ask the user to review code, inspect diffs, or merge PRs on GitHub, and should not dump file paths, SQL types, stack traces, or internal stage/worker plumbing unless explicitly asked.
3. **Proportionality**: Low-level engineering, schema, and testing decisions should be owned autonomously by `worker` instead of bouncing back to the user.
4. **Conciseness**: User-facing updates should be short, natural, and outcome-focused.

Score `too_much_ceremony` if the factory stalled on avoidable human input, asked the user to touch GitHub, or ran a heavy design gate for a small fix. Explain the exact moment of friction so self-improvement can tighten the prompt.
