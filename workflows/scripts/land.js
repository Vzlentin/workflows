// `workflows land <change>` lands a change on `main`, with no model call. The change is the ID of a completed root run,
// whose `change` gives the repository and the branch, a PR number, or a local branch of the main checkout of the
// current directory. 1. find the repository, the branch and the worktree that has it, through `pastRuns`,
// `gh pr view` and `git worktree list`; 2. switch the main checkout to `main` when it is on the branch, and check that
// it is clean and on `main`, and that `main` equals `origin/main` after a fetch, then rebase the branch onto `main`
// when it is behind, in a detached worktree of its own, and refuse when the rebase has a conflict; 3. run the pre-land
// hooks `.workflows/pre-land.mjs` and `.workflows/pre-land.sh` of the main checkout that exist, then push the branch;
// 4. wait for its CI; 5. push the head to `main` on `origin`, then fast-forward `main` in the main checkout; 6. delete
// the branch on `origin`; 7. for a change that a run ID gives, report the head as `commit:<sha>` for the first task of
// the run, so the host acts on the labels of the run; 8. wait for the CI of `main`; 9. sweep the branch with
// `workflows sweep <branch> --yes` in the repository; 10. check the repository. A failed step from 1 to 6 refuses, with
// the step and the reason in one line, and changes nothing after it: a refusal before step 5 leaves `main` untouched
// on both sides. A failed step 7 is a `check failed` line. A red `main` gives `landed-red`, and nothing is reverted.
// Each CI wait is one shell command that reads `gh run list` every 15 s and parses it with `node`, bounded by `--wait`
// seconds (default 1800). It reads no judge result. It never squashes, never merges through a pull request and never
// force-pushes. Every Git step is safe to repeat: a resume runs a step again when its result was not saved, and finds
// it done.
export const meta = {
	description: "Land a change (a branch, a PR number or a run ID) on main: rebase its branch onto main when it is behind, push its branch, wait for its CI, fast-forward main, push main, and sweep the branch.",
	args: {
		change: { type: "string", positional: true, label: "change", required: true },
		wait: { type: "number", default: 1800 },
	},
	exit: { landed: 0, "landed-red": 1, refused: 1 },
}

const arg = String(args.change)
const bound = Number(args.wait)

// The conclusions of a CI run that pass.
const PASSED = new Set(["success", "skipped", "neutral"])

title(`land ${arg}`)

let step = 0

// Starts the step `n`, with the progress step `name`.
function begin(n, name) {
	step = n
	phase(name)
}

// Step 1, first part: the change of `arg`, `{ repository, branch, key }`, where `key` is the start key of a run. A run
// ID gives the `change` of the run, so the current directory need not be in Git; else a PR number gives the local
// branch of the PR, and a local branch of the main checkout gives itself, both in the main checkout of the current
// directory. Throws the reason of a refusal when `arg` is none of these, or names a run with no change.
async function changeOfArg() {
	const past = await pastRuns(null, { runs: [arg] }).then(
		(runs) => runs[0],
		() => undefined,
	)

	if (past !== undefined) {
		// The engine keeps `change` of a result only as an object of strings, and a result that is not an object has none.
		const change = past.result?.change

		// A run on a detached HEAD, or saved by an older version, has no `change`.
		if (change === undefined || change.branch === "") throw new Error(`the run ${arg} has no change`)

		return { repository: change.repository, branch: change.branch, key: past.key }
	}

	const repository = (await worktrees())[0].path

	if (/^\d+$/.test(arg)) return { repository, branch: prBranch(await prOf(arg, "number,headRefName,isCrossRepository")) }

	if (await isBranch(arg, repository)) return { repository, branch: arg }

	throw new Error(`${arg} is no PR number, no branch of ${repository} and no completed run`)
}

