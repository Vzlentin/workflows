---
name: workflows
description: Use it when the user asks to ship, run a campaign, review, fix, judge or land a change, or asks about a workflows run, its status, its result, its worktree or its report.
---
# workflows

The `workflow` tool runs workflows. A run is headless and durable: its own sessions research, plan, implement, review
and judge. A run costs minutes and model calls.

## The rule

- Start a run, or resume one, only when the user asks for that run in his message. A contract or a goal file is not a
  go. To answer a question about workflows or about a run, read; do not start a run.
- Never plan, edit or commit in the run's worktree yourself while the run goes on. Never merge, push or delete its
  branch yourself: when the user asks to land it, run `land`.
- Call the tool once for each run. Do not poll it, and do not call it again while it follows the run.
- Use the `workflow` tool, not `workflows` through bash, to start or resume a run. If the tool is not available, stop
  and tell the user.

## Choose the workflow

| The user wants | Workflow | Input |
| --- | --- | --- |
| one change, from an idea, an issue or a file, on a new branch | `ship` | `item` |
| a larger goal as a series of commits on one branch | `campaign` | `goal` |
| one change implemented in one commit, with no review loop | `rpi` | `item` |
| a review of a change that exists, then fixes of what that review finds, in rounds | `thermoloop` | `change`, optional `item` |
| a score of a change that exists, with no edit | `judge` | `change`, optional `item` |
| a change (a branch, a PR number or the ID of an ended run) on `main`, after its CI passed | `land` | `change` |

This skill does not cover `implement` or workflow scripts.

## Write the work item or the goal

For work on a board item, start the run with `serves: "item:<id>"` and give no `item` or `goal`. Do not write a goal
file: the run reads the signed contracts of the parleys that shape the item, then the item text, from the host.

For other work, `item` and `goal` take a `.md` file or the text itself. Use the first kind that matches:

1. **A Markdown file**: a path to a `.md` file that exists. Give its absolute path as it is.
2. **A GitHub issue**: `#N`, `N` or an issue URL. Read it with `gh issue view <input> --json number,title,body`.
   Write the work item as `# <title>`, a blank line, the body, a blank line, then `Closes #<number>`.
3. **An idea**: any other text. Write a `# ` heading that names the change in at most 70 characters, a blank line,
   then the text as the user wrote it. Do not plan or expand it.

Write a new work item to `${XDG_STATE_HOME:-$HOME/.local/state}/workflows/items/<slug>.md`, where `<slug>` is a short
kebab-case name that no file there has. Then the user can run a stopped item again. When the input names nothing, such
as a `.md` path that does not exist or an issue that `gh` cannot find, stop and ask.

## Call the tool

Each arg becomes a flag of `workflows <name>`. Give only the args that the user asks for:

```js
{ name: "ship", serves?: "<label: item:<id> | parley:<slug>>", args: { item: "<absolute path of the work item>", rounds?: 3, base?: "main", branch?: "<name>", repo?: "<path or owner/name>" } }
{ name: "campaign", serves?: "<label: item:<id> | parley:<slug>>", args: { goal: "<absolute path of the goal>", rounds?: 3, base?: "main", branch?: "<name>", repo?: "<path or owner/name>" } }
{ name: "rpi", serves?: "<label: item:<id> | parley:<slug>>", args: { item: "<absolute path of the work item>", base?: "main", branch?: "<name>", repo?: "<path or owner/name>" } }
{ name: "thermoloop", serves?: "<label: item:<id> | parley:<slug>>", args: { change?: "<change>", item?: "<work item>", base?: "main", rounds?: 3, repo?: "<absolute path of a local repository>" } }
{ name: "judge", serves?: "<label: item:<id> | parley:<slug>>", args: { change?: "<change>", item?: "<work item>", base?: "main", repo?: "<absolute path of a local repository>" } }
{ name: "land", args: { change: "<branch, PR number or run ID>", wait?: 1800 } }
```

- `serves`: a label of the run, `item:<id>` or `parley:<slug>`, that the host checks. When the user names an item or a
  parley for the work, give its label; else leave it out. With `item:<id>` and no `item` or `goal`, the run takes the
  item's contracts and text as its input. The run does not start when the host refuses the label,
  such as an item that is done or dropped, or a parley that ended. `land` of a run ID reports the commit for the run,
  and the host closes the item of its label.
- `repo`: with `serves: "item:<id>"`, the item's repository gives the repository and `.workflows/`; otherwise, without
  `repo`, the run uses the Git repository of `cwd`. A local path uses that repository.
  Write the path in full, with no `~`: the tool does not expand it. For ship, campaign and rpi only, any other value,
  such as `owner/name`, is cloned with `gh` into the run directory. For thermoloop and judge, `repo` is the top
  level of a local repository, and the run works in its checkout.
- `base` defaults to `main`. `rounds` defaults to 3: it is the maximum number of review rounds.
- `change`, for thermoloop and judge: nothing for the current branch against `base`, a number for that pull request,
  `A..B` for a range, a branch name such as `change.branch` of a result, or a ref such as `HEAD~1`. A branch runs in
  the worktree that has it checked out, the current one included, else in a worktree of its own. Without `item`, the intent is the pull request, or else the
  commit messages of the change.
