---
name: no-comments
description: Audit a scoped diff for unnecessary comments and unsafe suppressions with a fresh reviewer, fix accepted findings, and offer ways to enforce stated constraints.
---

# No comments

Give a fresh reviewer the first pass. Verify the findings before editing.

## Scope

Use the caller's files or diff. Otherwise review the current changes since the merge base with the base branch (default `main`), including staged and unstaged changes. Include new files that are part of the task.

## Workflow

1. Start a dedicated, fresh reviewer using your host's subagent or delegation mechanism and the prompt in [Comment Sicko](references/comment-sicko.md). Supply the scoped files or diff and the base reference. Give the reviewer read-only access and fresh context. Share the raw artifacts and scope without the author's analysis, conclusions, or proposed fixes. If independent delegation is unavailable, state that the review remains open.
2. Check the report against the scoped code. Reject out-of-scope findings, proposed application-code edits, deletions covered by a proven exception, incorrect `MUST KILL` reasons, and flags that treat intentionally kept code as guilty. Verify any missed JS/TS or Python suppressions. Suppressions of correctness or safety checks remain `MUST KILL` findings. For thin `IMPORTANT` or `do not remove` claims, trace the symbol and use `git log -S`, `git blame`, or PR history as needed. Retain a disputed comment only with evidence for an exact exception. Keep reshape flags actionable when the surprise comes from code we own. When a report fails review, ask one fresh reviewer to rerun it with the failure described. If the second report also fails, report the audit as incomplete and list the open work.
3. Apply accepted comment deletions and simple fixes within scope. Delete a dead path, drop a needless parameter, or use the real API where that resolves the finding. For fixes that require a new shape, sketch the module boundaries, type shapes, or API for the accepted findings together before editing.
4. Implement the smallest root-cause fix in scope and remove its named workarounds. When the root cause is outside the scope, apply the smallest sound in-scope fix and report what remains. Resolve the cause directly and avoid adding guards that merely mask the symptom.
5. For constraints such as `do not remove`, `do not change wording`, or `talk to X before changing`, retain proven keep-list exceptions. For the others, offer the cheapest in-scope enforcement through a type, runtime check, test, or CI lint. Wait for approval before adding enforcement. Unattended runs and evaluations require caller pre-approval. With approval, encode the constraint, then delete the comment. Otherwise delete the comment, report the constraint as unenforced, and outline any out-of-scope work.
6. Report the deletion count, comments retained or restored on evidence, review reruns, any design sketch, fixes, proposed or implemented enforcement, and remaining work.
