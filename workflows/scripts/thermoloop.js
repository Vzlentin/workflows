// The thermoloop: the review loop of a change. `workflows thermoloop [<change>]` reviews the change that `changeOf`
// finds: the current branch from its merge base with `--base`, a PR number, a branch, a ref or a range. It commits the changes
// of the checkout first as `wip`, takes the intent from `--item`, the PR or the commit messages, and fixes the change
// in rounds until the reviewer answers SHIP. ESCALATE ends the loop with the reason and the findings for a person, and a
// loop that ends without SHIP keeps the findings of its last review. Each fix round commits with the Conventional Commit subject and the body
// that the implementer writes for the work item. A change on another branch runs again as a child run in the worktree
// that has that branch, else in a worktree of its own on it; a dirty worktree of that branch fails the run. A caller
// gives `start`, the commit that its change starts from, with `item`, and may give `plan` and `reply`, the plan and
// the report of the implement before, `memory`, the `ref` of a run memory to go on with, and `patches`, the folder of
// the round patches. Without `memory`, the run ends with the lessons of its own memory. `ship.js` runs it after
// `rpi.js`, and `campaign.js` after a rejected campaign judge, with `start`, `item`, `rounds`, `memory` and `judged`,
// the findings of that judge, which only the first review gets.
// `--repo <path>` runs it in the checkout of that local repository, as from its directory, and commits there.
// Every Git step is safe to repeat: a resume runs a step again when its result was not saved.
export const meta = {
	description: "Review a change (the current branch, a PR, a ref or a range), and fix it in rounds until the reviewer answers SHIP.",
	args: {
		change: { type: "string", positional: true },
		item: { type: "text", label: "work item" },
		base: { type: "string", default: "main" },
		rounds: { type: "number", default: 3 },
		judged: { type: "text", label: "findings of a judge" },
	},
	repo: true,
	exit: { approved: 0, blocked: 1, stopped: 1, escalated: 1 },
	outline: [
		{
			kind: "loop",
			label: "review ─ fix, in rounds",
			steps: [
				{ kind: "agent", role: "reviewer", label: "review" },
				{ kind: "run", workflow: "implement", label: "fix" },
			],
		},
	],
}

const rounds = Number(args.rounds)
const patches = String(args.patches ?? runDir)
const change = await changeOf(args, { wip: true })

if (change.checkout !== undefined) return await inCheckout("thermoloop", change, { rounds })

// The `change` of the results, `{ repository, branch }` of this checkout. Undefined on a detached HEAD, and then the
// results leave out `change`.
const ownChange = await checkoutChange()

const { start, intent: item } = change

const subject = subjectOf(item)

// In the script, and not in a template, so that a template edit cannot remove them.
const VERDICTS = { enum: ["SHIP", "FIX", "ESCALATE"] }

const VERDICT =
	"When you are done, answer with respond: SHIP if your review has no finding, FIX if it has one or more, ESCALATE " +
	"if a finding needs a decision of a person that the work item and the plan do not give, or a change outside the " +
	"work item. A cosmetic note alone is not a finding: do not answer FIX for it."

// From round 2, the review covers only the last fix, so the rounds end.
const scope = (round) =>
	round === 1
		? ""
		: `Review the fix patch, round-${round}-fix.patch. The code of the earlier rounds is settled. A finding is a ` +
			"part of the plan that is not done, a problem that the fix added, or a reproduced bug."

const EVERY_FINDING = "Give every finding of your review, each with its fix. The next round fixes all of them."

// The findings that end the loop: no round fixes them, and a person reads them.
const LAST_FINDINGS = "Give every finding of your review, each with its fix. No round fixes them: a person reads them."

const REASON = "the decision or the change outside the work item that a person must give, in one line."

const NOTES =
	"the findings, each with its fix, and notes are what your review checked and found sound, and the lessons that " +
	"later work needs, one in each note. Do not repeat the findings in the notes."

const notes = await memory(args.memory)

// The plan of the change, the same in every round, the findings of a judge, which only the first review gets, the
// findings of the last FIX review, and the implementer's reply of the last round.
const plan = args.plan ?? ""
const judged = args.judged ?? ""
let findings = ""
let reply = args.reply ?? ""
let before = start

// What the last implement round followed: the plan, then the findings that it fixed.
const handoff = () => [plan, findings === "" ? "" : `## findings\n${findings}`].filter((part) => part !== "").join("\n\n")

// One exit of the loop: the results of the run, with the lessons of its memory.
const end = async (status, rounds, fields, report) =>
	notes.finish(item, { status, change: ownChange, rounds, ...fields, memory: await noteLines(notes), report })

// Each round reviews the change, and on FIX the reviewer's findings are implemented, with the plan, as the next round.
for (let round = 1; ; round++) {
	phase(`round ${round}/${rounds}: review`)
	const change = [await writePatch(`${patches}/round-${round}.patch`, start)]

	if (round > 1) change.push(await writePatch(`${patches}/round-${round}-fix.patch`, before))
	const reviewer = notes.session("reviewer")
	const review = await prompts.review({ item, plan, judged: round === 1 ? judged : "", change: change.join("\n"), scope: scope(round), reply })
	const verdict = await reviewer.ask(`${review}\n\n${VERDICT}`, { schema: VERDICTS })
	log(verdict)

	if (verdict === "SHIP") {
		const head = await sh(["git", "rev-parse", "--short", "HEAD"])

		const report = [`approved ${subject} in ${round} rounds, ${head}`]

		return end("approved", round, {}, report)
	}

	if (verdict === "ESCALATE" || round === rounds) {
		const escalated = verdict === "ESCALATE"
		const status = escalated ? "escalated" : "stopped"
		const { text: last, reason } = await reviewer.noted(round, LAST_FINDINGS, NOTES, escalated ? { reason: REASON } : {})
		const report = [`${status} ${subject} after ${round} rounds`, ...(escalated ? [reason] : []), last]

		const fields = { handoff: handoff(), findings: last }

		if (escalated) fields.reason = reason

		return end(status, round, fields, report)
	}

	findings = await reviewer.noted(round, EVERY_FINDING, NOTES)
	before = await sh(["git", "rev-parse", "HEAD"])
	const next = round + 1

	phase(`round ${next}/${rounds}: implement`)
	const fixed = await run("implement", { plan, findings, round: next, start: before, item, memory: notes.ref })
	reply = fixed.reply

	if (fixed.status !== "implemented") {
		const report = [`${fixed.status} ${subject} after ${next} rounds`, reply]

		return end(fixed.status, next, { reply, handoff: handoff() }, report)
	}
}
