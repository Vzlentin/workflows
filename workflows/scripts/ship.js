// `workflows ship` and each `workflows campaign` item, in its worktree: the child runs `rpi.js` and `thermoloop.js`,
// then the squash of the change with the commit message of the first implement round, and `judgeCommit`, the child run
// `judge.js` on the squashed commit. With `direct`, ship runs `implement.js` with the item as the plan in place of `rpi.js`, so there is
// no research and no plan turn. With `judge: false`, ship does not run `judgeCommit`, and the ship is `shipped` after
// the commit. A caller may give `memory`, the `ref` of a run memory to go on with. The engine renames the branch
// from `subject` of the result, and sets its `change`. The ship is `shipped` when the judge says `judged`, else `rejected`, which exits 1
// and keeps the commit. A thermoloop that is `escalated` or `stopped` ends the ship with its status, its findings and,
// when escalated, its reason. A judge that fails fails the ship, and a resume judges again. Every Git step is safe to repeat: a resume runs a step
// again when its result was not saved.
export const meta = {
	description: "Ship one work item onto a new branch: research and plan (not with direct), implement, review rounds, one squashed commit, and judge (not with judge false).",
	args: {
		item: { type: "text", positional: true, label: "work item", required: true },
		rounds: { type: "number", default: 3 },
		direct: { type: "boolean", default: false },
		judge: { type: "boolean", default: true },
	},
	worktree: true,
	exit: { shipped: 0, rejected: 1, blocked: 1, stopped: 1, escalated: 1 },
	outline: [
		{ kind: "agent", role: "researcher", label: "if not direct: research" },
		{ kind: "agent", role: "planner", label: "if not direct: plan" },
		{ kind: "run", workflow: "implement", label: "implement" },
		{
			kind: "loop",
			label: "review, in rounds",
			steps: [
				{ kind: "agent", role: "reviewer", label: "review" },
				{ kind: "run", workflow: "implement", label: "fix" },
			],
		},
		{ kind: "run", workflow: "judge", label: "if judge: judge" },
	],
}

const { item, rounds, direct, judge, start, patches = runDir } = args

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

// One implement round with the item as the plan, in the form of an rpi result with no plan, so the thermoloop uses only
// the item: a blocked implement gets the rounds and the handoff that a blocked rpi gives.
async function implementItem() {
	phase("implement")

	const { status, message, reply, memory: lines } = await run("implement", {
		plan: item,
		item,
		round: 1,
		start,
		memory: notes.ref,
	})

	return status === "implemented"
		? { status, message, plan: "", reply }
		: { status, rounds: 1, reply, handoff: item, memory: lines }
}

const built = direct ? await implementItem() : await run("rpi", { item, start, memory: notes.ref })

if (built.status !== "implemented") return notes.finish(item, unshipped(built))

const { message, plan, reply } = built
const reviewed = await run("thermoloop", { item, rounds, start, patches, plan, reply, memory: notes.ref })

if (reviewed.status !== "approved") return notes.finish(item, unshipped(reviewed))

// The first round wrote the message of the whole item: the later rounds only fix review findings.
const squashed = subjectOf(message)
const committed = { head: await squash(start, message, squashed), subject: squashed }

if (!judge) {
	return notes.finish(item, {
		status: "shipped",
		rounds: reviewed.rounds,
		head: committed.head,
		subject: committed.subject,
		memory: reviewed.memory,
		report: [`shipped ${subject} in ${reviewed.rounds} rounds, ${committed.head}`],
	})
}

const { status: verdict, ...shipped } = await judgeCommit(item, start, committed)
const judged = shipped.score.toFixed(2)
const status = verdict === "judged" ? "shipped" : verdict

return notes.finish(item, {
	status,
	rounds: reviewed.rounds,
	...shipped,
	memory: reviewed.memory,
	report: [`${status} ${subject} in ${reviewed.rounds} rounds, judge ${judged}, ${shipped.head}`],
})
