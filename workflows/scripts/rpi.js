// The research, the plan and the implement of one work item, committed on its branch with the commit message that the
// implementer writes, which the result gives as `message`. `ship.js` runs it before the review loop of `thermoloop.js`,
// and a caller may give `memory`, the `ref` of a run memory to go on with. Without it, the run ends with the lessons of
// its own memory. Every Git step is safe to repeat: a resume runs a step again when its result was not saved.
export const meta = {
	description: "Research, plan and implement one work item, and commit it on a new branch.",
	args: {
		item: { type: "text", positional: true, label: "work item", required: true },
	},
	worktree: true,
	exit: { implemented: 0, blocked: 1 },
	outline: [
		{ kind: "agent", role: "researcher", label: "research" },
		{ kind: "agent", role: "planner", label: "plan" },
		{ kind: "run", workflow: "implement", label: "implement" },
	],
}

const { item, start } = args

// The engine gives a `meta.worktree` script `start` as a string or not at all.
if (start === undefined) throw new Error("rpi runs only through workflows rpi or another script, which give it the start commit")

const subject = subjectOf(item)
const notes = await memory(args.memory)

// The research documents the code as it is, in a session of its own, so that the plan starts from its document and
// not from the context of the search.
phase("research")

const research = await session("researcher").ask(prompts.research({ item }))

phase("plan")

const planner = notes.session("planner")

const plan = await planner.noted(
	undefined,
	prompts.plan({ item, research }),
	"the plan contract (the brief) as you wrote it, and notes are the decisions of this session, each with its reason.",
)

phase("implement")

const implemented = { plan, item, research, round: 1, start, memory: notes.ref }
const { status, head, message, reply } = await run("implement", implemented)
const lines = await noteLines(notes)

if (status !== "implemented") {
	const report = [`${status} ${subject}`, reply]

	return notes.finish(item, { status, change: await checkoutChange(), rounds: 1, reply, handoff: plan, memory: lines, report })
}

const report = [`implemented ${subject}, ${head}`]

return notes.finish(item, { status: "implemented", change: await checkoutChange(), head, message, plan, reply, memory: lines, report })
