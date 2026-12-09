// The split and the parts of `workflows campaign`, in its worktree. The split schema and the results call a part an
// `item`. Each part ships through ship.js as one commit on top of the part before it. A part that the judge rejects
// gets one fix round, fix.js: an implement turn on the judge's findings, and a new judge. A failed judge fails the
// campaign. A part still rejected is one squashed commit, and the user answers keep, one more fix round on their words,
// reset or stop. A failed or reset part gets a rundown and a question, and the answer goes back to the split. When
// every part shipped, judge.js judges the change of the whole campaign against the goal, which no part's judge sees. A
// rejected campaign judge gets one thermoloop.js on the change of the whole campaign, from its start commit, and
// judge.js judges it again: the second judge gives the status. The first review of that thermoloop gets the findings and
// the divergence of the first judge. The engine renames the branch from `subject` of the result, and sets its `change`.
// Each part is a todo of the run, not an item of the board: `open` after its split, `doing` from its part step, `done`
// when it ships, and `dropped` at its reset, at a stop at it, or when a new split replaces it.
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
		{ kind: "run", workflow: "thermoloop", label: "if rejected: thermoloop" },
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

const shipped = () =>
	JSON.stringify(done.map(({ item, result }) => ({ item, commit: result.head, divergence: result.divergence })))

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

