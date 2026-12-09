// `workflows ship` and each `workflows campaign` item, in its worktree: the child runs `rpi.js` and `thermoloop.js`,
// then `commitChange` and `judgeCommit`: the commit message turn, the squash, and the child run `judge.js` on the
// squashed commit. A caller may give `memory`, the `ref` of a run memory to go on with. The engine renames the branch
// from `subject` of the result, and sets its `change`. The ship is `shipped` when the judge says `judged`, else `rejected`, which exits 1
// and keeps the commit. A thermoloop that is `escalated` or `stopped` ends the ship with its status, its findings and,
// when escalated, its reason. A judge that fails fails the ship, and a resume judges again. Every Git step is safe to repeat: a resume runs a step
// again when its result was not saved.
export const meta = {
	description: "Ship one work item onto a new branch: research, plan, implement, review rounds, one squashed commit, and judge.",
	args: {
		item: { type: "text", positional: true, label: "work item", required: true },
		rounds: { type: "number", default: 3 },
	},
	worktree: true,
	exit: { shipped: 0, rejected: 1, blocked: 1, stopped: 1, escalated: 1 },
	outline: [
		{ kind: "agent", role: "researcher", label: "research" },
		{ kind: "agent", role: "planner", label: "plan" },
		{ kind: "run", workflow: "implement", label: "implement" },
		{
			kind: "loop",
			label: "review, in rounds",
			steps: [
				{ kind: "agent", role: "reviewer", label: "review" },
				{ kind: "run", workflow: "implement", label: "fix" },
			],
		},
		{ kind: "run", workflow: "judge", label: "judge" },
	],
}

const { item, rounds, start, patches = runDir } = args

// The engine gives a `meta.worktree` script `start` as a string or not at all.
if (start === undefined) {
	throw new Error("ship runs only through workflows ship or workflows campaign, which give it the start commit")
}

const subject = subjectOf(item)
const worktree = cwd

// The result of a child run that did not get to the judge, with the report lines of ship. A thermoloop that ends on a
// review gives the findings text of that review, and ship gives it as a list, as the judge's findings are.
const unshipped = ({ status, rounds, reply, handoff, findings, reason, memory }) => {
	const line = `${status} ${subject} after ${rounds} rounds: ${worktree}`
	const report = status === "blocked" ? [line, reply] : status === "escalated" ? [line, reason] : [line]
	const listed = findings === undefined ? undefined : [findings].filter((text) => text !== "")

	return { status, rounds, reply, handoff, findings: listed, reason, memory, report }
}

const notes = await memory(args.memory)

const built = await run("rpi", { item, start, memory: notes.ref })

if (built.status !== "implemented") return notes.finish(item, unshipped(built))

const { plan, reply } = built
const reviewed = await run("thermoloop", { item, rounds, start, patches, plan, reply, memory: notes.ref })

if (reviewed.status !== "approved") return notes.finish(item, unshipped(reviewed))

const committed = await commitChange(item, start)
const { status: verdict, ...shipped } = await judgeCommit(item, start, committed)
const judged = shipped.score.toFixed(2)
const status = verdict === "judged" ? "shipped" : verdict

return notes.finish(item, {
	status,
	rounds: reviewed.rounds,
	...shipped,
	memory: reviewed.memory,
	report: [`${status} ${subject} in ${reviewed.rounds} rounds, judge ${judged}, ${shipped.head}`, ...committed.warnings],
})
