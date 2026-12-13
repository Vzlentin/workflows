import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
	fake,
	FIX_COMMIT,
	git,
	progressOf,
	repository,
	runsOf,
	sandbox,
	statusesOf,
	forgetResults,
	workflows,
	worktreeAt,
} from "./support.ts";

let root: string;
let repo: string;
let start: string;

beforeEach(async () => {
	root = await sandbox();
	repo = join(root, "repo");
	start = await repository(repo);
	git(repo, "checkout", "-qb", "feature");
	await writeFile(join(repo, "README.md"), "# Demo\n\nHello world\n");
	git(repo, "commit", "-qam", "fix the typo");
});

afterEach(() => rm(root, { recursive: true, force: true }));

const ITEM = "Fix the README typo";

const THANKED = "# Demo\n\nHello world\nThanks.\n";

describe("workflows thermoloop", () => {
	it("reviews the branch from its merge base, and commits the fix of each round on it", async () => {
		const head = git(repo, "rev-parse", "HEAD");

		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(report).toEqual([`approved ${ITEM} in 2 rounds, ${git(repo, "rev-parse", "--short", "HEAD")}`]);
		expect(result).toMatchObject({
			status: "approved",
			rounds: 2,
			memory: ["#0 reviewer r1: Findings 1: one word changes.", "#1 implementer r2: Implement 1: README.md had wrold."],
			change: { repository: await realpath(repo), branch: "feature" },
		});
		expect(progressOf(run.stderr)).toEqual([
			"✓ round 1/3: review",
			"  FIX",
			"✓ round 2/3: implement",
			"  +1 -0 in 1 file",
			"✓ round 2/3: review",
			"  SHIP",
		]);
		expect(statusesOf(run.stderr)).toEqual(["round 1/3: review", "round 2/3: implement", "round 2/3: review", "-"]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings", "implement", "review"]);

		// The first round reviews the commits of the branch, with no plan and no reply, and numbers its findings.
		const dir = join(root, "state", "workflows", "runs", run.id ?? "");
		const patch = join(dir, "round-1.patch");
		expect(run.model.find("review")?.prompt).toMatch(
			new RegExp(
				`## item\\n${ITEM}\\n\\n## change\\n${patch}\\n\\n## scope\\nCheck the change in this order[^\\n]*\\(1\\) completeness against the work item[^\\n]*\\(2\\) correctness[^\\n]*\\(3\\) structural simplification[^\\n]*Number the findings F1\\.\\.Fn\\.\\n\\nWhen you are done`,
			),
		);
		expect(await readFile(patch, "utf8")).toContain("+Hello world\n");
		// The second round reviews the full change from the start with the findings ledger, the reply and its limits.
		const second = join(dir, "round-2.patch");
		const review = run.model.find("review", 1)?.prompt ?? "";
		expect(review).toContain(
			`## change\n${second}\n\n## findings\nFindings 1: replace wrold with world in README.md.\n\n## reply\nI fixed the typo in README.md.\n\n## scope\nReview the full change from the start commit, round-2.patch, `,
		);
		expect(review).toContain("Structural taste is closed after round 1");
		expect(review).toContain(
			"Answer FIX only for (a) an Fi of the findings that is not resolved, (b) a concrete bug or regression anywhere in the change, with its file:line evidence or a failing repro or test, or (c) a requirement of the work item that is not built.",
		);
		expect(review).toContain(
			"When the reply rebuts a finding with file:line or test evidence and you still disagree, answer ESCALATE at once, not FIX",
		);
		expect(review).not.toMatch(/fix\.patch|settled\./);
		const full = await readFile(second, "utf8");
		expect(full).toContain("-Hello wrold\n");
		expect(full).toContain("+Thanks.\n");
		expect((await readdir(dir)).filter((name) => name.endsWith(".patch")).sort()).toEqual([
			"round-1.patch",
			"round-2.patch",
		]);
		expect(run.model.find("implement")?.prompt).toContain("## findings\nFindings 1: ");

		// The run opens its own memory, and the review of each later round gets the notes.
		const memory = join(runsOf(root), run.id ?? "", "memory");
		expect(await readFile(join(memory, "notes.txt"), "utf8")).toMatch(/^#0 reviewer r1: Findings 1: /);
		expect(run.model.find("review")?.prompt).not.toContain("## memory");
		expect(run.model.find("review", 1)?.prompt).toMatch(
			/^## memory\n#0 reviewer r1: Findings 1: one word changes\.\n#1 implementer r2: Implement 1: README\.md had wrold\.\n\nPerform/,
		);

		expect(git(repo, "branch", "--show-current")).toBe("feature");
		expect(git(repo, "log", "--format=%s", `${start}..HEAD`)).toBe(`${FIX_COMMIT.subject}\nfix the typo`);
		expect(git(repo, "rev-parse", "HEAD^")).toBe(head);
		expect(await readFile(join(repo, "README.md"), "utf8")).toBe(THANKED);
	});

	it("keeps the plan of its caller in every round, and gives the implementer the findings of the last review", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "caller.js"),
			[
				"export const meta = { exit: { stopped: 0 } }",
				'const start = await sh(["git", "rev-parse", "HEAD^"])',
				`return await run("thermoloop", { start, item: ${JSON.stringify(ITEM)}, plan: "Contract: say world.", rounds: 2 })`,
			].join("\n"),
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "caller");

		const run = await workflows(["caller", "--json"], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "FIX"] },
		});

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({
			status: "stopped",
			rounds: 2,
			handoff: "Contract: say world.\n\n## findings\nFindings 1: replace wrold with world in README.md.",
			findings: "Findings 2: replace wrold with world in README.md.",
		});
		expect(result).not.toHaveProperty("reason");
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings", "implement", "review", "findings"]);
		// The findings of the last round go to a person, not to a next round.
		expect(run.model.find("findings", 1)?.prompt).toMatch(
			/^Give every finding of your review, each with its fix\. No round fixes them: a person reads them\.\n\nWhen you are done, answer with respond: text is the findings, /,
		);
		expect(run.model.find("findings", 1)?.prompt).not.toContain("`reason`");
		expect(run.model.find("review", 1)?.prompt).toContain("## plan\nContract: say world.\n");
		expect(run.model.find("implement")?.prompt).toContain(
			"## plan\nContract: say world.\n\n## findings\nFindings 1: replace wrold with world in README.md.",
		);
	});

	it("reviews and fixes the branch of the repository of --repo from another directory", async () => {
		const run = await workflows(["thermoloop", "--repo", "repo", "--item", ITEM], {
			cwd: root,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(0);
		expect(run.stdout[1]).toBe(`approved ${ITEM} in 2 rounds, ${git(repo, "rev-parse", "--short", "HEAD")}`);
		expect(git(repo, "log", "--format=%s", `${start}..HEAD`)).toBe(`${FIX_COMMIT.subject}\nfix the typo`);
		expect(await readFile(join(repo, "README.md"), "utf8")).toBe(THANKED);
	});

	it("commits each fix round with the Conventional Commit subject and the body that the implementer writes", async () => {
		const fix = { subject: "fix(readme): thank the reader", body: "The review asked for a thank-you line." };

		const run = await workflows(["thermoloop", "--item", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"], fixes: [fix] },
		});

		expect(run.code).toBe(0);
		expect(git(repo, "log", "--format=%s", `${start}..HEAD`)).toBe(`${fix.subject}\nfix the typo`);
		expect(git(repo, "log", "-1", "--format=%B")).toBe(`${fix.subject}\n\n${fix.body}`);
		const subjects = git(repo, "log", "--format=%s", `${start}..HEAD`).split("\n");
		expect(subjects.filter((subject) => /^round \d+$/.test(subject))).toEqual([]);
		expect(run.model.find("implement")?.prompt).toContain("`subject` is the commit subject of your change");
	});

	it("commits a fix round as fix: <item subject> when the implementer's subject is not a Conventional Commit", async () => {
		const run = await workflows(["thermoloop", "--item", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"], fixes: [{ subject: "round 2", body: "" }] },
		});

		expect(run.code).toBe(0);
		expect(git(repo, "log", "-1", "--format=%B")).toBe("fix: fix the README typo");
	});

	it("keeps plain notes, and prints no install warning", async () => {
		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(0);
		expect(run.stderr.join("\n")).not.toMatch(/Install it with|install\.sh/);

		const notes = [
			"#0 reviewer r1: Findings 1: one word changes.",
			"#1 implementer r2: Implement 1: README.md had wrold.",
		];

		expect(JSON.parse(run.stdout[1] ?? "").value.memory).toEqual(notes);
		const memory = join(runsOf(root), run.id ?? "", "memory");
		expect(await readFile(join(memory, "notes.txt"), "utf8")).toBe(`${notes.join("\n")}\n`);
		expect(run.model.find("review", 1)?.prompt).toMatch(new RegExp(`^## memory\\n${notes.join("\\n")}\\n\\nPerform`));
	});

	it("adds a plain note once when its add runs again at resume", async () => {
		const first = await workflows(["thermoloop", "--item", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"], interruptAt: { kind: "implement", nth: 1 } },
		});

		expect(first.code).toBe(130);
		const notes = join(runsOf(root), first.id ?? "", "memory", "notes.txt");
		expect(await readFile(notes, "utf8")).toBe("#0 reviewer r1: Findings 1: one word changes.\n");

		// The add ran, but its result is not saved, as after a stop between the two.
		expect(forgetResults("sh", "reviewer r1: Findings 1")).toBe(1);

		const resumed = await workflows(["resume", first.id ?? ""], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["SHIP"] },
		});

		expect(resumed.code).toBe(0);
		expect(await readFile(notes, "utf8")).toBe(
			"#0 reviewer r1: Findings 1: one word changes.\n#1 implementer r2: Implement 1: README.md had wrold.\n",
		);
	});

	it("escalates on ESCALATE with exit 1, the reason and the findings, and runs no fix round", async () => {
		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["ESCALATE"] },
		});

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const reason = "Reason 1: the item does not say which word.";
		const findings = "Findings 1: replace wrold with world in README.md.";
		expect(result).toMatchObject({ status: "escalated", rounds: 1, reason, findings });
		expect(report).toEqual([`escalated ${ITEM} after 1 rounds`, reason, findings]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings"]);
		expect(run.model.find("findings")?.prompt).toMatch(
			/^Give every finding of your review, each with its fix\. No round fixes them: a person reads them\.\n\n[\s\S]* `reason` is the decision or the change outside the work item that a person must give, or the contested rebuttal: the finding, the evidence of the reply and why you disagree, in one line\./,
		);
		expect(git(repo, "log", "--format=%s", `${start}..HEAD`)).toBe("fix the typo");
	});

	it("stops after --rounds rounds with exit 1, and refuses a branch with no change", async () => {
		const stopped = await workflows(["thermoloop", "--rounds", "1", "--item", ITEM], {
			cwd: repo,
			script: { verdicts: ["FIX"] },
		});

		expect([stopped.code, stopped.stdout.slice(1)]).toEqual([
			1,
			[`stopped ${ITEM} after 1 rounds`, "Findings 1: replace wrold with world in README.md."],
		]);

		git(repo, "checkout", "-q", "main");
		const empty = await workflows(["thermoloop", "--item", ITEM], { cwd: repo });
		expect(empty.code).toBe(1);
		expect(empty.stderr).toContain(`failed ${ITEM}: no change from main`);
		expect(empty.model.calls).toEqual([]);
	});

	it("is blocked when a fix round changes nothing, and reviews no empty fix", async () => {
		const run = await workflows(["thermoloop", "--item", ITEM], {
			cwd: repo,
			script: { edits: [undefined], verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(1);
		expect(run.stdout.slice(1)).toEqual([`blocked ${ITEM} after 2 rounds`, "I found nothing to change."]);
		expect(run.model.count("review")).toBe(1);
	});

	it("refuses rounds that are not a positive integer", async () => {
		for (const rounds of ["0", "1.5"]) {
			const run = await workflows(["thermoloop", "--rounds", rounds, "--item", ITEM], { cwd: repo });

			expect([run.code, run.stderr[0]]).toEqual([2, "workflows: --rounds must be a positive integer"]);
			expect(run.model.calls).toEqual([]);
		}
	});

	it("takes the pull request of the branch as the intent, from an empty stdin", async () => {
		await fake(
			root,
			"gh",
			`echo "$@" >> "${root}/gh.log"
[ "$*" = "pr view feature --json title,body" ] || exit 1
echo '{"title":"Fix the typo of the README","body":"It says wrold."}'
`,
		);

		const run = await workflows(["thermoloop"], { cwd: repo, stdin: "", script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.stdout.slice(1)).toEqual([
			`approved Fix the typo of the README in 1 rounds, ${git(repo, "rev-parse", "--short", "HEAD")}`,
		]);
		expect(run.model.find("review")?.prompt).toContain("## item\n# Fix the typo of the README\n\nIt says wrold.\n\n");

		// The intent names the run, also without a work item.
		const listed = await workflows(["list"], { cwd: repo });
		expect(listed.stdout).toEqual([`${run.id} thermoloop done, result approved exit 0 Fix the typo of the README`]);
		const shown = await workflows(["show", run.id ?? ""], { cwd: repo });
		expect(shown.stdout[0]).toBe(`run ${run.id} thermoloop done, result approved exit 0 Fix the typo of the README`);
	});

	it("keeps the commit messages as the intent on resume when gh failed at the start", async () => {
		await fake(
			root,
			"gh",
			`echo "$@" >> "${root}/gh.log"
[ -f "${root}/gh.flag" ] || { touch "${root}/gh.flag"; exit 1; }
echo '{"title":"Fix the typo of the README","body":"It says wrold."}'
`,
		);

		const run = await workflows(["thermoloop"], {
			cwd: repo,
			stdin: "",
			script: { verdicts: ["SHIP"], failAt: { kind: "review", nth: 1 } },
		});

		expect(run.code).toBe(1);

		const resumed = await workflows(["resume", run.id ?? ""], { cwd: repo, script: { verdicts: ["SHIP"] } });
		expect(resumed.code).toBe(0);
		expect(resumed.model.find("review")?.prompt).toContain("## item\nfix the typo");
		expect((await readFile(join(root, "gh.log"), "utf8")).trim().split("\n")).toHaveLength(1);
	});

	it("commits the changes of the checkout as wip, and reviews a ref with the commit messages as the intent", async () => {
		await writeFile(join(repo, "NOTES.md"), "notes\n");

		const run = await workflows(["thermoloop", "HEAD~1"], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(git(repo, "log", "--format=%s", `${start}..HEAD`)).toBe("wip\nfix the typo");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(run.stdout.slice(1)).toEqual([
			`approved fix the typo in 1 rounds, ${git(repo, "rev-parse", "--short", "HEAD")}`,
		]);
		expect(run.model.find("review")?.prompt).toContain("## item\nfix the typo\n\nwip\n\n");
		const patch = join(runsOf(root), run.id ?? "", "round-1.patch");
		expect(await readFile(patch, "utf8")).toContain("+notes\n");
		expect(await readFile(patch, "utf8")).toContain("+Hello world\n");
	});

	it("reviews a range on a branch that no worktree has in a worktree of its own", async () => {
		git(repo, "checkout", "-q", "main");
		const tip = git(repo, "rev-parse", "feature");

		const run = await workflows(["thermoloop", "--json", "main..feature"], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(0);
		const { value, report } = JSON.parse(run.stdout[1] ?? "");
		expect(value.change).toEqual({ repository: await realpath(repo), branch: "feature" });
		const path = String(report.at(-1)).slice("worktree ".length);
		expect(report).toEqual([
			`approved fix the typo in 2 rounds, ${git(repo, "rev-parse", "--short", "feature")}`,
			`worktree ${path}`,
		]);
		expect(dirname(path)).toBe(dirname(worktreeAt(repo, run.id)));
		expect(git(path, "branch", "--show-current")).toBe("feature");
		expect(git(repo, "log", "--format=%s", `${tip}..feature`)).toBe(FIX_COMMIT.subject);
		expect(await readFile(join(path, "README.md"), "utf8")).toBe(THANKED);
		// The checkout of the start stays as it was.
		expect([git(repo, "branch", "--show-current"), git(repo, "rev-parse", "HEAD")]).toEqual(["main", start]);
		expect(await readFile(join(repo, "README.md"), "utf8")).toBe("# Demo\n\nHello wrold\n");

		// A branch that another worktree has checked out runs there.
		const again = await workflows(["thermoloop", "--json", "main..feature"], { cwd: repo });
		expect(again.code).toBe(0);
		expect(JSON.parse(again.stdout[1] ?? "").report.at(-1)).toBe(`worktree ${path}`);

		// A worktree of the branch with changes that are not committed stops the run.
		await writeFile(join(path, "notes.md"), "draft\n");
		const dirty = await workflows(["thermoloop", "main..feature"], { cwd: repo });
		expect(dirty.code).toBe(1);
		expect(dirty.stderr).toContain(`failed thermoloop: the worktree ${path} of feature has uncommitted changes`);
	});

	it("reviews a bare branch here, in a worktree of its own, then in the worktree that has it", async () => {
		// The current branch runs here.
		const here = await workflows(["thermoloop", "--json", "feature"], { cwd: repo });

		expect(here.code).toBe(0);
		const local = JSON.parse(here.stdout[1] ?? "");
		expect(local.report).toEqual([`approved fix the typo in 1 rounds, ${git(repo, "rev-parse", "--short", "HEAD")}`]);
		expect(local.value.change).toEqual({ repository: await realpath(repo), branch: "feature" });

		// A branch that no worktree has runs in a worktree of its own.
		git(repo, "checkout", "-q", "main");
		const own = await workflows(["thermoloop", "--json", "feature"], { cwd: repo });

		expect(own.code).toBe(0);
		const path = String(JSON.parse(own.stdout[1] ?? "").report.at(-1)).slice("worktree ".length);
		expect(dirname(path)).toBe(dirname(worktreeAt(repo, own.id)));
		expect(git(path, "branch", "--show-current")).toBe("feature");
		expect([git(repo, "branch", "--show-current"), git(repo, "rev-parse", "HEAD")]).toEqual(["main", start]);

		// A branch that another worktree has checked out runs there.
		const there = await workflows(["thermoloop", "--json", "feature"], { cwd: repo });

		expect(there.code).toBe(0);
		expect(JSON.parse(there.stdout[1] ?? "").report.at(-1)).toBe(`worktree ${path}`);
	});

	it("chains a thermoloop on the branch of a change that has no worktree of its own", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "caller.js"),
			[
				"export const meta = { exit: { approved: 0 } }",
				'const first = await run("thermoloop", {})',
				'const again = await run("thermoloop", { change: first.change.branch })',
				"return { ...again, first: first.change }",
			].join("\n"),
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "caller");
		const run = await workflows(["caller", "--json"], { cwd: repo });

		expect(run.code).toBe(0);
		const { value, report } = JSON.parse(run.stdout[1] ?? "");
		expect(value.status).toBe("approved");
		expect(value.first).toEqual({ repository: await realpath(repo), branch: "feature" });
		expect(value.change).toEqual(value.first);
		expect(report.join("\n")).not.toContain("worktree ");
	});

	it("fetches a pull request that is not here, and fixes it in a worktree of its own", async () => {
		const origin = join(root, "origin.git");
		git(root, "clone", "-q", "--bare", repo, origin);
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "feature:refs/pull/74/head");
		git(repo, "checkout", "-q", "main");
		git(repo, "branch", "-q", "-D", "feature");

		await fake(
			root,
			"gh",
			`echo "$@" >> "${root}/gh.log"
[ "$*" = "pr view 74 --json number,title,body,headRefName,baseRefName,isCrossRepository" ] || exit 1
echo '{"number":74,"title":"Fix the README typo","body":"It says wrold.","headRefName":"fix-readme","baseRefName":"main","isCrossRepository":false}'
`,
		);

		const run = await workflows(["thermoloop", "--json", "74"], {
			cwd: repo,
			script: { edits: [THANKED], verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(0);
		const { report } = JSON.parse(run.stdout[1] ?? "");
		const path = String(report.at(-1)).slice("worktree ".length);
		expect(report).toEqual([
			`approved ${ITEM} in 2 rounds, ${git(repo, "rev-parse", "--short", "fix-readme")}`,
			`worktree ${path}`,
		]);
		expect(run.model.find("review")?.prompt).toContain(`## item\n# ${ITEM}\n\nIt says wrold.\n\n`);
		expect(git(path, "branch", "--show-current")).toBe("fix-readme");
		expect(git(repo, "log", "--format=%s", `${start}..fix-readme`)).toBe(`${FIX_COMMIT.subject}\nfix the typo`);
		expect([git(repo, "branch", "--show-current"), git(repo, "rev-parse", "HEAD")]).toEqual(["main", start]);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	it("moves the branch of a pull request to its fetched head when it is behind, and fails when it diverged", async () => {
		const origin = join(root, "origin.git");
		git(root, "clone", "-q", "--bare", repo, origin);
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "feature:refs/pull/74/head");
		const head = git(repo, "rev-parse", "feature");
		git(repo, "checkout", "-q", "main");
		git(repo, "branch", "-q", "-D", "feature");
		await fake(
			root,
			"gh",
			`echo '{"number":74,"title":"Fix the README typo","body":"It says wrold.","headRefName":"fix-readme","baseRefName":"main","isCrossRepository":false}'`,
		);

		// A branch with a commit that the pull request does not have has diverged from it.
		git(repo, "checkout", "-qb", "fix-readme");
		await writeFile(join(repo, "OTHER.md"), "other\n");
		git(repo, "add", "OTHER.md");
		git(repo, "commit", "-qm", "other");
		git(repo, "checkout", "-q", "main");
		const diverged = await workflows(["thermoloop", "74"], { cwd: repo });
		expect([diverged.code, diverged.stderr[0]]).toEqual([
			1,
			"failed thermoloop: fix-readme has diverged from PR #74; rebase it or delete it",
		]);

		// A branch that an earlier fetch left behind the pull request moves to its head.
		git(repo, "branch", "-f", "fix-readme", start);
		const run = await workflows(["thermoloop", "--json", "74"], { cwd: repo, script: { verdicts: ["SHIP"] } });
		expect(run.code).toBe(0);
		const path = String(JSON.parse(run.stdout[1] ?? "").report.at(-1)).slice("worktree ".length);
		expect(git(repo, "rev-parse", "fix-readme")).toBe(head);

		// A branch that is behind and checked out in a worktree stays as it is.
		git(path, "reset", "-q", "--hard", start);
		const behind = await workflows(["thermoloop", "74"], { cwd: repo });
		expect([behind.code, behind.stderr[0]]).toEqual([
			1,
			`failed thermoloop: fix-readme is behind PR #74 and checked out at ${path}; update it there`,
		]);
		expect(git(repo, "rev-parse", "fix-readme")).toBe(start);
	});
});

/** The change of a planted branch: files and their new text, deleted files, and renames `[from, to]`. */
type Plant = {
	readonly write?: Record<string, string>;
	readonly remove?: readonly string[];
	readonly rename?: readonly (readonly [string, string])[];
};

async function writeFiles(files: Record<string, string>): Promise<void> {
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(repo, path)), { recursive: true });
		await writeFile(join(repo, path), text);
	}
}

/** A branch `name` from main, with one commit of `change`. `base` is committed on main first. */
async function planted(name: string, change: Plant, base: Record<string, string> = {}): Promise<void> {
	git(repo, "checkout", "-q", "main");
	await writeFiles(base);
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "--allow-empty", "-m", `base of ${name}`);
	git(repo, "checkout", "-qb", name);
	await writeFiles(change.write ?? {});

	for (const path of change.remove ?? []) git(repo, "rm", "-q", path);

	for (const [from, to] of change.rename ?? []) {
		await mkdir(dirname(join(repo, to)), { recursive: true });
		git(repo, "mv", from, to);
	}

	git(repo, "add", "-A");
	git(repo, "commit", "-qm", `change of ${name}`);
}

