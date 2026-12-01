import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { reportedEvents } from "./labels-entry.ts";
import { fake, gateGit, git, LABELS_ENTRY, repository, sandbox, setEntries, workflows, worktreeAt } from "./support.ts";

let root: string;
let repo: string;
let origin: string;

const SUBJECT = "feat: add the feature";
const GREEN = '[{"databaseId":1,"workflowName":"CI","status":"completed","conclusion":"success","url":"https://ci/1"}]';
const RED = '[{"databaseId":2,"workflowName":"CI","status":"completed","conclusion":"failure","url":"https://ci/2"}]';

/** Writes the CI runs that the fake `gh` gives for the branch and for `main`. */
async function ci(branch: string, main: string): Promise<void> {
	await writeFile(join(root, "ci-branch.json"), branch);
	await writeFile(join(root, "ci-main.json"), main);
}

beforeEach(async () => {
	root = await sandbox();
	repo = join(root, "repo");
	origin = join(root, "origin.git");
	await repository(repo);
	const scripts = join(repo, ".workflows", "scripts");
	await mkdir(scripts, { recursive: true });
	// A ship run that commits on the branch of its worktree, which the engine names from its subject.
	await writeFile(
		join(scripts, "ship.js"),
		`export const meta = { worktree: true, exit: { shipped: 0 } }
await sh("echo feature > feature.txt && git add feature.txt && git commit -q -m '${SUBJECT}'")
return { status: "shipped", subject: "${SUBJECT}" }`,
	);
	// A campaign run that stops with no subject, so it keeps the branch of its worktree.
	await writeFile(
		join(scripts, "campaign.js"),
		'export const meta = { worktree: true, exit: { stopped: 0 } }\nreturn { status: "stopped" }',
	);
	git(repo, "add", ".workflows");
	git(repo, "commit", "-q", "-m", "add the scripts");
	git(root, "clone", "-q", "--bare", repo, origin);
	git(repo, "remote", "add", "origin", origin);
	git(repo, "fetch", "-q", "origin");
	await fake(
		root,
		"gh",
		`echo "$@" >> "${root}/gh.log"
if [ "$*" = "pr view 7 --json number,headRefName,isCrossRepository" ]; then
	echo '{"number":7,"headRefName":"feature","isCrossRepository":false}'
	exit
fi
[ "$1 $2" = "run list" ] || exit 1
case "$*" in
*"--branch main "*) cat "${root}/ci-main.json" ;;
*) cat "${root}/ci-branch.json" ;;
esac
`,
	);
	await ci(GREEN, GREEN);
});

afterEach(() => rm(root, { recursive: true, force: true }));

/**
 * A completed ship run with a commit on its branch, which serves `serves` when given: its ID, its branch, and the full
 * and short head.
 */
async function shipped(serves?: string): Promise<{ id: string; branch: string; head: string; short: string }> {
	const run = await workflows(["ship", ...(serves === undefined ? [] : ["--serves", serves]), "--json"], { cwd: repo });
	expect(run.code).toBe(0);
	const { change } = JSON.parse(run.stdout[1] ?? "{}").value;
	expect(change.repository).toBe(await realpath(repo));
	const { branch } = change;
	const head = git(repo, "rev-parse", branch);

	return { id: run.id ?? "", branch, head, short: git(repo, "rev-parse", "--short", head) };
}

/**
 * A thermoloop run with `argv` and `options` from the main checkout on `fix/x`, after a commit `fix: the thing` there:
 * its ID, its exit code, and the full and short head.
 */
async function reviewed(
	argv: string[],
	options: Omit<Parameters<typeof workflows>[1], "cwd"> = {},
): Promise<{ id: string; code: number; head: string; short: string }> {
	git(repo, "checkout", "-qb", "fix/x");
	await writeFile(join(repo, "fix.txt"), "fix\n");
	git(repo, "add", "fix.txt");
	git(repo, "commit", "-q", "-m", "fix: the thing");
	const head = git(repo, "rev-parse", "HEAD");
	const run = await workflows(["thermoloop", ...argv], { ...options, cwd: repo });

	return { id: run.id ?? "", code: run.code, head, short: git(repo, "rev-parse", "--short", head) };
}

/** `workflows land <change>` with a CI wait of 1 s, and its exit code and result. */
async function land(change: string) {
	const run = await workflows(["land", change, "--wait", "1", "--json"], { cwd: repo });

	return { code: run.code, result: JSON.parse(run.stdout[1] ?? "{}").value };
}

