// The split and the parts of `workflows campaign`, in its worktree. The split schema and the results call a part an
// `item`. Each part ships through ship.js with no judge, as one commit on top of the part before it. A part that does
// not ship is reset, gets a rundown and a question, and the answer goes back to the split. When every part shipped,
// judge.js judges the change of the whole campaign against the goal: no part gets its own judge. A rejected campaign
// judge gets one implement.js on its findings and its divergence, then, when it implemented them, one thermoloop.js on
// the change of the whole campaign, from its start commit, and judge.js judges it again: the second judge gives the
// status. The engine renames the branch from `subject` of the result, and sets its `change`.
// Each part is a todo of the run, not an item of the board: `open` after its split, `doing` from its part step, `done`
// when it ships, and `dropped` at its reset or when a new split replaces it.
// Every Git step is safe to repeat: a resume runs a step again when its result was not saved.
export const meta = {
	description: "Split a goal into parts and ship each one as a commit on one branch.",
	args: {
		goal: { type: "text", positional: true, label: "goal", required: true },
		rounds: { type: "number", default: 3 },
	},
	worktree: true,
	exit: { done: 0, rejected: 1, stopped: 1 },
	outline: [
		{ kind: "agent", role: "planner", label: "split" },
		{ kind: "loop", label: "each part: ship", steps: [{ kind: "run", workflow: "ship", label: "ship" }] },
		{ kind: "run", workflow: "judge", label: "judge" },
		{ kind: "run", workflow: "implement", label: "if rejected: implement" },
		{ kind: "run", workflow: "thermoloop", label: "if implemented: thermoloop" },
		{ kind: "run", workflow: "judge", label: "judge again" },
	],
}

const { goal, rounds, start: first } = args

// The engine gives a `meta.worktree` script `start` as a string or not at all.
if (first === undefined) {
	throw new Error('campaign needs start: run it with workflows campaign, run("campaign", { goal, repo }) or run("campaign", { goal, start })')
}

const name = subjectOf(goal)

// The branch of the campaign worktree. Each item and each end checks that the worktree is still on it.
const branch = await sh(["git", "branch", "--show-current"])

const SPLIT = {
	type: "object",
	required: ["subject", "items"],
	properties: {
		subject: { type: "string" },
		items: { type: "array", minItems: 1, items: { type: "string" } },
	},
}

const RUNDOWN = {
	type: "object",
	required: ["rundown", "suggestions", "items"],
	properties: {
		rundown: { type: "string" },
		suggestions: { type: "array", items: { type: "string" } },
		items: { type: "array", items: { type: "string" } },
	},
}

const answer =
	"\n\nAnswer with respond: the subject, and the parts as `items`, each one as the full text of one part, in order."

const count = (n, noun = "part") => `${n} ${noun}${n === 1 ? "" : "s"}`

const done = []

const shipped = () => JSON.stringify(done.map(({ item, result }) => ({ item, commit: result.head })))

// The step `split`: the first split has only the goal, a split after a failed item also has `shipped`, `rundown` and
// `answer`. Gives the subject and the queue: each item of the split, in order, with the ID of its new todo, whose text
// is the subject of the item.
async function split(inputs) {
	phase("split")
	const answered = await agent(`${await prompts.split({ goal, ...inputs })}${answer}`, { as: "planner", schema: SPLIT })
	log(count(answered.items.length))
	const queue = []

	for (const item of answered.items) queue.push({ item, id: (await todo.add(subjectOf(item))).id })

	return { subject: answered.subject, queue }
}

// The last shipped commit: the head of the last shipped item, or the start commit when no item shipped.
const lastShipped = () => (done.length === 0 ? first : done.at(-1).result.head)

// Whether HEAD contains `commit`.
const headContains = (commit) => ok(["git", "merge-base", "--is-ancestor", commit, "HEAD"])

// The short name of HEAD, for the error texts.
const shortHead = () => sh(["git", "rev-parse", "--short", "HEAD"])

// Puts the worktree back on the campaign branch when HEAD is detached or on another branch, and HEAD contains the last
// shipped commit: the campaign branch moves to HEAD. Else throws. Safe to repeat.
async function ensureBranch() {
	if ((await sh(["git", "branch", "--show-current"])) === branch) return

	if (branch !== "" && (await headContains(lastShipped()))) {
		await sh(["git", "checkout", "-q", "-B", branch])

		return
	}

	const head = await shortHead()

	throw new Error(
		`the campaign worktree is not on ${branch || "a branch"} (HEAD ${head}), and HEAD does not contain the last ` +
			`shipped commit: check out the campaign branch and resume`,
	)
}

// Throws unless `start` is the last shipped commit and HEAD contains it, so that the reset after a failed item drops
// only the commits of that item.
async function assertResettable(start) {
	const shippedAt = await sh(["git", "rev-parse", `${lastShipped()}^{commit}`])

	if (shippedAt === start && (await headContains(start))) return

	const head = await shortHead()

	throw new Error(
		`HEAD ${head} does not contain the last shipped commit ${shippedAt.slice(0, 7)}: the campaign does not reset it`,
	)
}

// Throws unless the checkout is a linked worktree, and else removes its untracked files, so that the reset after a
// failed item also drops the files that the item made and did not commit.
async function cleanWorktree() {
	const gitDir = await sh(["git", "rev-parse", "--path-format=absolute", "--git-dir"])
	const commonDir = await sh(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])
	const top = await sh(["git", "rev-parse", "--show-toplevel"])
	const [main] = await worktrees()

	if (gitDir === commonDir || top === main.path) {
		throw new Error(`${top} is the main checkout of its repository: the campaign cleans only its own worktree`)
	}

	await sh(["git", "-C", top, "clean", "-fd"])
}

