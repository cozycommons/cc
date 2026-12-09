# Judge v1

`backend/courtside/judge.py`, version `judge-v1`. Fixed questions about one player, each answered by
one headless `claude -p` call that must return strict JSON. Owner-approved 2026-11-06. Answers are
**display only and unproven**: no forecast, lineup, autopilot, trade or publish path reads them.

## Question kinds

Each kind has one fixed question and a question type: `yes_no`, `choice` (from given options) or
`score` (a bounded number). Every answer is `answer`, `confidence` (0 to 1), `evidence` (one short
paraphrased sentence, at most 40 words) and `model`, plus the kind's own fields. Any missing, extra
or out-of-range field rejects the answer (`invalid_output`, never retried, never repaired). Evidence
that shares an 8-word run with the source note is replaced with "Paraphrase withheld".

| Kind | Question | Subjects | Extra fields |
| --- | --- | --- | --- |
| `garbage_time` | Were these minutes mostly garbage time? | player-games that [garbage-v1](minutes-trend.md#garbage-time) marks `ambiguous`, from games that tipped in the last 36 hours | none |
| `temporary_absence` | Does this describe a temporary absence or minutes restriction? | each distinct ESPN injury-feed note (short plus long comment) in the newest saved feed snapshot, with the player's pundit take reasons from the last 3 days; plain injuries are skipped (below) | `absence_kind` (paternity, personal, suspension, rest, minutes_limit, other), `start_date`, `expected_games`, `source` |

`garbage_time` context is box facts only: minutes by quarter, the team's margin at each quarter end,
final and largest margin, garbage and near-garbage minutes, starter flag and the player's prior five
box minutes. The feed note and pundit reasons stay private in the question row.

Plain injuries are not asked (2026-11-06): the first run found 74 of 93 notes were ordinary injuries. A
note whose feed type is a body part (`judge.BODY_PARTS`: knee, ankle, hamstring and so on) is skipped
unless it mentions a minutes limit or restriction. Illness, Personal, Rest, Suspension, Undisclosed, Not
Injury Related and a missing type are still asked.

## Calls and caps

The call reuses pundit extraction's invocation: no tools, no Chrome, no MCP, no setting sources, no
session persistence, an empty private run directory, `--json-schema`, and `--max-budget-usd` per call.
Each call reserves its allowance in one `BEGIN IMMEDIATE` transaction before running; a timeout or
missing cost keeps the whole reservation counted.

- Model: `claude-sonnet-5-5`. `JUDGE_MODEL_<KIND>=claude-opus-5-5` overrides one kind; no other
  model is accepted.
- Caps: $0.10 per call (`JUDGE_CALL_BUDGET_USD`), $10.00 per Pacific day (`JUDGE_DAILY_BUDGET_USD`),
  separate from the pundit cap. Two attempts per question; questions older than 48 hours are not asked.
- Cost shows in Settings → Pundit takes → Judge (`/api/pundits` carries `judge`), and in
  `courtside judge report`.

## Schedule

The pundit-watch job (`courtside pundits poll`, every 30 minutes 07:00–23:00 Pacific) runs the judge
after its polls; a judge failure is recorded in the poll result and never fails the poll.
`--detect-only` saves questions without model calls. `deploy/launchd/local.fantasy-lab-judge.plist`
is an optional standalone template; see [deploy/launchd/README.md](../deploy/launchd/README.md#judge).

```sh
.venv/bin/courtside judge run            # save questions, ask within the caps, settle scores
.venv/bin/courtside judge run --no-ask   # no model calls
.venv/bin/courtside judge report         # spend, scorecard, recent answers
```

## Storage

`judge_questions`, `judge_attempts`, `judge_answers` and `judge_scores` live in the main private
SQLite under `COURTSIDE_DATA_DIR`. All four are append-only (triggers reject UPDATE and DELETE); the
first answer per question wins. Nothing reaches publish.

## Prospective scoring

Each answer is scored once its outcome is known, from games that tipped by the scoring run, against a
formula-only baseline. The score is an error per answer (lower is better); the scorecard reports the
paired judge-minus-baseline gap with standard errors clustered by game day.

- `garbage_time`: after three later played games (or five later team games; void if none played),
  the outcome is `yes` when their mean minutes sit closer to this game's clean minutes (minutes
  minus garbage and near minutes) than to its full minutes. Error is 0 or 1. The baseline answers
  yes when garbage plus near minutes are at least 35% of the player's minutes. Brier is also kept.
- `temporary_absence`, yes answers only (no answers are `not_scored`): games missed in a row from
  the start date (the answer's, else the note date) over a window of the larger of the expected and
  baseline games plus one, at most 10. Error is |expected − missed|. The baseline is the team games
  before the feed's return date (no pair without one). `minutes_limit` instead scores whether the
  next played game ran under 80% of the prior five played games (baseline: no limit).

## Decision rule

A kind's scorecard marks `beats_baseline` with at least 30 scored answers and a 95% upper bound on
the gap below zero. That never promotes: answers stay display only until the owner names a consumer,
a version and every path it would reach. Its model calls start only from the CLI
(`tests/test_boundaries.py`); the server reads its report only. Fraud watch's
`borrowed_role` reads yes answers; autopilot sees them only through fraud watch's saved run, as
protection ([fraud-watch.md](fraud-watch.md#autopilot)).