// The rundown text of each failed fix round, by the status of fix.js.
const FIX_FAILED = {
	failed: (fixed) => `the fix round failed: ${fixed.error}`,
	blocked: () => "the fix round left no change",
	rejected: () => "still rejected after one fix round",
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

// The question about an item that shipped and is still rejected, or whose judge failed: `status`, the commit, the
// latest findings and the answers.
function stillRejected(n, status, shipped, findings) {
	const listed = findings.length === 0 ? [] : [["Findings:", ...findings.map((finding) => `- ${finding}`)].join("\n")]

	return [
		`Part ${n} ${status}: ${shipped.head} ${shipped.subject}`,
		...listed,
		"How should the campaign continue? Answer keep to ship the part as it is, fix: <words> for one more fix round on " +
			"your words, or reset to reset the part and get a rundown. Answer stop to end the campaign and keep the " +
			"commit.",
	].join("\n\n")
}

// The answer to `stillRejected`: `{ answer }`, one of `keep`, `reset` or `stop`, or `{ answer: "fix", words }`. An
// unknown answer asks again.
async function askStillRejected(question) {
	let text = question

	for (;;) {
		const reply = (await input(text)).trim()
		const lower = reply.toLowerCase()

		if (lower === "stop") return { answer: "stop" }

		if (lower === "keep" || lower === "reset") return { answer: lower }

		if (lower.startsWith("fix:") && reply.slice(4).trim() !== "") return { answer: "fix", words: reply.slice(4).trim() }

		text = `Unknown answer: ${reply}\n\n${question}`
	}
}

// The outcome of an item's ship: `shipped`, the `done` entry of an item that shipped, without its `item`, `stopped`,
// the result of an item at which the user stopped the campaign, or `failure`, the rundown inputs of an item that the
// campaign resets: `status`, `reply`, `findings`, an optional `reason`, the reason of an escalated item, and an optional `summary` block of the question. The entry is
// `{ result }`, or `{ result, kept: true, findings }` when the user kept the rejected item, with the findings of its
// question. An item that shipped, and that the judge rejected with findings, gets one fix round, the child run fix.js,
// which squashes the item again with a new commit message and judges it again. After a fix round, the result of the
// item is the item's result with the head, subject and judge fields of the fix round. When the judge accepts it, the
// item ships. A rejected item with no findings, or that the fix round left rejected, is one squashed commit, so the
// user answers keep, fix: <words> for one more fix round, reset or stop. A fix round that fails, leaves no change or
// ends with an unknown status is a failure.
async function settle(n, item, start, result) {
	if (result.status === "shipped") return { shipped: { result } }

	if (result.status !== "rejected") {
		return {
			failure: { status: result.status, reply: result.reply ?? "", findings: result.findings ?? [], reason: result.reason ?? "" },
		}
	}

	let current = result
	let round = result.rounds
	let reply = result.reply ?? ""
	// The findings of the last judge that gave some: the question, the kept report and the rundown show them.
	let findings = result.findings ?? []
	let summary
	// The outcome text of the item, which the question shows.
	let status
	// The findings of the next fix round, or undefined when the user answers next.
	let pending

	if (findings.length === 0) status = "shipped, judge rejected"
	else pending = findings

	for (;;) {
		if (pending !== undefined) {
			round += 1

			const fixed = await run("fix", {
				item,
				start,
				findings: pending,
				round,
				message: `fix: judge findings of part ${n}`,
				memory: { ...notes.ref, item: n },
			})

			pending = undefined

			if (fixed.shipped !== undefined) current = { ...result, ...fixed.shipped }

			if (fixed.status === "judged") return { shipped: { result: { ...current, status: "shipped" } } }

			const outcome = Object.hasOwn(FIX_FAILED, fixed.status)
				? FIX_FAILED[fixed.status](fixed)
				: `the fix round ended with the unknown status ${fixed.status}`

			const latest = fixed.status === "rejected" ? fixed.shipped.findings : []
			status = `shipped, judge rejected, ${outcome}`
			reply = fixed.reply ?? reply
			findings = latest.length > 0 ? latest : findings
			summary = [`Fix round: ${outcome}`, ...latest.map((finding) => `- ${finding}`)].join("\n")

			if (fixed.status !== "rejected") {
				return { failure: { status, reply, findings, summary } }
			}
		}

		const answered = await askStillRejected(stillRejected(n, status, current, findings))

		switch (answered.answer) {
			case "keep":
				return { shipped: { result: current, kept: true, findings } }
			case "stop":
				return { stopped: current }
			case "reset":
				return { failure: { status, reply, findings, summary } }
			case "fix":
				pending = [answered.words]
				break
			default:
				throw new Error(`unknown answer about part ${n}: ${answered.answer}`)
		}
	}
}

// The result of a campaign that the user stopped at item `n`, with `result`, the result of the item, and `rundown`
// when the item was reset.
function stoppedAt(n, item, result, rundown) {
	const items = [...done, { item, result }]
	const line = `stopped ${name} at part ${n}: ${cwd}`

	if (rundown === undefined) return { status: "stopped", items, report: [line] }

	return { status: "stopped", items, rundown, report: [line, rundown] }
}

// A first rejected judge gets one thermoloop on the change of the whole campaign, and a second judge. The thermoloop
// commits its rounds on the campaign branch, and leaves its round patches in its own run directory. A blocked or
// stopped thermoloop still gets the second judge.
async function judgeAgain(firstJudge) {
	const { findings, divergence } = firstJudge
	const judged = [...findings.map((finding) => `- ${finding}`), ...(diverged(divergence) ? [`Divergence: ${divergence}`] : [])].join("\n")
	const loop = await run("thermoloop", { item: goal, start: first, rounds, memory: notes.ref, judged })
	const judge = await run("judge", { item: goal, start: first })
	const head = await shortHead()
	const line = `  first judge ${firstJudge.score.toFixed(2)}, thermoloop ${loop.status} after ${count(loop.rounds, "round")}`

	return { judge, head, lines: [line] }
}

let { subject, queue } = await split({})
const notes = await memory()

// The result of a campaign that the user stopped after a failed item.
let stopped

for (let n = 1; queue.length > 0; n++) {
	const [{ item, id }, ...rest] = queue
	phase(`part ${n}/${n + rest.length}: ${subjectOf(item)}`)
	await todo.set(id, "doing")
	await ensureBranch()
	const patches = `${runDir}/item-${n}`
	await sh(["mkdir", "-p", patches])
	const start = await sh(["git", "rev-parse", "HEAD"])
	const result = await run("ship", { item, rounds, start, patches, memory: { ...notes.ref, item: n } })

	const outcome = await settle(n, item, start, result)

	if (outcome.shipped !== undefined) {
		await todo.set(id, "done")
		done.push({ item, ...outcome.shipped })
		queue = rest
		continue
	}

	// A stop at the question about an item still rejected keeps its commit, and has no rundown.
	if (outcome.stopped !== undefined) {
		await todo.set(id, "dropped")
		stopped = stoppedAt(n, item, outcome.stopped)
		break
	}

	const { failure } = outcome

	await assertResettable(start)
	// The whole change of the item, also its fix commit, before the reset drops it.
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
			status: failure.status,
			reply: failure.reply,
			handoff: result.handoff ?? "",
			findings: failure.findings.join("\n"),
			reason: failure.reason ?? "",
			memory: await notes.text,
			remaining: JSON.stringify(rest.map((later) => later.item)),
			patch,
		}),
		{ as: "planner", schema: RUNDOWN },
	)

	const { rundown, suggestions } = proposed

	const summary = [
		rundown,
		...(failure.reason ? [`Reason: ${failure.reason}`] : []),
		...(failure.summary === undefined ? [] : [failure.summary]),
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

// A divergence of `none` or an empty one adds nothing to the item line.
const divergedOf = (divergence) => (diverged(divergence) ? `, divergence ${divergence}` : "")

// A kept item is still rejected: the findings of its question follow its item line.
for (const entry of done) {
	const { result } = entry
	report.push(`  ${result.head} ${result.subject}, judge ${result.score.toFixed(2)}${divergedOf(result.divergence)}`)

	if (entry.kept) for (const finding of entry.findings) report.push(`    finding ${finding}`)
}

for (const finding of findings) report.push(`  finding ${finding}`)

return notes.finish(goal, { status, subject, head, score, findings, items: done, report })
