---
description: Split a goal into parts
argument-hint: "<goal>"
---
Split this goal into parts.

Read repository instructions and the code that the goal touches before you split it. Investigation cannot expand the goal.

Each part ships as one commit, after the parts before it, through a ship: plan, implement and review rounds. The campaign judges the whole branch once, at the end. Order the parts so that each one builds only on the parts before it, and make each one complete on its own: the repository checks pass after it.

Choose the size of the parts with the batch-size trade-off of Reinertsen (The Principles of Product Development Flow). Each part pays a fixed cost, a full ship, whatever its size. A larger part delays the review of its first line, and a late finding costs more when other parts build on it.

```
 cost
  │╲                         ╱  delay: late findings compound
  │ ╲                      ╱
  │  ╲    total          ╱
  │   ╲___         ____╱
  │       ‾‾‾‾‾‾‾‾‾
  │  fixed cost per part
  └──────────────────────────── part size
```

- A change that is only a version pin, a fixture or a rename is never a part of its own: it goes in the part that needs it.
- A removal or a rename goes in one part, with every place that names the removed or renamed thing.
- Split where an error would spread: a change that later parts build on, such as a protocol, a schema or a shared module, is its own part, first.
- Part 1 turns each invariant that the goal states in prose, such as a boundary, a "never" or a "stays", into a check that the repository runs, such as a test or a lint rule: every later part runs that check.
- Keep each part small enough for one implement and review session.

The number of parts is your choice. When the goal gives a number or a list of parts, take it as the scope, not as the cut.

Write each part for an agent that has not seen this session: a first line that names the change, then the contract, the protected behavior and the proof. Do not add parts that the goal does not need.

Give a `subject` for the whole goal: one line, a Conventional Commit subject, for example `feat: show background runs in Pi`. It names the branch of the campaign.

When `shipped`, `rundown` and `answer` are given, the shipped parts are already commits in the worktree, and a part failed after them. Give only the parts that complete the goal from there, and follow the answer.

$@