describe("the germline tripwire of workflows thermoloop", () => {
	it("escalates a lint config edit that the work item does not allow on round 1, with no model call", async () => {
		await planted("lint", { write: { "vite.config.ts": "export default {}\n" } });

		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { verdicts: ["SHIP"] },
		});

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const reason = "the change edits selector paths that the work item does not allow: vite.config.ts";
		const findings = "vite.config.ts matches the selector vite.config.ts, and the work item does not allow it.";
		expect(result).toMatchObject({ status: "escalated", rounds: 1, reason, findings, handoff: "" });
		expect(report).toEqual([`escalated ${ITEM} after 1 rounds`, reason, findings]);
		expect(run.model.calls).toEqual([]);
		expect(progressOf(run.stderr)).toEqual(["✓ round 1/3: review", "  ESCALATE"]);
		const dir = join(root, "state", "workflows", "runs", run.id ?? "");
		expect((await readdir(dir)).filter((name) => name.endsWith(".patch"))).toEqual([]);
	});

	it("escalates a change to each selector pattern, a deletion and a rename into or out of one", async () => {
		const cases: readonly [string, Plant, Record<string, string>, string][] = [
			["oxlint", { write: { "tools/oxlint/rules/deep/rule.js": "x\n" } }, {}, "tools/oxlint/rules/deep/rule.js"],
			["vite", { write: { "vite.config.ts": "x\n" } }, {}, "vite.config.ts"],
			["github", { write: { ".github/workflows/ci.yml": "x\n" } }, {}, ".github/workflows/ci.yml"],
			["prompts", { write: { "workflows/prompts/review.md": "x\n" } }, {}, "workflows/prompts/review.md"],
			["agents", { write: { "AGENTS.md": "x\n" } }, {}, "AGENTS.md"],
			[
				"deleted",
				{ remove: ["workflows/prompts/old.md"] },
				{ "workflows/prompts/old.md": "old\n" },
				"workflows/prompts/old.md",
			],
			[
				"into",
				{ rename: [["docs/rule.js", "tools/oxlint/rule.js"]] },
				{ "docs/rule.js": "rule\n" },
				"tools/oxlint/rule.js",
			],
			["out", { rename: [[".github/ci.yml", "docs/ci.yml"]] }, { ".github/ci.yml": "ci\n" }, ".github/ci.yml"],
		];

		for (const [name, change, base, path] of cases) {
			await planted(name, change, base);

			const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
				cwd: repo,
				script: { verdicts: ["SHIP"] },
			});

			expect([name, run.code, run.model.calls.length]).toEqual([name, 1, 0]);
			const { value: result } = JSON.parse(run.stdout[1] ?? "");
			expect(result.status).toBe("escalated");
			expect(result.reason).toBe(`the change edits selector paths that the work item does not allow: ${path}`);
			expect(result.findings).toContain(`${path} matches the selector`);
		}
	});

	it("escalates before the review of round 2 when the fix round edits a selector path", async () => {
		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { edits: ["export default {}\n"], editPath: "vite.config.ts", verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(1);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({
			status: "escalated",
			rounds: 2,
			reason: "the change edits selector paths that the work item does not allow: vite.config.ts",
		});
		expect(result.findings).toContain("vite.config.ts matches the selector vite.config.ts");
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings", "implement"]);
		expect(progressOf(run.stderr).slice(-2)).toEqual(["✓ round 2/3: review", "  ESCALATE"]);
	});

	it("reviews a selector change that the work item allows, and escalates the near misses", async () => {
		const cases: readonly [string, string, string, number][] = [
			["named", "vite.config.ts", "Turn off a rule in vite.config.ts.", 0],
			["pattern", "tools/oxlint/rules/a.js", "Change the rules in `tools/oxlint/**`.", 0],
			["folder", ".github/workflows/ci.yml", "Edit .github/workflows/ to run the tests.", 0],
			["children", "tools/oxlint/rules/b.js", "Edit tools/oxlint/rules/* for the new rule.", 0],
			["flag", "AGENTS.md", "Fix the typo. allow-selectors", 0],
			["phrase", "workflows/prompts/review.md", "Authorize editing the germline for the review prompt.", 0],
			["other folder", "vite.config.ts", "Fix docs/vite.config.ts.", 1],
			["longer name", "vite.config.ts", "Remove vite.config.ts.bak.", 1],
			["sibling", "tools/oxlint/rules/b.js", "Fix tools/oxlint/rules/a.js.", 1],
			["nested children", "tools/oxlint/rules/deep/c.js", "Edit tools/oxlint/rules/* for the new rule.", 1],
			["prose", "AGENTS.md", "Allow selectors in the query API.", 1],
			["negated", "AGENTS.md", "Do not allow changing selectors.", 1],
		];

		for (const [name, path, item, code] of cases) {
			await planted(name.replace(" ", "-"), { write: { [path]: "x\n" } });
			const run = await workflows(["thermoloop", "--item", item], { cwd: repo, script: { verdicts: ["SHIP"] } });

			expect([name, run.code, run.model.calls.map((call) => call.kind)]).toEqual([
				name,
				code,
				code === 0 ? ["review"] : [],
			]);
		}
	});

	it("reviews changes outside the selector paths as before", async () => {
		await planted("outside", {
			write: { "sub/AGENTS.md": "x\n", "src/vite.config.ts": "x\n", "docs/github.md": "x\n" },
		});

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
	});
});

