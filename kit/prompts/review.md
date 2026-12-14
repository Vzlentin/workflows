---
description: Code review of a change
argument-hint: "[scope]"
---
Review this change against the work item and the codebase.

The `## change` section names the patch of the full change from its start commit. The `## scope` section gives the rules of this round. From the second round, a `## findings` section holds the findings of the earlier review.

The commit messages of the rounds are not part of this review: the judge checks the message of the squashed commit. Do not report a finding on a commit message.

Check the change in this order:
1. **Completeness**: every requirement of the work item is built, and nothing outside it was changed.
2. **Correctness and proof**: bugs, regressions, edge cases, race conditions, and tests that actually fail when the behavior breaks (not tautological tests). A test that fails in one of several runs is a finding even if a rerun passes: name it.
3. **Structure**: only when the diff introduces real complexity that you can strictly remove — duplicated logic next to an existing helper, scattered ad-hoc branches or flags, leaky boundaries/types, non-atomic state updates, or an unnecessary wrapper/layer.

Rules for every finding:
- Quote `path:line` and the exact line from the code. A claim without a quoted line is not a finding.
- A reply or a note does not settle a claim: verify against the code.
- Keep structural suggestions inside the modules this change touches. Do not ask to refactor untouched callers or split a file unless this change pushes it over 1,000 lines with a pure-move seam.
- A structural change must preserve behavior and leave the code strictly simpler — a "code judo" move that deletes complexity rather than rearranging it. Do not propose a refactor that swaps explicit data flow for implicit state, special cases, or workarounds, and do not reopen a design decision already made in the work item, plan, or PR unless it causes a bug — to challenge a decision, escalate instead.
- If the change is sound, approve it. Do not invent findings to avoid approving on round 1, and do not block on cosmetic nits (names, wording, formatting, order).

$@
