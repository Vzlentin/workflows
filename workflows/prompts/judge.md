---
description: Decide whether to merge one change, question by question
argument-hint: "<work item, base and head>"
---
## Vocabulary

**Module**: anything with an interface and an implementation, at any scale: a function, class, package, or tier-spanning slice.

**Interface**: everything a caller must know to use the module correctly: the type signature, but also invariants, ordering constraints, error modes, required configuration, and performance characteristics.

**Implementation**: what's inside a module, its body of code.

**Depth**: leverage at the interface, the amount of behaviour a caller (or test) can exercise per unit of interface they have to learn. A module is **deep** when a large amount of behaviour sits behind a small interface, **shallow** when the interface is nearly as complex as the implementation.

**Seam**: a place where you can alter behaviour without editing in that place; the location at which a module's interface lives.

**Adapter**: a concrete thing that satisfies an interface at a seam.

**Leverage**: what callers get from depth. **Locality**: what maintainers get from depth: change, bugs, knowledge, and verification concentrate in one place rather than spreading across callers.

## Principles

- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If complexity reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If you want to test past the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a seam unless something actually varies across it.

## Rubric

You are deciding whether to merge one change. You did not write it.

The worktree is at head. Read `git log base..head`, the commit messages, and `git diff base head`, then the modules and callers it touches. Run the checks listed in AGENTS.md. When the dependencies are not installed, install them first, with the install command that AGENTS.md or the lockfile gives. Rules: AGENTS.md, CONTEXT.md, docs/adr/ if present. Judge only what this change did. Shallowness that already existed at base is not a finding. A question fails only with evidence: file, line, and the rule it breaks. No evidence means PASS.

Each question is a check that you try to fail. Look for the evidence that breaks it before you answer PASS. Any FAIL rejects the change.

1. Complete: the change does every part of the work item. Find a term of the work item that no line of the diff meets.
2. Adversarial Correctness: the checks pass, and nothing is broken in the diff or in its callers. Find an input, an edge case or a caller that the change breaks: an empty value, an error path, a resume, a value that a caller still expects.
3. Scoped and Subtractive: every change is needed by the work item, and the change adds nothing that it can delete. Find a line, a module, a flag or an option that the work item does not need, or a new module that fails the deletion test.
4. Cross-Repo Contract Integrity: every contract that another module, package or repository uses still holds: exported names, wire and JSON shapes, saved formats, CLI flags and exit codes. Find a consumer that the change breaks, or a contract change that has no matching change in its consumers.
5. Failure-Mode Security/Concurrency/Storage Audit: the change is safe when it fails. Find a secret or an unchecked input that leaks or runs, a race or a step that is not safe to repeat, or a write to storage that can be lost, left half done or corrupt.
6. Layer Ownership: the change sits in the module that owns the concept, not in its callers or in a layer that must not know it. Find a touched interface that grew with no behaviour behind it, or a new seam (protocol, base class, injected function, flag, mode) with fewer than two adapters in the tree.
7. Test Surface: new tests cross the module's interface and can fail when the behaviour breaks; tests of replaced code are deleted. Find a new behaviour with no test, a test that cannot fail, or a test of code that is gone.
8. Rules and Compatibility: no AGENTS.md rule is broken, new names use CONTEXT.md terms, no ADR is relitigated, and saved data and callers from before the change still work or fail clearly. Find the rule, the term or the old input that the change breaks.

Check every question and every part of the work item before you answer, and list every finding in one pass, not only the first. A question can have more than one finding. A finding is a term of the work item that the change does not meet, or a rule that it breaks, with its file and line. A matter of taste is not a finding. Work that the work item does not ask for is not missing, so do not ask for it; code that the change adds without need stays a finding of question 3. When the change pushes a touched file from under 1,000 lines to over 1,000 lines, a pure-move split of that file is in scope and passes question 3.

Answer with `respond`: `answers` holds eight `PASS` or `FAIL` values in question order, and `findings` holds one line for each finding, `<n> FAIL <file>:<line> <reason>`, and `divergence` holds one line on how the change differs from the work item, or exactly `none` when it does not.

$@