// The result of a campaign that the user stopped at the reset item `n`, with `result`, the result of the item, and
// `rundown`, the rundown of the item.
function stoppedAt(n, item, result, rundown) {
	const items = [...done, { item, result }]

	return { status: "stopped", items, rundown, report: [`stopped ${name} at part ${n}: ${cwd}`, rundown] }
}

// A first rejected judge gets one implement of its findings and its divergence against the goal, from HEAD. When the
// implement changed the branch, one thermoloop reviews the change of the whole campaign, with the implementer's reply.
// The thermoloop commits its rounds on the campaign branch, and leaves its round patches in its own run directory. A
// blocked implement, or a blocked or stopped thermoloop, still gets the second judge.
async function judgeAgain(firstJudge) {
	const { findings, divergence } = firstJudge
	const judged = [...findings.map((finding) => `- ${finding}`), ...(diverged(divergence) ? [`Divergence: ${divergence}`] : [])].join("\n")
	const start = await sh(["git", "rev-parse", "HEAD"])
	const fixed = await run("implement", { plan: goal, item: goal, findings: judged, start, memory: notes.ref })

	const loop =
		fixed.status === "implemented"
			? await run("thermoloop", { item: goal, start: first, rounds, memory: notes.ref, reply: fixed.reply })
			: undefined

	const judge = await run("judge", { item: goal, start: first })
	const head = await shortHead()

	const pass =
		loop === undefined
			? `implement ${fixed.status}, no thermoloop`
			: `implemented, thermoloop ${loop.status} after ${count(loop.rounds, "round")}`

	const line = `  first judge ${firstJudge.score.toFixed(2)}, ${pass}`

	return { judge, head, lines: [line] }
}

let { subject, queue } = await split({})
const notes = await memory()

// The result of a campaign that the user stopped at the question after a failed item.
let stopped

for (let n = 1; queue.length > 0; n++) {
	const [{ item, id }, ...rest] = queue
	phase(`part ${n}/${n + rest.length}: ${subjectOf(item)}`)
	await todo.set(id, "doing")
	await ensureBranch()
	const patches = `${runDir}/item-${n}`
	await sh(["mkdir", "-p", patches])
	const start = await sh(["git", "rev-parse", "HEAD"])
	const result = await run("ship", { item, rounds, start, patches, judge: false, memory: { ...notes.ref, item: n } })

	if (result.status === "shipped") {
		await todo.set(id, "done")
		done.push({ item, result })
		queue = rest
		continue
	}

	// Any other status fails the item: the campaign resets it.
	await assertResettable(start)
	// The whole change of the item, before the reset drops it.
	const file = await writePatch(`${patches}/item.patch`, start)
	const patch = (await ok(["test", "-s", file])) ? file : ""
	await sh(["git", "reset", "--hard", start])
	await cleanWorktree()
	await todo.set(id, "dropped")
	await notes.note("campaign", undefined, [`part ${n} failed and was reset: its notes describe code that is gone`])

	const proposed = await agent(
		await prompts.rundown({
			goal,
			shipped: shipped(),
			item,
			status: result.status,
			reply: result.reply ?? "",
			handoff: result.handoff ?? "",
			findings: (result.findings ?? []).join("\n"),
			reason: result.reason ?? "",
			memory: await notes.text,
			remaining: JSON.stringify(rest.map((later) => later.item)),
			patch,
		}),
		{ as: "planner", schema: RUNDOWN },
	)

	const { rundown, suggestions } = proposed

	const summary = [
		rundown,
		...(result.reason ? [`Reason: ${result.reason}`] : []),
		["Suggestions:", ...suggestions.map((suggestion) => `- ${suggestion}`)].join("\n"),
		["Proposed parts:", ...proposed.items.map((next, i) => `${i + 1}. ${next}`)].join("\n\n"),
		...(patch ? [`Patch of the failed part: ${patch}`] : []),
	].join("\n\n")

	const reply = (await input(`${summary}\n\nHow should the campaign continue? Answer stop to end it.`)).trim()

	// The reset dropped the todo of the item. The todos of the items after it stay open.
	if (reply.toLowerCase() === "stop") {
		stopped = stoppedAt(n, item, result, rundown)
		break
	}

	// The new split replaces the items that did not run.
	for (const later of rest) await todo.set(later.id, "dropped")

	const next = await split({ shipped: shipped(), rundown: summary, answer: reply })
	subject = next.subject
	queue = next.queue
}

await ensureBranch()

if (stopped !== undefined) return notes.finish(goal, stopped)

// The judge of the whole campaign sees the change of every item at once, against the goal.
phase(`all ${count(done.length)}`)

const judged = await run("judge", { item: goal, start: first })

const { judge, head, lines } =
	judged.status === "judged" ? { judge: judged, head: done.at(-1).result.head, lines: [] } : await judgeAgain(judged)

const { status: verdict, score, findings } = judge

// The last judge decides the status: `done` when it judged the change, else its own `rejected`.
const status = verdict === "judged" ? "done" : verdict
const report = [`${status} ${name} in ${count(done.length)}, judge ${score.toFixed(2)}, ${head}`, ...lines]

for (const { result } of done) report.push(`  ${result.head} ${result.subject}`)

for (const finding of findings) report.push(`  finding ${finding}`)

return notes.finish(goal, { status, subject, head, score, findings, items: done, report })
