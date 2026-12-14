import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { git, progressOf, repository, sandbox, workflows } from "./support.ts";

let root: string;
let repo: string;
let start: string;

beforeEach(async () => {
	root = await sandbox();
	repo = join(root, "repo");
	start = await repository(repo);
});

afterEach(() => rm(root, { recursive: true, force: true }));

const PLAN = "# Fix the README typo\n\nReplace wrold with world in README.md.";
const SUBJECT = "Fix the README typo";
const FIXED = "# Demo\n\nHello world\n";

describe("workflows implement", () => {
	it("implements a plan in the current directory and commits the change", async () => {
		const run = await workflows(["implement", "--json", PLAN], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const head = git(repo, "rev-parse", "--short", "HEAD");
		expect(report).toEqual([`implemented ${SUBJECT}, ${head}`]);
		expect(result).toEqual({
			status: "implemented",
			head,
			message: SUBJECT,
			reply: "I fixed the typo in README.md.",
			memory: ["#0 implementer r1: Implement 1: README.md had wrold."],
			report,
		});
		expect(progressOf(run.stderr)).toEqual(["+1 -1 in 1 file"]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["implement"]);
		expect(git(repo, "log", "--format=%s", `${start}..HEAD`)).toBe(SUBJECT);
		expect(git(repo, "branch", "--show-current")).toBe("main");
	});

	it("gives the implementer the work item, the research, the plan and the findings, and reports the item", async () => {
		const args = ["--item", "Correct the README", "--research", "Summary: README.md:3 says wrold."];
		const findings = ["--findings", "Findings 1: README.md:3 still says wrold."];

		const run = await workflows(["implement", "--json", ...args, ...findings, "Problem: the README has a typo."], {
			cwd: repo,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const { report } = JSON.parse(run.stdout[1] ?? "");
		expect(report).toEqual([`implemented Correct the README, ${git(repo, "rev-parse", "--short", "HEAD")}`]);
		expect(run.model.find("implement")?.prompt).toContain(
			"\n\n## item\nCorrect the README\n\n## research\nSummary: README.md:3 says wrold.\n\n" +
				"## plan\nProblem: the README has a typo.\n\n## findings\nFindings 1: README.md:3 still says wrold.\n\n",
		);
	});

	it("gives the plan once and no item section when there is no item", async () => {
		const alone = await workflows(["implement", PLAN], { cwd: repo, script: { edits: [FIXED] } });
		expect(alone.code).toBe(0);
		const prompt = alone.model.find("implement")?.prompt ?? "";
		expect(prompt.split(PLAN)).toHaveLength(2);
		expect(prompt).not.toContain("## item");
	});

	it("gives the plan once and no item section when the item is the plan", async () => {
		const same = await workflows(["implement", "--item", PLAN, PLAN], { cwd: repo, script: { edits: [FIXED] } });
		expect(same.code).toBe(0);
		const prompt = same.model.find("implement")?.prompt ?? "";
		expect(prompt.split(PLAN)).toHaveLength(2);
		expect(prompt).not.toContain("## item");
	});

	it("is blocked when the plan leads to no change", async () => {
		const run = await workflows(["implement", "--json", PLAN], { cwd: repo });

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(report).toEqual([`blocked ${SUBJECT}`, "I found nothing to change."]);
		expect(result).toMatchObject({ status: "blocked", reply: "I found nothing to change." });
		expect(result).not.toHaveProperty("head");
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
	});

	it("refuses a checkout with changes when no start is given", async () => {
		await writeFile(join(repo, "README.md"), "local edit\n");
		const run = await workflows(["implement", PLAN], { cwd: repo });

		expect(run.code).toBe(1);
		expect(run.stderr).toContain(
			`failed ${SUBJECT}: the checkout has changes that are not committed; commit or stash them first`,
		);
		expect(run.model.calls).toEqual([]);
	});

	it("logs the size of the change under the step of its caller, with the caller's memory", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			`export const meta = { exit: { implemented: 0 } }
phase("fix")
const notes = await memory({ item: 2 })
await notes.note("planner", undefined, ["one word changes."])
const { report: _report, runId: _runId, ...result } = await run("implement", {
	plan: ${JSON.stringify(PLAN)},
	round: 2,
	start: await sh(["git", "rev-parse", "HEAD"]),
	message: "round 2",
	memory: notes.ref,
})
return result`,
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "add the parent script");

		const run = await workflows(["parent", "--json"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({
			status: "implemented",
			memory: ["#0 part 2 planner: one word changes.", "#1 part 2 implementer r2: Implement 1: README.md had wrold."],
		});
		expect(progressOf(run.stderr)).toEqual(["✓ fix", "  +1 -1 in 1 file"]);
		expect(run.model.find("implement")?.prompt).toMatch(/^## memory\n#0 part 2 planner: one word changes\.\n\n/);
		expect(git(repo, "log", "--format=%s", "HEAD^..HEAD")).toBe("round 2");
		expect(git(repo, "log", "--format=%s", "-1", "HEAD^")).toBe("add the parent script");
	});
});
