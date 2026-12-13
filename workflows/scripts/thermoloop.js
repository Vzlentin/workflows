// The thermoloop: the review loop of a change. `workflows thermoloop [<change>]` reviews the change that `changeOf`
// finds: the current branch from its merge base with `--base`, a PR number, a branch, a ref or a range. It commits the changes
// of the checkout first as `wip`, takes the intent from `--item`, the PR or the commit messages, and fixes the change
// in rounds until the reviewer answers SHIP. ESCALATE ends the loop with the reason and the findings for a person, and a
// loop that ends without SHIP keeps the findings of its last review. Each fix round commits with the Conventional Commit subject and the body
// that the implementer writes for the work item. A change on another branch runs again as a child run in the worktree
// that has that branch, else in a worktree of its own on it; a dirty worktree of that branch fails the run. A caller
// gives `start`, the commit that its change starts from, with `item`, and may give `plan` and `reply`, the plan and
// the report of the implement before, `memory`, the `ref` of a run memory to go on with, and `patches`, the folder of
// the round patches. Without `memory`, the run opens its own memory. `ship.js` runs it after
// `rpi.js`, and `campaign.js` after the implement of the findings of a rejected campaign judge, with `start`, `item`,
// `rounds`, `memory` and `reply`. The loop starts with a review and fixes only what its own reviews find.
// Before each review, the germline tripwire escalates a change to a selector path that the work item does not allow,
// then the deleted-test check gives the reviewer an F0 finding for each test that the change deletes while its target
// file still exists.
// `--repo <path>` runs it in the checkout of that local repository, as from its directory, and commits there.
// Every Git step is safe to repeat: a resume runs a step again when its result was not saved.
export const meta = {
	description: "Review a change (the current branch, a PR, a ref or a range), and fix it in rounds until the reviewer answers SHIP.",
	args: {
		change: { type: "string", positional: true },
		item: { type: "text", label: "work item" },
		base: { type: "string", default: "main" },
		rounds: { type: "number", default: 3 },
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

// The rule of the F0 findings of the deleted-test check, in the scope of a round that has one or more.
const CHECK_F0 =
	"The findings start with F0 findings: tests that the change deletes while their target file still exists. Check " +
	"each F0: confirm that the tested behavior is gone by design, or report a finding to restore the test."

// Round 1 sets the findings ledger. From round 2, structural taste is closed: a finding is an open item of the ledger,
// a bug, or a missing requirement, and a contested rebuttal goes to a person, so the rounds end.
const scope = (round, checked) =>
	(round === 1
		? "Check the change in this order, before the order of the Output section: (1) completeness against the work " +
			"item and the intent, (2) correctness: bugs, and test proof that can fail when the behavior breaks, not a " +
			"tautological test, (3) structural simplification by the Standards. Number the findings F1..Fn."
		: `Review the full change from the start commit, round-${round}.patch, against the findings of the earlier ` +
			"review (F1..Fn) and the reply. Structural taste is closed after round 1: do not report a new structural or " +
			"style finding. Answer FIX only for (a) an Fi of the findings that is not resolved, (b) a concrete bug or " +
			"regression anywhere in the change, with its file:line evidence or a failing repro or test, or (c) a " +
			"requirement of the work item that is not built. An Fi that is not resolved keeps its number, and a new " +
			"finding takes the next number. When the reply rebuts a finding with file:line or test evidence and you still " +
			"disagree, answer ESCALATE at once, not FIX: no fix round settles a contested rebuttal.") +
	(checked ? ` ${CHECK_F0}` : "")

// One F0 finding of the deleted-test check.
const f0Of = ({ file, name, targets }) => {
	const target =
		targets.length === 0
			? ""
			: targets.length === 1
				? `; target ${targets[0]} still exists`
				: `; targets ${targets.join(", ")} still exist`

	return `F0: deleted test "${name}" in ${file}${target}.`
}

const EVERY_FINDING = "Give every finding of your review, each with its fix. The next round fixes all of them."

// The findings that end the loop: no round fixes them, and a person reads them.
const LAST_FINDINGS = "Give every finding of your review, each with its fix. No round fixes them: a person reads them."

const REASON =
	"the decision or the change outside the work item that a person must give, or the contested rebuttal: the " +
	"finding, the evidence of the reply and why you disagree, in one line."

const NOTES =
	"the findings, each with its fix, and notes are what your review checked and found sound, and the lessons that " +
	"later work needs, one in each note. Do not repeat the findings in the notes."

// The germline tripwire: the paths that select the work (lint, checks, CI, prompts, agent rules). A change to one of
// them that the work item does not allow ends the loop before any review. `root` is a folder that a pattern takes with
// all its files, and `path` is one file at the root of the repository.
const SELECTORS = [
	{ pattern: "tools/oxlint/**", root: "tools/oxlint" },
	{ pattern: "vite.config.ts", path: "vite.config.ts" },
	{ pattern: ".github/**", root: ".github" },
	{ pattern: "workflows/prompts/**", root: "workflows/prompts" },
	{ pattern: "AGENTS.md", path: "AGENTS.md" },
]

// A work item that says this, with no `not`, `no`, `never` or `n't` before it, allows a change to any selector.
const AUTHORIZED =
	/(?<!(?:\bnot|\bno|\bnever|n't)\s+)(?:\ballow-(?:selectors|germline)\b|\b(?:allow|authori[sz]e|permit)\s+(?:changing|editing|modifying|changes\s+to|edits\s+to)\s+(?:the\s+)?(?:selectors|germline)\b|\b(?:allow|authori[sz]e|permit)\s+(?:the\s+)?(?:selector|germline)\s+(?:changes|edits)\b)/i

// The path tokens of the work item: words cut at spaces, quotes and brackets, without trailing punctuation and `./`.
const tokensOf = (text) =>
	text
		.split(/[\s`'"()[\]{}<>,;]+/)
		.map((word) => word.replace(/[.:!?]+$/, "").replace(/^\.\//, ""))
		.filter((word) => word !== "")

// True when the token names `path`: the path itself, or a folder at or under the root of its selector as `<dir>`,
// `<dir>/` or `<dir>/**`, or `<dir>/*` for the files directly in it.
const names = (token, path, selector) => {
	if (token === path) return true

	if (selector.root === undefined) return false

	const direct = token.endsWith("/*") && !token.endsWith("/**")
	const dir = token.replace(/\/(?:\*\*?)?$/, "")

	if (dir !== selector.root && !dir.startsWith(`${selector.root}/`)) return false

	if (!path.startsWith(`${dir}/`)) return false

	return !direct || !path.slice(dir.length + 1).includes("/")
}

// The changed selector paths that the work item does not allow, each with its pattern.
const trippedOf = (paths, text) => {
	if (AUTHORIZED.test(text)) return []

	const tokens = tokensOf(text)

	return paths.flatMap((path) => {
		const selector = SELECTORS.find((one) => path === one.path || (one.root !== undefined && path.startsWith(`${one.root}/`)))

		if (selector === undefined || tokens.some((token) => names(token, path, selector))) return []

		return [{ path, pattern: selector.pattern }]
	})
}

const notes = await memory(args.memory)

// The plan of the change, the same in every round, the findings of the last FIX review, the ledger of the next review,
// and the implementer's reply of the last round.
const plan = args.plan ?? ""
let findings = ""
let reply = args.reply ?? ""

// What the last implement round followed: the plan, then the findings that it fixed.
const handoff = () => [plan, findings === "" ? "" : `## findings\n${findings}`].filter((part) => part !== "").join("\n\n")

// One exit of the loop: the results of the run, with the notes of its memory.
const end = async (status, rounds, fields, report) =>
	notes.finish(item, { status, change: ownChange, rounds, ...fields, memory: await noteLines(notes), report })

// Each round reviews the change, and on FIX the reviewer's findings are implemented, with the plan, as the next round.
for (let round = 1; ; round++) {
	phase(`round ${round}/${rounds}: review`)
	const paths = await changedPaths(start)
	const tripped = trippedOf(paths, item ?? "")

	if (tripped.length > 0) {
		log("ESCALATE")
		const listed = tripped.map(({ path }) => path).join(", ")
		const reason = `the change edits selector paths that the work item does not allow: ${listed}`

		const found = tripped
			.map(({ path, pattern }) => `${path} matches the selector ${pattern}, and the work item does not allow it.`)
			.join("\n")

		const report = [`escalated ${subject} after ${round} rounds`, reason, found]

		return end("escalated", round, { handoff: handoff(), findings: found, reason }, report)
	}

	const f0 = (await deletedTests(start, paths)).map(f0Of).join("\n")
	const ledger = [f0, findings].filter((part) => part !== "").join("\n\n")
	const change = await writePatch(`${patches}/round-${round}.patch`, start)
	const reviewer = notes.session("reviewer")
	const review = await prompts.review({ item, plan, change, findings: ledger, reply, scope: scope(round, f0 !== "") })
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
	const head = await sh(["git", "rev-parse", "HEAD"])
	const next = round + 1

	phase(`round ${next}/${rounds}: implement`)
	const fixed = await run("implement", { plan, findings, round: next, start: head, item, memory: notes.ref })
	reply = fixed.reply

	if (fixed.status !== "implemented") {
		const report = [`${fixed.status} ${subject} after ${next} rounds`, reply]

		return end(fixed.status, next, { reply, handoff: handoff() }, report)
	}
}
