import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
	git,
	LESSON,
	lessoned,
	lessonLine,
	progressOf,
	repository,
	sandbox,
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

describe("workflows rpi", () => {
	it("researches, plans and implements a work item in one commit on its own branch", async () => {
		const run = await workflows(["rpi", "--json", ITEM], {
			cwd: repo,
			script: { edits: [THANKED], lessons: [LESSON] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const worktree = worktreeAt(repo, run.id);
		const head = git(worktree, "rev-parse", "--short", "HEAD");
		expect(report).toEqual([`implemented ${ITEM}, ${head}`, lessonLine(run.id)]);
		expect(git(worktree, "branch", "--show-current")).toBe(`rpi/${run.id}`);
		expect(result).toMatchObject({ status: "implemented", head, reply: "I fixed the typo in README.md." });
		expect(result.change).toEqual({ repository: await realpath(repo), branch: `rpi/${run.id}` });
		expect(result.memory).toEqual([
			"#0 planner: Plan 1: one word changes.",
			"#1 implementer r1: Implement 1: README.md had wrold.",
		]);
		expect(progressOf(run.stderr)).toEqual(["✓ research", "✓ plan", "✓ implement", "  +2 -1 in 1 file"]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["research", "plan", "implement", "harvest"]);

		// The implementer gets the work item, the research and the plan contract as the planner wrote it.
		const implement = run.model.find("implement")?.prompt ?? "";
		expect(implement).toContain(`## item\n${ITEM}\n\n## research\nSummary: README.md:1 says wrold.\n\n`);
		expect(implement).toContain("## plan\nProblem: README.md says wrold.");

		// A root rpi owns its memory, so it ends with the lessons of its notes.
		expect(result.lessons).toEqual([lessoned(run.id)]);
		const outcome = /## outcome\n(.*)\n/.exec(run.model.find("harvest")?.prompt ?? "")?.[1] ?? "";
		expect(run.model.find("harvest")?.prompt).toContain(`## item\n${ITEM}\n`);
		expect(JSON.parse(outcome)).toMatchObject({ status: "implemented", head });
		expect(JSON.parse(outcome)).not.toHaveProperty("memory");
		expect(JSON.parse(outcome)).not.toHaveProperty("report");
		expect(git(worktree, "log", "--format=%s", `${start}..HEAD`)).toBe(ITEM);
		expect(git(repo, "branch", "--show-current")).toBe("feature");
	});
	it("gives the change of its caller's checkout to a caller that runs it in place", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "caller.js"),
			[
				"export const meta = { exit: { implemented: 0 } }",
				'const start = await sh(["git", "rev-parse", "HEAD"])',
				`return await run("rpi", { item: ${JSON.stringify(ITEM)}, start })`,
			].join("\n"),
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "caller");
		const run = await workflows(["caller", "--json"], { cwd: repo, script: { edits: [THANKED] } });

		expect(run.code).toBe(0);
		const { value } = JSON.parse(run.stdout[1] ?? "");
		expect(value.status).toBe("implemented");
		expect(value.change).toEqual({ repository: await realpath(repo), branch: "feature" });
	});
});