- thermoloop starts with a review, and fixes only what its own reviews find. It commits its fixes on the branch of the
  change. Known findings, for example from a judge, go to a change step first (such as a subagent), then thermoloop
  reviews the result. When the user asks for a review only, use judge.
- `background: true` starts the run and returns at once with `state: "running"` and `follow: "started"`. With
  `posts: true`, the outcome comes later as a message of the harness host in this conversation. Use it for a campaign, or when the user wants to go on with other work. Without it,
  the call waits until the run ends. When you read the end of your run with `resume`, `wait`, `show` or `stop`, its
  message does not come.

### Models

A run uses the Pi model and thinking level. `<repo>/.workflows/agents.json` and `~/.config/workflows/agents.json` set
them for each role name (`researcher`, `planner`, `implementer`, `reviewer`, `judge`) or for `"*"`, as
`{ "judge": { "model": "<provider>/<id>", "thinking": "high" } }`. The repo table wins over the user table.
For one run, `args.agents` wins over both tables: `"*=<provider>/<id>:high,judge=:low"` (`*` is every role; leave
out the model or the thinking level to keep it from the tables).
A resume reads the tables again and moves the sessions of the run to them, so to leave a failing model, edit a table
and resume.

## Read the outcome

The tool result has `runId` and `state`, the state of the run. A run that is `done` or `waiting` also has `result`,
`{ status?, code, score? }`, the status of the workflow, the exit code and the score of its last judge, if any, `value`, the whole result of the workflow, and
`report`, its report lines. Lead your report with the outcome.

