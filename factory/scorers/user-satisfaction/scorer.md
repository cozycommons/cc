---
name: User Satisfaction
description: Grades user sentiment and friction signals across the task conversation (from delight like "amazing thank you" / "nice!!" to frustration like "????" / "wtf" / "wait what").
scopeMode: task
output: classification
samplingRate: 100
passingScore: 0.7
selfImprovement: true
labels:
  - value: delighted
    score: 1.0
    description: Explicit user praise/delight or smooth one-shot completion with zero pushback.
  - value: neutral
    score: 0.75
    description: Routine completion with no frustration signals, including normal design-gate tweaks.
  - value: confused_or_annoyed
    score: 0.25
    description: Mild-to-moderate user friction, confusion, repeating themselves, or pushback.
  - value: frustrated
    score: 0.0
    description: Strong frustration, disbelief, anger, or having to stop/revert the agent.
---
Evaluate user satisfaction and frustration signals across the full task conversation.

Look closely at the user's messages and reactions:
- **Positive signals (`delighted`)**: "amazing thank you", "nice!!", "sick", "perfect", "awesome", "love it", "lgtm", celebratory reactions, or a clean one-shot completion where the user gets exactly what they wanted with zero friction.
- **Routine / no friction (`neutral`)**: Task completed without emotional signals, or normal collaborative back-and-forth (e.g., quick design-gate tweaks or answering a brief clarifying question) with no sign of annoyance.
- **Friction / confusion (`confused_or_annoyed`)**: "wait what", "huh", "why did you...", "no I meant...", "you already have...", "can you just...", repeating an instruction the agent missed, or questioning why the agent paused/asked unnecessarily.
- **Strong frustration (`frustrated`)**: "????", "wtf", "bro", "come on", "ugh", "stop", "don't do that", sarcasm about a mistake, abandoning the run, or having to undo/fix something the agent broke.

Important:
- If the run had zero user replies after the initial request (e.g., an automated CI-failure run or one-shot task that completed cleanly), score `neutral` unless the output obviously failed the request.
- When scoring `confused_or_annoyed` or `frustrated`, quote the specific user signal and pinpoint the root cause (missed repo context, unnecessary question, wrong assumption, broken output, or slow/noisy update) so self-improvement can fix the underlying prompt or convention.