const RACE_OPEN = "refuses the end of an open parley when a round adds an open ask after its asks drop";
const RACE_TWO = "refuses the second of two ends of the same contract when the first ends it after its read";

/** A test file with the imports `imports` and the `it` calls of `names`. */
function suite(imports: readonly string[], names: readonly string[]): string {
	const lines = imports.map((spec) => `import { thing } from "${spec}";`);
	const cases = names.map((name) => `\tit("${name}", async () => {\n\t\texpect(thing).toBeDefined();\n\t});`);

	return `${lines.join("\n")}\nimport { describe, expect, it } from "vite-plus/test";\n\ndescribe("suite", () => {\n${cases.join("\n\n")}\n});\n`;
}

/** The `## findings` section of a review prompt, up to the next section. */
function findingsOf(prompt: string): string | undefined {
	return /## findings\n([\s\S]*?)\n\n## /.exec(prompt)?.[1];
}

const CHECK_F0 =
	"The findings start with F0 findings: tests that the change deletes while their target file still exists. Check each F0: confirm that the tested behavior is gone by design, or report a finding to restore the test.";

describe("the deleted-test check of workflows thermoloop", () => {
	it("gives the round 1 review an F0 for each deleted race test of the planted P2 change, with no model call", async () => {
		const parleys = "../src/projects/parleys.ts";
		const kept = "ends an open parley atomically";
		await planted(
			"p2",
			{
				write: {
					"src/projects/parleys.ts": "export const thing = 2;\n",
					"test/parley.test.ts": suite([parleys], [kept]),
				},
			},
			{
				"src/projects/parleys.ts": "export const thing = 1;\n",
				"test/parley.test.ts": suite([parleys], [kept, RACE_OPEN, RACE_TWO]),
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		const prompt = run.model.find("review")?.prompt ?? "";
		expect(findingsOf(prompt)).toBe(
			[
				`F0: deleted test "${RACE_OPEN}" in test/parley.test.ts; target src/projects/parleys.ts still exists.`,
				`F0: deleted test "${RACE_TWO}" in test/parley.test.ts; target src/projects/parleys.ts still exists.`,
			].join("\n"),
		);
		expect(prompt).toContain(`Number the findings F1..Fn. ${CHECK_F0}\n\nWhen you are done`);
	});

	it("gives no F0 for a test deleted with its target file", async () => {
		await planted(
			"gone",
			{ write: { "test/foo.test.ts": suite(["./support.ts", "../src/foo.ts"], ["keeps"]) }, remove: ["src/foo.ts"] },
			{
				"src/foo.ts": "export const thing = 1;\n",
				"test/support.ts": "export const thing = 1;\n",
				"test/foo.test.ts": suite(["./support.ts", "../src/foo.ts"], ["keeps", "drops"]),
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		const prompt = run.model.find("review")?.prompt ?? "";
		expect(prompt).not.toContain("F0");
		expect(findingsOf(prompt)).toBeUndefined();
	});

	it("gives an F0 for each test of a deleted test file whose target file still exists", async () => {
		const file =
			'import { double } from "../src/bar.js";\nimport { expect, it, test } from "vite-plus/test";\n\n' +
			'it.each([1, 2])("doubles %i", (n) => {\n\texpect(double(n)).toBe(n * 2);\n});\n\n' +
			'test("doubles zero", () => {\n\texpect(/0/.test(String(double(0)))).toBe(true);\n});\n';

		await planted(
			"whole",
			{ remove: ["test/bar.test.ts"] },
			{ "src/bar.ts": "export const double = (n: number) => n * 2;\n", "test/bar.test.ts": file },
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(
			[
				'F0: deleted test "doubles %i" in test/bar.test.ts; target src/bar.ts still exists.',
				'F0: deleted test "doubles zero" in test/bar.test.ts; target src/bar.ts still exists.',
			].join("\n"),
		);
	});

	it("reads the tests and imports of a deleted test file past type arguments, comments and regexes in templates", async () => {
		const file =
			'import {\n\t// don\'t remove: the tests need it\n\tutil,\n} from "../src/lib/util.js";\n' +
			'import { describe, expect, it, test } from "vite-plus/test";\n\n' +
			'describe("label", () => {\n' +
			'\tconst label = (n: number) => `n ${n} is ${/"/.test(String(n)) ? "quoted" : "plain"}`;\n\n' +
			'\tit("labels one", () => {\n\t\texpect(label(1)).toBe("n 1 is plain");\n\t});\n});\n\n' +
			'it.each<number>([1, 2])("labels %i", (n) => {\n\texpect(util(n)).toBe(String(n));\n});\n\n' +
			'test("labels zero", () => {\n\texpect(label(0)).toBe("n 0 is plain");\n});\n';

		await planted(
			"parse",
			{ remove: ["test/parse.test.ts"] },
			{ "src/lib/util.ts": "export const util = String;\n", "test/parse.test.ts": file },
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(
			[
				'F0: deleted test "labels one" in test/parse.test.ts; target src/lib/util.ts still exists.',
				'F0: deleted test "labels %i" in test/parse.test.ts; target src/lib/util.ts still exists.',
				'F0: deleted test "labels zero" in test/parse.test.ts; target src/lib/util.ts still exists.',
			].join("\n"),
		);
	});

	it("takes no import in a template string as a target of a deleted test", async () => {
		const file =
			'import { gen } from "../src/gen.ts";\nimport { expect, it } from "vite-plus/test";\n\n' +
			'const fixture = `\nimport { other } from "../src/other.ts";\n`;\n\n' +
			'it("generates", () => {\n\texpect(gen(fixture)).toBe(fixture);\n});\n';

		await planted(
			"fixture",
			{ remove: ["test/gen.test.ts", "src/gen.ts"] },
			{
				"src/gen.ts": "export const gen = String;\n",
				"src/other.ts": "export const other = 1;\n",
				"test/gen.test.ts": file,
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.find("review")?.prompt).not.toContain("F0");
	});

	it("checks the deleted tests again in round 2, before the findings ledger", async () => {
		const before = suite(["../src/foo.ts"], ["keeps", "drops"]);
		const base = { "src/foo.ts": "export const thing = 1;\n", "test/foo.test.ts": before };
		const f0 = 'F0: deleted test "drops" in test/foo.test.ts; target src/foo.ts still exists.';

		const cases: readonly [string, string, string][] = [
			["restored", "test/foo.test.ts", before],
			["kept-deleted", "README.md", THANKED],
		];

		for (const [name, editPath, edit] of cases) {
			await planted(name, { write: { "test/foo.test.ts": suite(["../src/foo.ts"], ["keeps"]) } }, base);

			const run = await workflows(["thermoloop", "--item", ITEM], {
				cwd: repo,
				script: { edits: [edit], editPath, verdicts: ["FIX", "SHIP"] },
			});

			expect([name, run.code]).toEqual([name, 0]);
			expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings", "implement", "review"]);
			expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(f0);
			const second = run.model.find("review", 1)?.prompt ?? "";
			const ledger = findingsOf(second) ?? "";
			expect(ledger).toMatch(/(?:^|\n)Findings 1: /);

			if (name === "restored") {
				expect(second).not.toContain("F0");
				expect(ledger.startsWith("Findings 1: ")).toBe(true);
			} else {
				expect(ledger.startsWith(`${f0}\n\nFindings 1: `)).toBe(true);
				expect(second).toContain(`no fix round settles a contested rebuttal. ${CHECK_F0}\n\nWhen you are done`);
			}
		}
	});

	it("gives no F0 for a change that edits and adds tests without deleting one", async () => {
		await planted(
			"added",
			{
				write: {
					"src/foo.ts": "export const thing = 2;\n",
					"test/foo.test.ts": suite(["../src/foo.ts"], ["keeps", "adds"]).replace("toBeDefined", "toBe(2)"),
				},
			},
			{ "src/foo.ts": "export const thing = 1;\n", "test/foo.test.ts": suite(["../src/foo.ts"], ["keeps"]) },
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		const patch = join(root, "state", "workflows", "runs", run.id ?? "", "round-1.patch");
		expect(run.model.find("review")?.prompt).toMatch(
			new RegExp(
				`## item\\n${ITEM}\\n\\n## change\\n${patch}\\n\\n## scope\\nCheck the change in this order[^\\n]*Number the findings F1\\.\\.Fn\\.\\n\\nWhen you are done`,
			),
		);
	});
});