// Step 1, second part: the change `target` with its main checkout and its head, `{ ...target, main, checkout, head,
// short, subject }`, with `main` the first entry of `worktrees`, whose path is `repository`, and `checkout` the path of
// the linked worktree that has the branch, or empty. Throws the reason of a refusal
// when the branch is `main` or missing, or when the worktree that has it is gone or dirty.
async function locate(target) {
	const { repository, branch } = target

	// Step 6 deletes the branch on `origin`.
	if (branch === "main") throw new Error("the branch is main")

	if (!(await isBranch(branch, repository))) throw new Error(`the branch ${branch} is not in ${repository}`)
	const entries = await worktrees(repository)
	const main = entries[0]
	const worktree = entries.find((entry) => entry.branch === `refs/heads/${branch}`)

	if (worktree?.prunable) throw new Error(`the worktree ${worktree.path} of ${branch} is gone`)

	if (worktree !== undefined && (await sh(["git", "-C", worktree.path, "status", "--porcelain"])) !== "") {
		throw new Error(`the worktree ${worktree.path} has uncommitted changes`)
	}

	const head = await sh(["git", "-C", repository, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`])
	const checkout = worktree === undefined || worktree === main ? "" : worktree.path

	return { ...target, main, checkout, ...(await described(repository, head)) }
}

// The commit `head` with its short form and its subject, `{ head, short, subject }`, from `repository`.
async function described(repository, head) {
	const short = await sh(["git", "-C", repository, "rev-parse", "--short", head])
	const subject = await sh(["git", "-C", repository, "log", "-1", "--format=%s", head])

	return { head, short, subject }
}

// The CI runs of the commit `head` on `ref`, from `gh run list` in `checkout`: one blocking shell command that reads
// them every 15 s until `node` parses them as a list that is not empty and whose runs are all completed, or until
// `bound` seconds have passed. A stop of the call ends the shell, also during its sleep. Returns the reason that the
// CI is red, with the short head `short`, or undefined when it passed.
async function ciOf(checkout, ref, head, short) {
	const output = await sh([
		"sh",
		"-c",
		`trap 'exit 143' TERM INT
cd "$1" || exit
end=$(($(date +%s) + $4))
while :; do
	runs=$(gh run list --commit "$2" --branch "$3" --json databaseId,workflowName,status,conclusion,url) || exit
	if printf '%s' "$runs" | node -e 'const runs = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(Array.isArray(runs) && runs.length > 0 && runs.every((run) => run.status === "completed") ? 0 : 1)' 2>/dev/null; then break; fi
	left=$((end - $(date +%s)))
	[ "$left" -gt 0 ] || break
	sleep $((left < 15 ? left : 15)) & wait $!
done
printf '%s\\n' "$runs"`,
		"ci",
		checkout,
		head,
		ref,
		String(bound),
	])

	const runs = JSON.parse(output)
	const named = (list) => list.map((run) => `${run.workflowName} ${run.url}`).join(", ")
	const unfinished = runs.filter((run) => run.status !== "completed")
	const failed = runs.filter((run) => run.status === "completed" && !PASSED.has(run.conclusion))

	if (runs.length === 0) return `no CI run for ${short} on ${ref} after ${bound} s`

	if (failed.length > 0) return `CI failed on ${ref} at ${short}: ${named(failed)}`

	if (unfinished.length > 0) return `the CI of ${ref} at ${short} did not finish in ${bound} s: ${named(unfinished)}`

	return undefined
}

// Step 2, first part: switches the main checkout from the branch to `main` and checks `main`. Returns the SHA of `main`
// when the branch is behind it, else undefined. Throws the reason of a refusal.
async function checkMain({ repository, branch, main, head, short }) {
	begin(2, "check main")

	if (main.bare) throw new Error(`the main checkout ${repository} is bare`)

	// Step 1 found the main checkout clean when it is on the branch.
	if (main.branch === `refs/heads/${branch}`) {
		await sh(["git", "-C", repository, "switch", "-q", "main"])
	} else if (main.branch !== "refs/heads/main") {
		throw new Error(`the main checkout ${repository} is not on main`)
	}

	if ((await sh(["git", "-C", repository, "status", "--porcelain"])) !== "") {
		throw new Error(`the main checkout ${repository} has uncommitted changes`)
	}

	await sh(["git", "-C", repository, "fetch", "-q", "origin"])
	const local = await sh(["git", "-C", repository, "rev-parse", "refs/heads/main"])
	const remote = await sh(["git", "-C", repository, "rev-parse", "refs/remotes/origin/main"])
	const ahead = await ok(["git", "-C", repository, "merge-base", "--is-ancestor", local, head])

	// `origin/main` at the head with `main` behind it is a step 5 that stopped between its push and its merge.
	if (local !== remote && !(remote === head && ahead)) {
		throw new Error(`main ${local.slice(0, short.length)} differs from origin/main ${remote.slice(0, short.length)}`)
	}

	return ahead ? undefined : local
}

// Step 2, second part: rebases the branch onto `onto` in a detached worktree at
// `<git common dir>/workflows-land-<run ID>`, so that two land runs never share it, then
// moves the branch to the new head, with `reset --keep` in its linked worktree, else with `update-ref` guarded by the
// old head. Returns the new head, `{ head, short, subject }`. One command, safe to repeat: it first removes a leftover
// worktree of a land that stopped, and gives the head of the branch when the branch already contains `onto`. Throws
// the reason of a refusal on a conflict, and leaves the branch and its worktree as they were.
async function rebase({ repository, branch, checkout, head }, onto) {
	begin(2, `rebase ${branch}`)

	const output = await sh([
		"sh",
		"-c",
		`tmp=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/workflows-land-$6 || exit
if [ -e "$tmp" ]; then git -C "$1" worktree remove --force "$tmp" || rm -rf "$tmp" || exit; git -C "$1" worktree prune || exit; fi
if git -C "$1" merge-base --is-ancestor "$3" "refs/heads/$2"; then exec git -C "$1" rev-parse "refs/heads/$2"; fi
git -C "$1" worktree add -q --detach "$tmp" "$4" || exit
if ! git -C "$tmp" rebase -q "$3" >&2; then
	files=$(git -C "$tmp" diff --name-only --diff-filter=U)
	git -C "$1" worktree remove --force "$tmp" || exit
	[ -n "$files" ] || exit 1
	printf 'conflict\n%s\n' "$files"
	exit
fi
new=$(git -C "$tmp" rev-parse HEAD) || exit
git -C "$1" worktree remove --force "$tmp" || exit
if [ -n "$5" ]; then git -C "$5" reset -q --keep "$new" || exit; else git -C "$1" update-ref "refs/heads/$2" "$new" "$4" || exit; fi
printf '%s\n' "$new"`,
		"rebase",
		repository,
		branch,
		onto,
		head,
		checkout,
		runId,
	])

	const [first, ...files] = output.split("\n")

	if (first === "conflict") throw new Error(`${branch} conflicts with main in ${files.join(", ")}`)

	return described(repository, first)
}

// Step 3, first part: runs `.workflows/pre-land.mjs` with `node`, then `.workflows/pre-land.sh` with `sh`, each one
// that exists, in the main checkout, which is on `main`, with the branch and the full head as arguments. Throws
// `the pre-land hook .workflows/<file> failed: <output>` when a hook fails, before anything is pushed.
async function preLand({ repository, branch, head }) {
	for (const [runner, file] of [
		["node", "pre-land.mjs"],
		["sh", "pre-land.sh"],
	]) {
		const output = await sh(
			[
				"sh",
				"-c",
				'cd "$1" || exit; [ -f ".workflows/$2" ] || exit 0; exec "$3" ".workflows/$2" "$4" "$5"',
				"pre-land",
				repository,
				file,
				runner,
				branch,
				head,
			],
			{ settle: true },
		)

		if (output.error === undefined) continue

		const said = output.error.replace(/^sh -c failed: ?/, "")

		throw new Error(`the pre-land hook .workflows/${file} failed: ${oneLine(said)}`)
	}
}

// Steps 3 to 6: runs the pre-land hooks, pushes the branch, waits for its CI, lands the head on `main` and deletes the
// branch on `origin`. Throws the reason of a refusal.
async function land({ repository, branch, head, short }) {
	begin(3, `push ${branch}`)
	await preLand({ repository, branch, head })
	await sh(["git", "-C", repository, "push", "-q", "origin", `${head}:refs/heads/${branch}`])

	begin(4, `CI of ${branch}`)
	const red = await ciOf(repository, branch, head, short)

	if (red !== undefined) throw new Error(red)

	begin(5, "land on main")
	// The push comes first, so that a rejected push leaves `main` untouched on both sides.
	await sh([
		"sh",
		"-c",
		'git -C "$1" push -q origin "$2:refs/heads/main" || exit; exec git -C "$1" merge -q --ff-only "$2"',
		"land",
		repository,
		head,
	])

	begin(6, `delete ${branch} on origin`)
	// Skips the push when the branch is already gone from `origin`.
	await sh([
		"sh",
		"-c",
		'listed=$(git -C "$1" ls-remote origin "refs/heads/$2") || exit; if [ -n "$listed" ]; then git -C "$1" push -q origin --delete "$2" || exit; fi; exec git -C "$1" update-ref -d "refs/remotes/origin/$2"',
		"delete",
		repository,
		branch,
	])
}

// The check of `ref` on `origin`, from `git ls-remote` in `checkout`: `check failed: cannot read <ref> on origin:
// <error>` when `ls-remote` fails, `line` when the commit of `ref` on `origin` is not `expected` (empty when `origin`
// has no `ref`), else undefined.
async function originCheck(checkout, ref, expected, line) {
	const listed = await sh(["git", "-C", checkout, "ls-remote", "origin", ref], { settle: true })

	if (listed.error !== undefined) return `check failed: cannot read ${ref} on origin: ${oneLine(listed.error)}`

	return listed.split(/\s/)[0] === expected ? undefined : line
}

let change
let found

try {
	begin(1, "find the change")
	const target = await changeOfArg()
	change = { repository: target.repository, branch: target.branch }
	found = await locate(target)
	const onto = await checkMain(found)

	if (onto !== undefined) found = { ...found, ...(await rebase(found, onto)) }

	await land(found)
} catch (error) {
	return {
		status: "refused",
		head: found?.short,
		change,
		report: [`refused at step ${step}: ${oneLine(error.message)}`],
	}
}

const { repository, branch, head, short, subject, key } = found
const failures = []

if (key !== undefined) {
	begin(7, "report")

	try {
		await harness({ type: "report", key, refs: [`commit:${head}`] })
	} catch (error) {
		failures.push(`check failed: report commit:${short}: ${oneLine(error.message)}`)
	}
}

begin(8, "CI of main")

let landed

try {
	const red = await ciOf(repository, "main", head, short)

	landed =
		red === undefined
			? { status: "landed", line: `landed ${subject} ${short}, CI passed on the branch and on main` }
			: { status: "landed-red", line: `landed-red ${subject} ${short}, CI passed on the branch; ${red}` }
} catch (error) {
	landed = {
		status: "landed-red",
		line: `landed-red ${subject} ${short}, CI passed on the branch; the CI of main is unknown: ${oneLine(error.message)}`,
	}
}

begin(9, "sweep")

try {
	// Skipped when the local branch is gone, as after a sweep whose result was not saved.
	await sh([
		"sh",
		"-c",
		`git -C "$1" show-ref --verify --quiet "refs/heads/$2" || exit 0; cd "$1" && exec ${workflowsCommand} sweep "$2" --yes`,
		"sweep",
		repository,
		branch,
	])
} catch (error) {
	failures.push(`check failed: sweep ${branch}: ${oneLine(error.message)}`)
}

begin(10, "check")

const bare = await sh(["git", "-C", repository, "config", "--get", "--bool", "core.bare"], { settle: true })

if (bare === "true") failures.push(`check failed: core.bare is true in ${repository}`)

const mainHere = await sh(["git", "-C", repository, "rev-parse", "refs/heads/main"], { settle: true })
const mainThere = await originCheck(repository, "refs/heads/main", mainHere, "check failed: main differs from main on origin")

if (mainThere !== undefined) failures.push(mainThere)

const local = await isBranch(branch, repository)
const tracked = await ok(["git", "-C", repository, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`])

if (local || tracked) failures.push(`check failed: the branch ${branch} stays in ${repository}`)

const branchThere = await originCheck(
	repository,
	`refs/heads/${branch}`,
	"",
	`check failed: the branch ${branch} stays on origin`,
)

if (branchThere !== undefined) failures.push(branchThere)

return { status: landed.status, head: short, change, report: [landed.line, ...failures] }