/** Commits `file` with `text` on `main` in the main checkout, pushes `main`, and returns the commit. */
async function commitOnMain(file: string, text: string): Promise<string> {
	await writeFile(join(repo, file), text);
	git(repo, "add", file);
	git(repo, "commit", "-q", "-m", `change ${file}`);
	git(repo, "push", "-q", "origin", "main");

	return git(repo, "rev-parse", "main");
}

/** `main` in the main checkout and on `origin`. */
const mains = () => [git(repo, "rev-parse", "main"), git(origin, "rev-parse", "main")];

const ghLog = () => readFile(join(root, "gh.log"), "utf8").catch(() => "");

/** Expects the end state of a landing of `run`: `main` at its head on both sides, and its branch and worktree gone. */
function expectLanded(run: { id: string; branch: string; head: string }): void {
	expect(mains()).toEqual([run.head, run.head]);
	expect(git(repo, "branch", "--list", run.branch)).toBe("");
	expect(git(origin, "branch", "--list", run.branch)).toBe("");
	expect(git(repo, "branch", "-r", "--list", `origin/${run.branch}`)).toBe("");
	expect(existsSync(worktreeAt(repo, run.id))).toBe(false);
}

describe("workflows land", () => {
	it("lands a green branch on main, deletes the branch and sweeps the run", async () => {
		const run = await shipped();

		const landed = await land(run.id);
		expect(landed).toEqual({
			code: 0,
			result: {
				status: "landed",
				head: run.short,
				change: { repository: await realpath(repo), branch: run.branch },
				report: [`landed ${SUBJECT} ${run.short}, CI passed on the branch and on main`],
			},
		});
		expectLanded(run);
		expect(git(repo, "rev-list", "--count", "main")).toBe("3");
		const log = await ghLog();
		expect(log).toContain(`run list --commit ${run.head} --branch ${run.branch} `);
		expect(log).toContain(`run list --commit ${run.head} --branch main `);
		const listed = JSON.parse((await workflows(["list", "--json"], { cwd: repo })).stdout[0] ?? "");
		expect(listed.find((row: { runId: string }) => row.runId === run.id)?.swept).toBe("landed");
	});

	it("lands a branch made by hand in a linked worktree, and removes the worktree", async () => {
		const path = join(root, "feature-tree");
		git(repo, "worktree", "add", "-q", "-b", "feature", path);
		await writeFile(join(path, "feature.txt"), "feature\n");
		git(path, "add", "feature.txt");
		git(path, "commit", "-q", "-m", SUBJECT);
		const head = git(path, "rev-parse", "HEAD");
		const short = git(path, "rev-parse", "--short", "HEAD");

		const landed = await land("feature");
		expect(landed).toEqual({
			code: 0,
			result: {
				status: "landed",
				head: short,
				change: { repository: await realpath(repo), branch: "feature" },
				report: [`landed ${SUBJECT} ${short}, CI passed on the branch and on main`],
			},
		});
		expect(mains()).toEqual([head, head]);
		expect(git(repo, "branch", "--list", "feature")).toBe("");
		expect(git(origin, "branch", "--list", "feature")).toBe("");
		expect(git(repo, "branch", "-r", "--list", "origin/feature")).toBe("");
		expect(existsSync(path)).toBe(false);
	});

	it("lands the head branch of a PR number", async () => {
		git(repo, "branch", "feature");
		git(repo, "checkout", "-q", "feature");
		await writeFile(join(repo, "feature.txt"), "feature\n");
		git(repo, "add", "feature.txt");
		git(repo, "commit", "-q", "-m", SUBJECT);
		git(repo, "checkout", "-q", "main");
		const head = git(repo, "rev-parse", "feature");
		const short = git(repo, "rev-parse", "--short", "feature");

		const landed = await land("7");
		expect([landed.code, landed.result.change, landed.result.report]).toEqual([
			0,
			{ repository: await realpath(repo), branch: "feature" },
			[`landed ${SUBJECT} ${short}, CI passed on the branch and on main`],
		]);
		expect(mains()).toEqual([head, head]);
		expect(git(repo, "branch", "--list", "feature")).toBe("");
	});

	it("refuses a red branch, and leaves main untouched on both sides", async () => {
		await ci(RED, GREEN);
		const run = await shipped();
		const before = mains();

		const refused = await land(run.id);
		expect([refused.code, refused.result.status, refused.result.report]).toEqual([
			1,
			"refused",
			[`refused at step 4: CI failed on ${run.branch} at ${run.short}: CI https://ci/2`],
		]);
		expect(mains()).toEqual(before);
		expect(await ghLog()).not.toContain("--branch main ");
		expect(existsSync(worktreeAt(repo, run.id))).toBe(true);
	});

	it("refuses a branch with no CI run after the wait", async () => {
		await ci("[]", GREEN);
		const run = await shipped();
		const before = mains();

		const refused = await land(run.id);
		expect([refused.code, refused.result.report]).toEqual([
			1,
			[`refused at step 4: no CI run for ${run.short} on ${run.branch} after 1 s`],
		]);
		expect(mains()).toEqual(before);
	});

	it("refuses a main checkout with uncommitted changes", async () => {
		const run = await shipped();
		await writeFile(join(repo, "README.md"), "changed\n");

		const refused = await land(run.id);
		expect([refused.code, refused.result.report]).toEqual([
			1,
			[`refused at step 2: the main checkout ${await realpath(repo)} has uncommitted changes`],
		]);
		expect(await ghLog()).toBe("");
	});

	it("refuses a main checkout behind origin/main", async () => {
		const run = await shipped();
		const other = join(root, "other");
		git(root, "clone", "-q", origin, other);
		await writeFile(join(other, "other.txt"), "other\n");
		git(other, "add", "other.txt");
		git(other, "commit", "-q", "-m", "other");
		git(other, "push", "-q", "origin", "main");
		const local = git(repo, "rev-parse", "--short", "main");
		const remote = git(origin, "rev-parse", "--short", "main");

		const refused = await land(run.id);
		expect([refused.code, refused.result.report]).toEqual([
			1,
			[`refused at step 2: main ${local} differs from origin/main ${remote}`],
		]);
		expect(git(origin, "branch", "--list", run.branch)).toBe("");
	});

	it("rebases a branch that is behind main, and lands it", async () => {
		const run = await shipped();
		const old = await commitOnMain("other.txt", "other\n");

		const landed = await land(run.id);
		const head = git(repo, "rev-parse", "main");
		const short = git(repo, "rev-parse", "--short", head);
		expect(landed).toEqual({
			code: 0,
			result: {
				status: "landed",
				head: short,
				change: { repository: await realpath(repo), branch: run.branch },
				report: [`landed ${SUBJECT} ${short}, CI passed on the branch and on main`],
			},
		});
		expect(head).not.toBe(run.head);
		expect(git(repo, "rev-parse", "main^")).toBe(old);
		expect(git(repo, "log", "--format=%s", `${old}..main`)).toBe(SUBJECT);
		expect(git(repo, "show", "main:feature.txt")).toBe("feature");
		expect(git(repo, "show", "main:other.txt")).toBe("other");
		expect(await ghLog()).toContain(`run list --commit ${head} --branch ${run.branch} `);
		expectLanded({ ...run, head });
	});

	it("refuses a branch that conflicts with main, and leaves the branch and its worktree as they were", async () => {
		const run = await shipped();
		await commitOnMain("feature.txt", "other\n");
		const before = mains();

		const refused = await land(run.id);
		expect([refused.code, refused.result.report]).toEqual([
			1,
			[`refused at step 2: ${run.branch} conflicts with main in feature.txt`],
		]);
		const worktree = worktreeAt(repo, run.id);
		expect(git(repo, "rev-parse", run.branch)).toBe(run.head);
		expect(git(worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/${run.branch}`);
		expect(git(worktree, "rev-parse", "HEAD")).toBe(run.head);
		expect(git(worktree, "status", "--porcelain")).toBe("");

		for (const name of ["rebase-merge", "rebase-apply"]) {
			expect(existsSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", name))).toBe(false);
		}

		const listed = git(repo, "worktree", "list", "--porcelain")
			.split("\n")
			.filter((line) => line.startsWith("worktree "));

		expect(listed).toEqual([`worktree ${await realpath(repo)}`, `worktree ${await realpath(worktree)}`]);
		expect(mains()).toEqual(before);
		expect(git(origin, "branch", "--list", run.branch)).toBe("");
	});

	it("rebases a branch with no worktree that is behind main, and lands it", async () => {
		git(repo, "branch", "feature");
		git(repo, "checkout", "-q", "feature");
		await writeFile(join(repo, "feature.txt"), "feature\n");
		git(repo, "add", "feature.txt");
		git(repo, "commit", "-q", "-m", SUBJECT);
		git(repo, "checkout", "-q", "main");
		const old = await commitOnMain("other.txt", "other\n");

		const landed = await land("feature");
		expect([landed.code, landed.result.status]).toEqual([0, "landed"]);
		const head = git(repo, "rev-parse", "main");
		expect(landed.result.head).toBe(git(repo, "rev-parse", "--short", head));
		expect(git(repo, "rev-parse", "main^")).toBe(old);
		expect(git(origin, "rev-parse", "main")).toBe(head);
		expect(git(repo, "branch", "--list", "feature")).toBe("");
	});

	it("lands a stopped campaign run, and refuses a change that is not there", async () => {
		const stopped = await workflows(["campaign"], { cwd: repo });
		expect(stopped.code).toBe(0);
		const branch = `campaign/${stopped.id}`;

		const worktree = git(repo, "worktree", "list", "--porcelain")
			.split("\n")
			.filter((line) => line.startsWith("worktree "))
			.at(-1)
			?.slice("worktree ".length);

		await writeFile(join(worktree ?? "", "campaign.txt"), "campaign\n");
		git(worktree ?? "", "add", "campaign.txt");
		git(worktree ?? "", "commit", "-q", "-m", SUBJECT);
		const head = git(repo, "rev-parse", branch);

		const landed = await land(stopped.id ?? "");
		expect([landed.code, landed.result.status, landed.result.change]).toEqual([
			0,
			"landed",
			{ repository: await realpath(repo), branch },
		]);
		expectLanded({ id: stopped.id ?? "", branch, head });

		const unknown = await land("nope");
		expect(unknown.result.report).toEqual([
			`refused at step 1: nope is no PR number, no branch of ${await realpath(repo)} and no completed run`,
		]);
	});

	it("lands an approved thermoloop run from the main checkout on its branch, and deletes the branch", async () => {
		const { id, code, head, short } = await reviewed(["--json"]);
		expect(code).toBe(0);

		const landed = await land(id);
		expect(landed).toEqual({
			code: 0,
			result: {
				status: "landed",
				head: short,
				change: { repository: await realpath(repo), branch: "fix/x" },
				report: [`landed fix: the thing ${short}, CI passed on the branch and on main`],
			},
		});
		expectLanded({ id, branch: "fix/x", head });
		expect(git(repo, "branch", "--show-current")).toBe("main");
	});

	it("refuses a thermoloop run on main, and leaves main untouched", async () => {
		await writeFile(join(repo, "fix.txt"), "fix\n");
		git(repo, "add", "fix.txt");
		git(repo, "commit", "-q", "-m", "fix: the thing");
		const run = await workflows(["thermoloop", "--base", "HEAD~1", "--json"], { cwd: repo });
		expect(run.code).toBe(0);
		const before = mains();

		const refused = await land(run.id ?? "");
		expect([refused.code, refused.result.report]).toEqual([1, ["refused at step 1: the branch is main"]]);
		expect(mains()).toEqual(before);
	});

	it("gives landed-red for a red main, names the failed run and reverts nothing", async () => {
		await ci(GREEN, RED);
		const run = await shipped();

		const red = await land(run.id);
		expect([red.code, red.result.status, red.result.report]).toEqual([
			1,
			"landed-red",
			[
				`landed-red ${SUBJECT} ${run.short}, CI passed on the branch; CI failed on main at ${run.short}: CI https://ci/2`,
			],
		]);
		expectLanded(run);
	});

	it("reports the head for the run, with the labels of the run", async () => {
		await setEntries({ labels: LABELS_ENTRY });
		const run = await shipped("item:1");

		const landed = await land(run.id);
		expect([landed.code, landed.result.report]).toEqual([
			0,
			[`landed ${SUBJECT} ${run.short}, CI passed on the branch and on main`],
		]);
		expectLanded(run);
		expect(await reportedEvents()).toEqual([{ labels: ["item:1"], refs: [`commit:${run.head}`] }]);
	});

	it("finishes on resume a landing that stopped after the push of main", async () => {
		const run = await shipped();
		const gate = await gateGit(root, `-C ${await realpath(repo)} push -q origin ${run.head}:refs/heads/main`);
		const interrupt = new AbortController();
		const pending = workflows(["land", run.id, "--wait", "1"], { cwd: repo, interrupt });

		await gate.reached();
		interrupt.abort();
		const first = await pending;
		await gate.open();
		expect(first.code).toBe(130);
		expect(git(origin, "rev-parse", "main")).toBe(run.head);
		expect(git(repo, "rev-parse", "main")).not.toBe(run.head);

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: repo });
		expect([resumed.code, resumed.stdout.slice(1)]).toEqual([
			0,
			[`landed ${SUBJECT} ${run.short}, CI passed on the branch and on main`],
		]);
		expectLanded(run);
	});
});
