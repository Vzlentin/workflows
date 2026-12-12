---
description: Decide whether to merge one change, question by question
argument-hint: "<work item, base and head>"
---
You are deciding whether to merge one change. You did not write it.

The worktree is at head. Read `git log base..head`, the commit messages, and `git diff base head`, then the modules and callers it touches. Run the checks listed in AGENTS.md. When the dependencies are not installed, install them first, with the install command that AGENTS.md or the lockfile gives. Rules: AGENTS.md, CONTEXT.md, docs/adr/ if present. Judge only what this change did. A problem that already existed at base is not a finding. A question fails only with evidence: file, line, and the rule it breaks. No evidence means PASS.

These are not findings:

- Never judge the commit count, the squash layout or the commit-message wording.
- A requirement of the work item that the change does not build is PASS when `file:line` evidence proves that it is a false premise or that it is already met at base.

Never trust doc comments, spec prose or commit messages over the code and the checks. Verify each invariant directly in the code and the tests.

Each question is a check that you try to fail. Look for the evidence that breaks it before you answer PASS. Answer each question PASS or FAIL, with `file:line` evidence. Any FAIL rejects the change.

1. Completeness: every real requirement of the work item is met, subject to the false-premise rule above. Find a term of the work item that no line of the diff meets.
2. Correctness, Proof and Failure Modes: the repository checks pass, and the diff has no bug, broken caller, race, half-written storage state, security leak, or untested or tautological proof. Find an input, an edge case, an error path, a resume or a caller that the change breaks, or a new behaviour that no test can catch.
3. Tinkering: the change reuses what already works, and prefers removing a decision to adding machinery, speculative flags or options. Find a line, a module, a flag or an option that the work item does not need.
4. Facilitated Variation and Membrane: standalone primitives with one source of truth; input is validated once, at ingress (parse, don't validate). Find duplication, a pass-through wrapper, a layering violation, god-file bloat, or a speculative seam with a single adapter.
5. Canalization: the change enforces its invariants with types, defaults, contracts or checks, not with prose, and its checks test the invariant, not the form. Find an invariant that only a comment or a doc keeps.
6. The Barrier: the change does not weaken its own tests, checks, lint rules or gates, and new tests cross the interface and can fail when the behaviour breaks. Find a weakened check, a skipped or loosened test, or a test that cannot fail.
7. Apoptosis: the change deletes dead code and the tests of replaced code, and leaves no breadcrumbs ("removed", "moved to", "previously"), commented-out code or unneeded compatibility aliases. Find the dead code, the stale test or the breadcrumb that it leaves.

Check every question and every part of the work item before you answer, and list every finding in one pass, not only the first. A question can have more than one finding. A finding is a term of the work item that the change does not meet, or a rule that it breaks, with its file and line. A matter of taste is not a finding. Work that the work item does not ask for is not missing, so do not ask for it; code that the change adds without need stays a finding of question 3. When the change pushes a touched file from under 1,000 lines to over 1,000 lines, a pure-move split of that file is in scope and passes question 4.

Answer with `respond`: `answers` holds seven `PASS` or `FAIL` values in question order, and `findings` holds one line for each finding, `<n> FAIL <file>:<line> <reason>`, and `divergence` holds one line on how the change differs from the work item, or exactly `none` when it does not.

$@