| State | Meaning | What to tell the user |
| --- | --- | --- |
| `done` | The run ended with a result. `result.status` gives the outcome of the workflow, and `value` its fields. | See the next table. |
| `waiting` | The run asks a question. | See [A waiting run](#a-waiting-run). |
| `failed` | The run failed. `error` gives the reason, such as a Git hook or a model error after the retries. The text keeps at most 2000 bytes: a longer error keeps its first line and its end, with a line `[… <n> bytes cut; the command workflows log <runId> shows the run and its calls, and workflows log <runId> <call> prints the whole output of a call]`. | Quote the error, or the lines that `workflows log <runId>` prints. `workflows log <runId> <call>` prints the whole error of the failed call. `{ resume: "<runId>" }` continues the run. Do not resume it yourself. |
| `orphaned` | No host can run the task, such as a task of another version. `error` gives the reason. | Quote the reason. |
| `aborted` | `workflows stop` or a second Ctrl+C aborted the run. | `{ resume: "<runId>" }` continues it. |
| `running`, `follow: "started"` | A `background` call started the run. | With `posts: true`, the outcome comes as a message. |
| `running`, `follow: "detached"` | Esc detached the tool. The run goes on. | `{ resume: "<runId>" }` follows it again. |
| `running`, `follow: "host-stopped"` | The host stopped. The run continues when the host starts again. | `{ resume: "<runId>" }` follows it. |

A tool error before a run exists, such as bad usage, has no run ID. Quote the error.

The values of `result.status` for a `done` run. The fields that the table names, such as `findings`, are fields of
`value`. The value of each workflow has `change: { repository, branch }`: the main checkout of the repository and the
branch of the change. `result.code` is the exit code of the run, from the `meta.exit` of the workflow.

| Workflow | `result.status` | Give |
| --- | --- | --- |
| ship | `shipped` | The branch (`value.change.branch`, and the report line `branch <name>`), the rounds, the judge score and `value.findings`. The change is one squashed commit, and the judge judged that commit and its message. |
| ship | `rejected` | The judge rejected the squashed commit: at least one of its seven answers is FAIL. The commit and the branch stay. Give the branch and `value.findings`. |
| ship | `stopped` | The review rounds ended without SHIP. Give the worktree (the path at the end of the first report line), the round patches in the run directory, `value.handoff`, the handoff that the last round followed, and `value.findings`, the findings of the last review. |
| ship | `escalated` | The reviewer answered ESCALATE: a finding needs a decision of a person, or a change outside the work item. Give the worktree, `value.reason` (also the second report line), and `value.findings`, the findings of that review. Ask the user for the decision. |
| ship, rpi, thermoloop | `blocked` | A round changed nothing. Give the worktree (for ship, the path at the end of the first report line) and `value.reply`, the implementer's reason. |
| campaign | `done` | The branch, one line for each part with its commit and subject, and the score and findings of the last campaign judge (`result.score` and `value.findings`). After a first rejected campaign judge, the second report line gives that score, the status of the implement of its findings, and the thermoloop status and rounds (no thermoloop when the implement was blocked). |
| campaign | `rejected` | The campaign judge rejected the change again after the implement of its findings and the thermoloop on the whole change. The commits and the branch stay. Give the same lines as for `done`. |
| campaign | `stopped` | The user stopped the campaign at a part. Give the rundown when the result has one. |
| campaign | `waiting` | A part failed, and the campaign asks how to continue. See below. |
| rpi | `implemented` | The commit `value.head` and the branch. |
| thermoloop | `approved` | The reviewer answered SHIP. Give `value.rounds`, `value.change.branch` and the report line. `land` can land `value.change.branch`. |
| thermoloop | `stopped` | The rounds ended without SHIP. Give `value.handoff` and `value.findings`, the findings of the last review. |
| thermoloop | `escalated` | The reviewer answered ESCALATE. Give `value.reason` and `value.findings`, and ask the user for the decision. |
| judge | `judged` | All seven answers are PASS. Give `result.score`, 1, and `value.findings`. |
| judge | `rejected` | At least one answer is FAIL. Give `result.score`, the passing fraction of the seven answers, and `value.findings`. |
| land | `landed` | The CI passed on the branch and on `main`. `main` is at `value.head` locally and on `origin`, and the branch is swept: its worktree and its local branch are gone. Give the first report line, and each `check failed:` line. |
| land | `landed-red` | The branch is on `main`, but the CI of `main` failed or gave no result. Nothing is reverted. Give the first report line, which names the failed run. |
| land | `refused` | The report line `refused at step <n>: <reason>`. Before step 5, `main` is untouched. Give that line. |

Do not guess findings. A `stopped` or `escalated` result holds the findings of the last review in `value.findings`,
and `value.handoff` holds those of the round before. To read a whole review and its verdict:

1. `workflows log <runId>` gives the steps. The review rounds are the lines with the path `[ship/thermoloop]`.
   `workflows log <runId> <step>` gives the calls of one step, with the call name at the end of each line.
2. `workflows log <runId> <call>` of the last review `ask` gives its verdict and the line
   `conversation <id>: workflows attach <runId> --conversation <id>`.
3. That attach command opens the reviewer session, which holds the findings.

Use `--conversation <id>`. A plain `workflows attach <runId>` can open a later session, such as the commit message
session. `log` only reads.

### A waiting run

A run that waits for an answer has the state `waiting`, with its `question`. Show the question to the
user. A text longer than 2000 bytes is cut, and its cut line names `workflows log <runId>`, which shows the run and its calls, and `workflows log <runId> <call>`, which prints the whole question of the `input` call. When he answers, call `{ resume: "<runId>", answer: "<his answer>" }`. For a campaign, `stop`
ends it, and any other answer goes back to the split.

## Follow a run

- `{ resume: "<runId>" }` follows a run that goes on, or continues one that ended without a result. Add `background:
  true` to return at once. A background resume moves the run to this conversation: when `posts` is true, the outcome
  of the new task comes here as a message of the harness host.
- `workflows list` gives the runs of this host, newest first, with their state and result, such as `done, result
  shipped exit 0`. A run in the state `earlier-version` or `later-version` was saved by another version of
  workflows, and cannot resume. `workflows list --json` also gives the `question` of a waiting run, its `branch`,
  its `startedAt`, its `labels`, and the `item`, the `.md` file that the run was started with. `workflows show <runId>` gives the steps and the report of one run, and `workflows show <runId> --json` also gives its `agent`, the conversation and
  the host that `harness attach` opens, and `stepNames`, the name that `workflows log <runId> <step>` takes for
  each line of `steps`. `workflows log <runId>` gives a flat log: each line has its time and the path of its run, such as
  `[ship/rpi]`, then the start or the end of a run, a step with its call count and size, or a call that failed or
  still runs. `workflows log <runId> <step>` gives the calls of one step with their exit codes
  and sizes, `workflows log <runId> <call>` the full output of one call, and `--follow` follows the run. Read the calls
  and the output of a run with `log`. These commands only read; run them with bash.
- The worktree of a local repository is `<parent>/.worktrees/<repository folder>/<runId>`, next to the repository.
  The branch is `<workflow>/<runId>` until a shipped run renames it from its commit subject.
- The run directory is `${XDG_STATE_HOME:-$HOME/.local/state}/workflows/runs/<runId>`. It holds the patches of each
  review, `round-<n>.patch`, and for a campaign `item-<n>/`.
- `land` sweeps the branch that it lands. After a run's branch is merged or fast-forwarded onto `origin/main` in another
  way, run `workflows sweep --yes` (or
  `workflows sweep <branch>|<runId>... --yes` for a branch that went into another pull request or that you drop) to
  remove the worktree that has the branch and the local branch. A run ID gives the branch of the run, also of a
  thermoloop that reviewed the branch in a child run. A run ID sweeps in the repository that the run recorded, from
  any directory of the host. A branch name needs a current directory in its repository. The sweep writes `landed` or `dropped` to the `swept` file of the
  run directory of each run of the branch, and `list --json` and `show --json` give it as `swept`.

## /skill:workflows

With `/skill:workflows <workflow> <input>`, Pi adds the text after the command at the end of this skill. The first
word is the workflow, and the rest is its input: the work item for ship and rpi, the goal for campaign, the change for
thermoloop and judge, and the branch, PR number or run ID for land. Flags such as `--rounds 2` or `--base develop` become the args of the same name. The user asked
for the run, so start it. When the first word is not one of the six workflows, the whole text is the work item of
`ship`.
