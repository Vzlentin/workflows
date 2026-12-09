import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { abortFix } from "./abort-entry.ts";
import {
	COMMIT,
	FIX_COMMIT,
	type Commit,
	conversationOf,
	gateGit,
	git,
	hostModel,
	LESSON,
	lessoned,
	lessonLine,
	PASSING_JUDGE,
	progressOf,
	repository,
	sandbox,
	setEntries,
	startHost,
	startList,
	statusesOf,
	untimed,
	workflows,
	worktreeAt,
	logLine,
	loggedCall,
} from "./support.ts";

let root: string;
let repo: string;
let start: string;

beforeEach(async () => {
	root = await sandbox();
	repo = join(root, "repo");
	start = await repository(repo);
});

afterEach(() => rm(root, { recursive: true, force: true }));

const runs = () => join(root, "state", "workflows", "runs");
const worktreeOf = (id: string | undefined) => worktreeAt(repo, id);
const GOAL = "# Fix the README\n\nFix the typo, then thank the reader.\n";
const FIRST = "# Fix the README typo\n\nThe README says wrold.";
const SECOND = "# Add a thanks line\n\nEnd the README with Thanks.";
const FIXED = "# Demo\n\nHello world\n";
const THANKED = `${FIXED}Thanks.\n`;
const THIRD = "# Thank the reader\n\nEnd the README with Thanks.";

/** The README of the fix round, different from `FIXED`. */
const FIX = "# Demo\n\nHello, world\n";
const COMMA = "# Demo\n\nHello, world!\n";

/** A judge verdict that fails question 1, so the judge rejects the change. */
const REJECTED_Q1 = { answers: ["FAIL", ...Array(7).fill("PASS")], findings: ["1 FAIL: the typo stays."] };

const SHIP = ["research", "plan", "implement", "review", "commit", "judge"];

const THANKS: Commit = {
	subject: "docs: thank the reader",
	body: "The README ends with Thanks.",
};

/** The step lines of an item that ships in one round, under its item line: `stat` after implement, then the judge. */
function itemSteps(stat: string, subject: string) {
	return [
		"  ✓ research",
		"  ✓ plan",
		"  ✓ implement",
		`    ${stat}`,
		"  ✓ round 1/3: review",
		"    SHIP",
		expect.stringMatching(new RegExp(`^ {2}commit [0-9a-f]+ ${subject}$`)),
		"  ✓ judge",
		"    judge 1.00",
	];
}

/** The steps of the judge of a campaign that is done. */
const JUDGE_STEPS = ["✓ all 2 parts", "  ✓ judge", "    judge 1.00"];

/** The question about item 1 that the fix round keeps rejected with the findings of `REJECTED_Q1`, at the commit `head`. */
const stillRejected = (head: string) =>
	[
		`Part 1 shipped, judge rejected, still rejected after one fix round: ${head} fix: correct the README typo`,
		"Findings:\n- 1 FAIL: the typo stays.",
		"How should the campaign continue? Answer keep to ship the part as it is, fix: <words> for one more fix round on " +
			"your words, or reset to reset the part and get a rundown. Answer stop to end the campaign and keep the " +
			"commit.",
	].join("\n\n");

/** The report line of a shipped item with the commit `subject`. */
const itemLine = (subject: string) => expect.stringMatching(new RegExp(`^ {2}[0-9a-f]+ ${subject}, judge 1\\.00$`));

/** The list of todos of the run `id`, from `workflows show --json`. */
async function todosOf(id: string | undefined) {
	const shown = await workflows(["show", id ?? "", "--json"], { cwd: root });

	return JSON.parse(shown.stdout[0] ?? "").todos;
}

// Each test runs a whole campaign, and some resume it: on CI one takes about 5 s.
describe("workflows campaign", () => {
	it("fails with no model call when a script runs it with no start commit", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), `return await run("campaign", { goal: ${JSON.stringify(GOAL)} })`);

		const run = await workflows(["parent"], { cwd: repo });

		expect(run.code).toBe(1);
		expect(run.stderr).toContainEqual(
			expect.stringMatching(
				/^failed parent: child run \S+ failed: campaign needs start: run it with workflows campaign, run\("campaign", \{ goal, repo \}\) or run\("campaign", \{ goal, start \}\)$/,
			),
		);
		expect(run.model.calls).toEqual([]);
	});

	it("fails the campaign when the campaign judge fails, and judges again on resume", async () => {
		const failing = "1 PASS\n2 PASS";

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], commit: [COMMIT], judge: [PASSING_JUDGE, failing, failing, failing] },
		});

		expect(run.code).toBe(1);
		expect(run.stderr.at(-2)).toMatch(/^failed Fix the README: child run \S+ failed: the answer did not call respond$/);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], { cwd: root });

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["judge", "harvest"]);
		const { value: result, result: runResult } = JSON.parse(resumed.stdout[1] ?? "");
		expect(result.status).toBe("done");
		expect(runResult).toEqual({ status: "done", code: 0, score: 1 });
	});

	it("ships two items as two commits on the campaign branch", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED, THANKED], commit: [COMMIT, THANKS] },
		});

		expect(run.code).toBe(0);
		const { value: result, report, result: runResult } = JSON.parse(run.stdout[1] ?? "");
		expect(run.stdout).toHaveLength(2);
		expect(run.stdout[0]).toBe(`run ${run.id}`);
		expect(report).toEqual([
			expect.stringMatching(/^done Fix the README in 2 parts, judge 1\.00, [0-9a-f]+$/),
			itemLine(COMMIT.subject),
			itemLine(THANKS.subject),
			"branch docs/readme",
		]);
		expect(result).toMatchObject({
			subject: "docs: readme",
			change: { repository: await realpath(repo), branch: "docs/readme" },
		});
		expect([result.score, result.findings]).toEqual([1, PASSING_JUDGE.findings]);
		expect(runResult).toEqual({ status: "done", code: 0, score: 1 });
		expect(result.items[0].result).toMatchObject({
			status: "shipped",
			findings: PASSING_JUDGE.findings,
			memory: [
				"#0 part 1 planner: Plan 1: one word changes.",
				"#1 part 1 implementer r1: Implement 1: README.md had wrold.",
			],
		});
		// The items share the memory of the campaign.
		expect(run.model.find("plan", 1)?.prompt).toMatch(
			/^## memory\n#0 part 1 planner: Plan 1: [^\n]*\n#1 part 1 implementer r1: [^\n]*\n\nPlan this change\./,
		);
		expect(progressOf(run.stderr)).toEqual([
			"✓ split",
			"  2 parts",
			"✓ part 1/2: Fix the README typo",
			...itemSteps("+1 -1 in 1 file", COMMIT.subject),
			"✓ part 2/2: Add a thanks line",
			...itemSteps("+1 -0 in 1 file", THANKS.subject),
			...JUDGE_STEPS,
		]);
		// The end of an item's ship run and the step of the next item come in either order, so the bare item steps
		// between them are left out.
		const statuses = statusesOf(run.stderr).filter((status) => !/^part \d\/\d: [^›]+$/.test(status));
		const one = "part 1/2: Fix the README typo";
		const two = "part 2/2: Add a thanks line";
		expect(statuses.filter((status, i) => status !== statuses[i - 1])).toEqual([
			"split",
			`${one} › research`,
			`${one} › plan`,
			`${one} › implement`,
			`${one} › round 1/3: review`,
			`${one} › judge`,
			`${two} › research`,
			`${two} › plan`,
			`${two} › implement`,
			`${two} › round 1/3: review`,
			`${two} › judge`,
			"all 2 parts",
			"all 2 parts › judge",
			"all 2 parts",
			"-",
		]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["split", ...SHIP, ...SHIP, "judge", "harvest"]);
		expect(run.model.calls.at(-2)?.prompt).toMatch(new RegExp(`## item\\n${GOAL.trim()}\\n\\n## base\\n${start}\\n`));
		const [split] = run.model.calls;
		expect(split?.prompt).toMatch(/^Split this goal into parts\.\n[\s\S]*\n\n## goal\n# Fix the README\n/);
		expect(split?.prompt).not.toContain("## answer");
		expect(split?.tools).toContain("respond");
		expect(run.model.find("commit")?.prompt).not.toContain("branch");

		const worktree = worktreeOf(run.id);
		expect(git(worktree, "branch", "--show-current")).toBe("docs/readme");
		expect(git(worktree, "rev-parse", "HEAD~2")).toBe(start);
		const messages = git(worktree, "log", "--format=%B%x00", `${start}..HEAD`).split("\0").slice(0, 2);
		expect(messages.map((message) => message.trim())).toEqual(
			[THANKS, COMMIT].map(({ subject, body }) => `${subject}\n\n${body}`),
		);
		expect(report[0]).toContain(git(worktree, "rev-parse", "--short", "HEAD"));
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(THANKED);
		expect(await readFile(join(runs(), run.id ?? "", "item-2", "round-1.patch"), "utf8")).toContain("+Thanks.");
		expect(existsSync(join(runs(), run.id ?? "", "round-1.patch"))).toBe(false);
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
		expect(git(repo, "branch", "--format=%(refname:short)")).toBe("docs/readme\nmain");

		const steps = await workflows(["show", run.id ?? ""], { cwd: root });
		expect(steps.stdout.slice(1).map(untimed)).toEqual([...progressOf(run.stderr), ...report]);
		const id = run.id ?? "";
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stderr]).toEqual([0, []]);
		const children = result.items.map((item: { result: { runId: string } }) => item.result.runId);

		const researchers: (number | undefined)[] = [];

		for (const [n, child] of children.entries()) {
			const item = n === 0 ? "Fix the README typo" : "Add a thanks line";
			const at = logged.stdout.findIndex((text) => text.includes(`] part ${n + 1}/2: ${item}  `));
			const head = logged.stdout[at] ?? "";
			expect(head, child).toEqual(logLine(`\\[campaign\\] part ${n + 1}/2: ${item}  \\d+s  \\d+ calls  \\d+ B  s\\d+`));
			// The child ship run has no step of its own: the start of its rpi run follows its start.
			expect(logged.stdout.slice(at + 1, at + 3), child).toEqual([
				logLine("\\[campaign/ship\\] start"),
				logLine("\\[campaign/ship/rpi\\] start"),
			]);
			const step = await workflows(["log", id, head.split("  ").at(-1) ?? ""], { cwd: root });
			const calls = step.stdout.slice(1).map(loggedCall);
			const doing = calls.indexOf(`[campaign] todo set ${n + 1} doing`);
			expect([doing >= 0, doing < calls.indexOf(`[campaign] run ship ${child}`)], child).toEqual([true, true]);
			const rpi = /  (\S+)\/s1$/.exec(logged.stdout[at + 3] ?? "")?.[1] ?? "";
			researchers.push(await conversationOf(new RegExp(`Research the codebase[\\s\\S]*${item}`)));
			const research = await workflows(["log", id, `${rpi}/s1`], { cwd: root });
			const path = "\\[campaign/ship/rpi\\]";
			expect(research.stdout).toEqual([
				logLine(`${path} research  \\d+s  2 calls  \\d+ B  ${rpi}/s1`),
				logLine(`${path} session researcher conversation ${researchers[n]}  \\d+s  \\d+ B  ${rpi}/[0-9a-f]{16}\\.1`),
				logLine(`${path} ask researcher  \\d+s  \\d+ B  ${rpi}/[0-9a-f]{16}\\.1`),
			]);
		}

		const json = JSON.parse((await workflows(["show", run.id ?? "", "--json"], { cwd: root })).stdout[0] ?? "");
		const { calls } = json;

		const todos = [
			{ id: 1, text: "Fix the README typo", state: "done" },
			{ id: 2, text: "Add a thanks line", state: "done" },
		];

		expect(await startList(run.id)).toEqual({ todos });
		expect(json.todos).toEqual(todos);
		const ran = calls.filter((call: { kind: string }) => call.kind === "run");
		expect(ran.map((call: { label: string }) => call.label)).toEqual([
			...children.map((child: string) => `ship ${child}`),
			expect.stringMatching(/^judge \S+$/),
		]);
		// Each ship and the campaign judge keep their own list, with no todo.
		expect(ran.map((call: { child: { todos: unknown } }) => call.child.todos)).toEqual([[], [], []]);
		const shipped = ran.slice(0, -1);
		expect(shipped[0].child.calls[0]).toMatchObject({ kind: "run", label: expect.stringMatching(/^rpi \S+$/) });
		expect(shipped[0].child.calls[0].child.calls[0]).toMatchObject({
			kind: "session",
			label: `researcher conversation ${researchers[0]}`,
			phase: "research",
			mark: "✓",
			conversation: researchers[0],
		});
		const { runId: _, ...first } = result.items[0].result;
		expect(shipped[0].end.result).toMatchObject({ runId: children[0], result: first });
		expect(Object.keys(shipped[0].child)).toEqual(["todos", "calls"]);
	});

	it("ships an item that the judge rejects after one fix round on the judge's findings", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED, FIX], commit: [COMMIT], judge: [REJECTED_Q1] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(run.model.calls.map((call) => call.kind)).toEqual([
			"split",
			...SHIP,
			"implement",
			"commit",
			"judge",
			"judge",
			"harvest",
		]);
		expect(run.model.find("implement", 1)?.prompt).toContain("## Judge findings\n\n- 1 FAIL: the typo stays.");
		expect(run.model.find("commit", 0)?.prompt).not.toContain("## findings");
		expect(run.model.find("commit", 1)?.prompt).toContain("## findings\n1 FAIL: the typo stays.");
		expect(run.model.count("rundown")).toBe(0);
		expect(report[1]).toEqual(itemLine(COMMIT.subject));
		expect(result.items[0].result).toMatchObject({ status: "shipped", score: 1, findings: PASSING_JUDGE.findings });
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("1");
		expect(git(worktree, "log", "-1", "--format=%B").trim()).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(FIX);
		const progress = progressOf(run.stderr);
		const item = progress.indexOf("✓ part 1/1: Fix the README typo");
		expect(progress.slice(item + 1, progress.indexOf("✓ all 1 part"))).toEqual([
			...itemSteps("+1 -1 in 1 file", COMMIT.subject).slice(0, 7),
			"  ✓ judge",
			"    judge 0.88",
			"  ✓ fix",
			"    +1 -1 in 1 file",
			expect.stringMatching(new RegExp(`^ {4}commit [0-9a-f]+ ${COMMIT.subject}$`)),
			"    ✓ judge",
			"      judge 1.00",
		]);
	});

	it("takes the fix round for a part whose judge fails only question 6", async () => {
		const finding = "6 FAIL README.md:3 puts the greeting in the caller";

		const layer = {
			answers: PASSING_JUDGE.answers.map((answer, i) => (i === 5 ? "FAIL" : answer)),
			findings: [finding],
		};

		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED, FIX], commit: [COMMIT], judge: [layer] },
		});

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual([
			"split",
			...SHIP,
			"implement",
			"commit",
			"judge",
			"judge",
			"harvest",
		]);
		expect(run.model.find("implement", 1)?.prompt).toContain(`## Judge findings\n\n- ${finding}`);
		expect(JSON.parse(run.stdout[1] ?? "").value.items[0].result).toMatchObject({ status: "shipped", score: 1 });
	});

	it("runs a thermoloop on the whole change after a rejected campaign judge, and judges it again", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED, FIX],
				commit: [COMMIT],
				judge: [PASSING_JUDGE, REJECTED_Q1],
				verdicts: ["SHIP", "FIX"],
			},
		});

		expect(run.code).toBe(0);
		const { value: result, report, result: runResult } = JSON.parse(run.stdout[1] ?? "");
		expect(runResult).toEqual({ status: "done", code: 0, score: 1 });
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "log", "-1", "--format=%s")).toBe(FIX_COMMIT.subject);
		const head = git(worktree, "rev-parse", "--short", "HEAD");
		expect(report[0]).toBe(`done Fix the README in 1 part, judge 1.00, ${head}`);
		expect(report[1]).toBe("  first judge 0.88, thermoloop approved after 2 rounds");
		expect(result.head).toBe(head);
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(FIX);
		expect(run.model.count("harvest")).toBe(1);

		const json = JSON.parse((await workflows(["show", run.id ?? "", "--json"], { cwd: root })).stdout[0] ?? "");
		const ran = json.calls.filter((call: { kind: string }) => call.kind === "run");
		const labels = ran.map((call: { label: string }) => call.label.split(" ")[0]);
		expect(labels).toEqual(["ship", "judge", "thermoloop", "judge"]);
		const loop = ran[2].label.split(" ")[1];
		// The first round reviews the change of the whole campaign, from its start commit.
		expect(await readFile(join(runs(), loop, "round-1.patch"), "utf8")).toContain("+Hello world");
	});

	it("gives the first review of the thermoloop the findings and the divergence of the first judge", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED, FIX],
				commit: [COMMIT],
				judge: [PASSING_JUDGE, { ...REJECTED_Q1, divergence: "the README keeps a second typo." }],
				verdicts: ["SHIP", "FIX"],
			},
		});

		expect(run.code).toBe(0);
		expect(run.model.find("review", 1)?.prompt).toContain(
			"## judged\n- 1 FAIL: the typo stays.\nDivergence: the README keeps a second typo.\n",
		);
		expect(run.model.find("review", 2)?.prompt).not.toContain("## judged\n");
	});

	it("rejects a campaign that the judge after the thermoloop still rejects", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED, FIX],
				commit: [COMMIT],
				judge: [PASSING_JUDGE, REJECTED_Q1, REJECTED_Q1],
				verdicts: ["SHIP", "FIX"],
			},
		});

		expect(run.code).toBe(1);
		const { report, result: runResult } = JSON.parse(run.stdout[1] ?? "");
		expect(runResult).toMatchObject({ status: "rejected", code: 1 });
		expect(report[0]).toMatch(/^rejected Fix the README in 1 part, judge 0\.88, [0-9a-f]+$/);
		expect(report[1]).toBe("  first judge 0.88, thermoloop approved after 2 rounds");
		expect(run.model.count("judge")).toBe(3);
		expect(report).toContain("  finding 1 FAIL: the typo stays.");
	});

	it("judges again after a thermoloop that stops at its last round", async () => {
		const run = await workflows(["campaign", "--json", "--rounds", "1", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED],
				commit: [COMMIT],
				judge: [PASSING_JUDGE, REJECTED_Q1],
				verdicts: ["SHIP", "FIX"],
			},
		});

		expect(run.code).toBe(0);
		const { report, result: runResult } = JSON.parse(run.stdout[1] ?? "");
		expect(runResult).toEqual({ status: "done", code: 0, score: 1 });
		expect(report[1]).toBe("  first judge 0.88, thermoloop stopped after 1 round");
		expect(run.model.count("judge")).toBe(3);
	});

	it("logs a failed commit message turn of the fix round, and squashes with the subject of the item", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED, FIX],
				commit: [COMMIT],
				judge: [REJECTED_Q1],
				failAt: { kind: "commit", nth: 2 },
			},
		});

		expect(run.code).toBe(0);
		const progress = progressOf(run.stderr);
		const fix = progress.indexOf("  ✓ fix");
		expect(progress.slice(fix + 1, fix + 4)).toEqual([
			"    +1 -1 in 1 file",
			expect.stringMatching(
				/^ {4}commit message failed on Fix the README typo: The \S+ turn was not answered: model_error "overloaded", so the message is the subject of the item$/,
			),
			expect.stringMatching(/^ {4}commit [0-9a-f]+ Fix the README typo$/),
		]);
		expect(git(worktreeOf(run.id), "log", "-1", "--format=%B").trim()).toBe("Fix the README typo");
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result.items[0].result.report).toEqual([
			expect.stringMatching(/^rejected Fix the README typo in 1 rounds, judge 0\.88, [0-9a-f]+$/),
		]);
	});

	it("fixes an item whose commit message the judge fails, with no code change, and ships it as one commit", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], needsBody: true, commit: [{ ...COMMIT, body: "" }, COMMIT] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(run.model.count("rundown")).toBe(0);
		expect(report[1]).toEqual(itemLine(COMMIT.subject));
		expect(result.items[0].result).toMatchObject({ status: "shipped", subject: COMMIT.subject, score: 1 });
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("1");
		expect(git(worktree, "log", "-1", "--format=%B").trim()).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
	});

	it("gives a rundown with no second judge when the fix round leaves the same commit", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], judge: [REJECTED_Q1] },
		});

		expect(run.code).toBe(3);
		expect(run.stdout.join("\n")).toContain("Fix round: the fix round left no change");
		expect(run.model.count("judge")).toBe(1);
		expect(run.model.count("rundown")).toBe(1);
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD")).toBe(start);
	});

	it("runs no fix round for a blocked item", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [] },
		});

		expect(run.code).toBe(3);
		expect(run.model.count("implement")).toBe(1);
		expect(run.stdout.join("\n")).not.toContain("Fix round:");
	});

	it("fails the campaign when an item judge fails, and judges the item again on resume", async () => {
		const failing = "1 PASS\n2 PASS";

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED, FIX], commit: [COMMIT], judge: [failing, failing, failing] },
		});

		expect(run.code).toBe(1);
		expect(run.stderr.at(-2)).toMatch(/^failed Fix the README: child run \S+ failed: the answer did not call respond$/);
		expect(run.model.count("implement")).toBe(1);
		expect(run.model.count("rundown")).toBe(0);
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD")).not.toBe(start);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], { cwd: root });

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["judge", "judge", "harvest"]);
		expect(JSON.parse(resumed.stdout[1] ?? "").value.items[0].result.score).toBe(1);
	});

	it("fails an item cleanly when the fix round ends with an unknown status", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "fix.js"), 'return { status: "weird", report: ["weird"] }\n');
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "a fix round with an unknown status");
		start = git(repo, "rev-parse", "HEAD");

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], judge: [REJECTED_Q1] },
		});

		expect(run.code).toBe(3);
		expect(run.stdout[1]).toContain("\n\nFix round: the fix round ended with the unknown status weird\n\n");
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD")).toBe(start);
	});

	it("fails the campaign when a child run of the fix round was aborted, and runs it again on resume", async () => {
		// The CLI sets the entry of this checkout before it starts a host, so the test starts the host itself.
		await setEntries({ workflows: fileURLToPath(new URL("abort-entry.ts", import.meta.url)) });
		abortFix.armed = true;
		const model = hostModel({ items: [[FIRST]], edits: [FIXED, FIX], commit: [COMMIT], judge: [REJECTED_Q1] });
		const host = await startHost("main", model.models);
		const run = await workflows(["campaign", GOAL], { cwd: repo, host }).finally(() => host.close());

		expect(abortFix.armed).toBe(false);
		expect(run.code).toBe(1);
		expect(run.stderr.join("\n")).toMatch(/child run \S+ aborted: aborted/);
		expect(model.count("rundown")).toBe(0);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], {
			cwd: root,
			script: { edits: [FIX], commit: [COMMIT] },
		});

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["implement", "commit", "judge", "judge", "harvest"]);
		expect(JSON.parse(resumed.stdout[1] ?? "").value.items[0].result.score).toBe(1);
		expect(await readFile(join(worktreeOf(run.id), "README.md"), "utf8")).toBe(FIX);
	});

	it("puts the campaign branch back on a detached HEAD, and names it", async () => {
		const hook = join(repo, ".git", "hooks", "post-commit");
		await writeFile(
			hook,
			`#!/bin/sh\n[ -f "${root}/detached" ] && exit 0\ntouch "${root}/detached"\ngit checkout -q --detach\n`,
		);
		await chmod(hook, 0o755);

		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], commit: [COMMIT] },
		});

		expect(existsSync(join(root, "detached"))).toBe(true);
		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.change.branch).toBe("docs/readme");
		expect(report.at(-1)).toBe("branch docs/readme");
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "branch", "--show-current")).toBe("docs/readme");
		expect(git(worktree, "rev-parse", "HEAD~1")).toBe(start);
	});

	it("fails and does not reset when HEAD no longer contains the last shipped commit", async () => {
		const hook = join(repo, ".git", "hooks", "post-commit");
		await writeFile(
			hook,
			`#!/bin/sh\n[ -f "${root}/replaced" ] && exit 0\ntouch "${root}/replaced"\n` +
				'git reset -q --soft "$(git commit-tree "HEAD^{tree}" -m orphan)"\n',
		);
		await chmod(hook, 0o755);

		const run = await workflows(["campaign", "--rounds", "1", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], verdicts: ["FIX"] },
		});

		expect(run.code).toBe(1);
		const worktree = worktreeOf(run.id);
		const head = git(worktree, "rev-parse", "--short", "HEAD");
		expect(run.stderr.join("\n")).toContain(
			`HEAD ${head} does not contain the last shipped commit ${start.slice(0, 7)}: the campaign does not reset it`,
		);
		expect(git(worktree, "log", "-1", "--format=%s")).toBe("orphan");
		expect(run.model.count("rundown")).toBe(0);
	});

	it("resumes in the judge of the fix round and makes one commit", async () => {
		const first = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED, FIX],
				commit: [COMMIT],
				judge: [REJECTED_Q1],
				interruptAt: { kind: "judge", nth: 2 },
			},
		});

		expect(first.code).toBe(130);

		const resumed = await workflows(["resume", first.id ?? "", "--json"], { cwd: root });

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["judge", "judge", "harvest"]);
		const { value: result } = JSON.parse(resumed.stdout[1] ?? "");
		expect(result.items[0].result.score).toBe(1);
		const worktree = worktreeOf(first.id);
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("1");
		expect(git(worktree, "log", "-1", "--format=%B").trim()).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		const reflog = git(worktree, "reflog", "--format=%gs").split("\n");
		expect(reflog.filter((line) => line === "commit: fix: judge findings of part 1")).toHaveLength(1);
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(FIX);
	});

	it("asks about an item that the fix round keeps rejected, ships it on keep, and repeats no call", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED, FIX], judge: [REJECTED_Q1, REJECTED_Q1] },
		});

		expect(run.code).toBe(3);
		const worktree = worktreeOf(run.id);
		const head = git(worktree, "rev-parse", "--short", "HEAD");
		expect(run.stdout).toEqual([`run ${run.id}`, stillRejected(head)]);
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("1");
		expect(run.model.count("rundown")).toBe(0);
		expect(existsSync(join(runs(), run.id ?? "", "item-1", "item.patch"))).toBe(false);
		expect(await todosOf(run.id)).toEqual([
			{ id: 1, text: "Fix the README typo", state: "doing" },
			{ id: 2, text: "Add a thanks line", state: "open" },
		]);
		const reflog = git(worktree, "reflog", "--format=%gs");

		const kept = await workflows(["resume", run.id ?? "", "--answer", "keep", "--json"], {
			cwd: root,
			script: { edits: [THANKED], commit: [THANKS] },
		});

		expect(kept.code).toBe(0);
		expect(kept.model.calls.map((call) => call.kind)).toEqual([...SHIP, "judge", "harvest"]);
		const { value: result, report } = JSON.parse(kept.stdout[1] ?? "");
		expect(report[1]).toEqual(expect.stringMatching(new RegExp(`^ {2}${head} ${COMMIT.subject}, judge 0\\.88$`)));
		expect(report[2]).toBe("    finding 1 FAIL: the typo stays.");
		expect(report[3]).toEqual(itemLine(THANKS.subject));
		expect(result.items[0].kept).toBe(true);
		expect(result.items[1]).not.toHaveProperty("kept");
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("2");
		expect(git(worktree, "reflog", "--format=%gs").endsWith(reflog)).toBe(true);
		expect(await todosOf(run.id)).toEqual([
			{ id: 1, text: "Fix the README typo", state: "done" },
			{ id: 2, text: "Add a thanks line", state: "done" },
		]);
	});

	it("runs a fix round on the words of the user's answer, and ships the item", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED, FIX], judge: [REJECTED_Q1, REJECTED_Q1] },
		});

		expect(run.code).toBe(3);
		const worktree = worktreeOf(run.id);
		expect(run.stdout[1]).toBe(stillRejected(git(worktree, "rev-parse", "--short", "HEAD")));
		const before = git(worktree, "reflog", "--format=%gs");

		const fixed = await workflows(["resume", run.id ?? "", "--answer", "fix: Put a comma after Hello", "--json"], {
			cwd: root,
			script: { edits: [COMMA], commit: [COMMIT] },
		});

		expect(fixed.code).toBe(0);
		expect(fixed.model.calls.map((call) => call.kind)).toEqual(["implement", "commit", "judge", "judge", "harvest"]);
		expect(fixed.model.find("implement")?.prompt).toContain("## Judge findings\n\n- Put a comma after Hello");
		const { value: result } = JSON.parse(fixed.stdout[1] ?? "");
		expect(result.items[0].result.score).toBe(1);
		expect(result.items[0]).not.toHaveProperty("kept");
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(COMMA);
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("1");
		// Each of the two fix rounds makes one fix commit before its squash.
		const reflog = git(worktree, "reflog", "--format=%gs");
		expect(reflog.endsWith(before)).toBe(true);
		const fixes = reflog.split("\n").filter((line) => line === "commit: fix: judge findings of part 1");
		expect(fixes).toHaveLength(2);
	});

	it("fails the campaign when the judge of a fix round fails, and judges the item again on resume", async () => {
		const failing = "1 PASS\n2 PASS";

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST]],
				edits: [FIXED, FIX],
				commit: [COMMIT],
				judge: [REJECTED_Q1, failing, failing, failing],
			},
		});

		expect(run.code).toBe(1);
		expect(run.stderr.at(-2)).toMatch(/^failed Fix the README: child run \S+ failed: the answer did not call respond$/);
		expect(run.model.count("implement")).toBe(2);
		expect(run.model.count("rundown")).toBe(0);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], { cwd: root });

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["judge", "judge", "harvest"]);
		const { value: result } = JSON.parse(resumed.stdout[1] ?? "");
		expect(result.items[0].result.score).toBe(1);
		expect(result.items[0]).not.toHaveProperty("kept");
		expect(await readFile(join(worktreeOf(run.id), "README.md"), "utf8")).toBe(FIX);
	});

	it("asks again on an unknown answer about an item still rejected", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED, FIX], judge: [REJECTED_Q1, REJECTED_Q1] },
		});

		expect(run.code).toBe(3);
		const head = git(worktreeOf(run.id), "rev-parse", "--short", "HEAD");

		for (const answer of ["maybe", "fix:  "]) {
			const asked = await workflows(["resume", run.id ?? "", "--answer", answer], { cwd: root });

			expect(asked.code).toBe(3);
			expect(asked.stdout[1]).toBe(`Unknown answer: ${answer.trim()}\n\n${stillRejected(head)}`);
			expect(asked.model.calls).toEqual([]);
		}
	});

	it("resets to the start commit on the answer reset about an item still rejected, and stops on the answer stop", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED, FIX], judge: REJECTED_Q1 },
		});

		expect(run.code).toBe(3);
		const worktree = worktreeOf(run.id);
		expect(run.stdout[1]).toBe(stillRejected(git(worktree, "rev-parse", "--short", "HEAD")));
		expect(run.model.calls.map((call) => call.kind)).toEqual(["split", ...SHIP, "implement", "commit", "judge"]);

		const reset = await workflows(["resume", run.id ?? "", "--answer", "Reset"], { cwd: root });

		expect(reset.code).toBe(3);
		const patch = join(runs(), run.id ?? "", "item-1", "item.patch");
		expect(reset.stdout).toEqual([
			`run ${run.id}`,
			[
				"Rundown 1: the item failed.",
				"Fix round: still rejected after one fix round\n- 1 FAIL: the typo stays.",
				"Suggestions:\n- Split the item.",
				"Proposed parts:",
				`Patch of the failed part: ${patch}`,
				"How should the campaign continue? Answer stop to end it.",
			].join("\n\n"),
		]);
		expect(git(worktree, "rev-parse", "HEAD")).toBe(start);
		expect(existsSync(patch)).toBe(true);
		expect(reset.model.calls.map((call) => call.kind)).toEqual(["rundown"]);
		const rundown = reset.model.find("rundown")?.prompt;
		expect(rundown).toContain("## status\nshipped, judge rejected, still rejected after one fix round\n");
		expect(rundown).toContain("## findings\n1 FAIL");
		expect(rundown).toContain(`## remaining\n${JSON.stringify([SECOND])}`);
		expect(rundown).toMatch(
			/\n## memory\n#0 part 1 planner: [^\n]*\n#1 part 1 implementer r1: [^\n]*\n#2 part 1 implementer r2: [^\n]*\n#3 campaign: part 1 failed and was reset: its notes describe code that is gone\n/,
		);
		expect(rundown).toContain(`## patch\n${patch}`);

		const dropped = [
			{ id: 1, text: "Fix the README typo", state: "dropped" },
			{ id: 2, text: "Add a thanks line", state: "open" },
		];

		expect(await todosOf(run.id)).toEqual(dropped);

		const stopped = await workflows(["resume", run.id ?? "", "--answer", " Stop "], { cwd: root });
		expect(stopped.code).toBe(1);
		expect(stopped.stdout).toEqual([
			`run ${run.id}`,
			`stopped Fix the README at part 1: ${worktree}`,
			"Rundown 1: the item failed.",
		]);
		expect(stopped.model.calls.map((call) => call.kind)).toEqual(["harvest"]);
		expect(git(worktree, "branch", "--show-current")).toBe(`campaign/${run.id}`);
		const json = await workflows(["resume", run.id ?? "", "--json"], { cwd: root });
		const result = JSON.parse(json.stdout[1] ?? "").value;
		expect(result.rundown).toBe("Rundown 1: the item failed.");
		expect(await todosOf(run.id)).toEqual(dropped);
		git(worktree, "apply", "--index", patch);
		// The patch is the whole change of the item, with the commit of its fix round.
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(FIX);
	});

	it("resets and asks when a child run of the fix round fails, and does not run it again on resume", async () => {
		const hook = join(repo, ".git", "hooks", "commit-msg");
		await writeFile(
			hook,
			"#!/bin/sh\nif grep -q '^fix: judge findings' \"$1\"; then echo 'lint failed' >&2; exit 1; fi\n",
		);
		await chmod(hook, 0o755);

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED, FIX], judge: [REJECTED_Q1] },
		});

		expect(run.code).toBe(3);
		const failed = /\n\nFix round: the fix round failed: child run \S+ failed: sh -c failed: lint failed\n\n/;
		expect(run.stdout[1]).toMatch(failed);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["split", ...SHIP, "implement", "rundown"]);
		const rundown = run.model.find("rundown")?.prompt;
		expect(rundown).toMatch(/## status\nshipped, judge rejected, the fix round failed: child run \S+ failed: /);
		expect(rundown).toContain("## findings\n1 FAIL: the typo stays.");
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-parse", "HEAD")).toBe(start);
		const reflog = git(worktree, "reflog", "--format=%gs");

		const stopped = await workflows(["resume", run.id ?? "", "--answer", "stop"], { cwd: root });
		expect(stopped.code).toBe(1);
		expect(stopped.model.calls.map((call) => call.kind)).toEqual(["harvest"]);
		expect(git(worktree, "reflog", "--format=%gs")).toBe(reflog);
	});

	it("resumes between the reset of a failed fix round and its question, and repeats no Git step", async () => {
		const hook = join(repo, ".git", "hooks", "commit-msg");
		await writeFile(
			hook,
			"#!/bin/sh\nif grep -q '^fix: judge findings' \"$1\"; then echo 'lint failed' >&2; exit 1; fi\n",
		);
		await chmod(hook, 0o755);

		const first = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST, SECOND]],
				edits: [FIXED, FIX],
				judge: [REJECTED_Q1],
				interruptAt: { kind: "rundown", nth: 1 },
			},
		});

		expect(first.code).toBe(130);
		const worktree = worktreeOf(first.id);
		const reflog = git(worktree, "reflog", "--format=%gs");

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });

		expect(resumed.code).toBe(3);
		const failed = /\n\nFix round: the fix round failed: child run \S+ failed: sh -c failed: lint failed\n\n/;
		expect(resumed.stdout[1]).toMatch(failed);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["rundown"]);
		expect(git(worktree, "reflog", "--format=%gs")).toBe(reflog);
		expect(git(worktree, "rev-parse", "HEAD")).toBe(start);
	});

	it("distils the lessons of the campaign once, at its end, and none in its items", async () => {
		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED, THANKED], commit: [COMMIT, THANKS], lessons: [LESSON] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(run.model.count("harvest")).toBe(1);
		expect(run.model.calls.at(-1)?.kind).toBe("harvest");
		expect(result.lessons).toEqual([lessoned(run.id)]);
		expect(report).toEqual([
			expect.stringMatching(/^done Fix the README in 2 parts, judge 1\.00, [0-9a-f]+$/),
			itemLine(COMMIT.subject),
			itemLine(THANKS.subject),
			lessonLine(run.id),
			"branch docs/readme",
		]);

		for (const item of result.items) expect(item.result).not.toHaveProperty("lessons");
		const prompt = run.model.find("harvest")?.prompt ?? "";
		expect(prompt).toContain(`\n\n## item\n${GOAL.trim()}\n\n## outcome\n`);
		const outcome = /\n## outcome\n(.*)\n\n## run\n/.exec(prompt)?.[1] ?? "";
		expect(JSON.parse(outcome)).toMatchObject({ status: "done", items: [{ item: FIRST }, { item: SECOND }] });
		expect(outcome).not.toContain('"report"');
		expect(outcome).not.toContain('"memory"');
	});

	it("distils the lessons of a campaign stopped at an item still rejected", async () => {
		const judge = { answers: ["FAIL", ...Array(7).fill("PASS")], findings: ["1 FAIL: the typo stays."] };

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED, FIX], judge },
		});

		expect(run.code).toBe(3);
		expect(run.model.count("harvest")).toBe(0);

		const stopped = await workflows(["resume", run.id ?? "", "--answer", "stop"], {
			cwd: root,
			script: { lessons: [LESSON] },
		});

		expect(stopped.code).toBe(1);
		expect(stopped.stdout.slice(1)).toEqual([
			`stopped Fix the README at part 1: ${worktreeOf(run.id)}`,
			lessonLine(run.id),
		]);
		const json = await workflows(["resume", run.id ?? "", "--json"], { cwd: root });
		const { value: result } = JSON.parse(json.stdout[1] ?? "");
		expect(result).toMatchObject({
			status: "stopped",
			lessons: [lessoned(run.id)],
			change: { repository: await realpath(repo), branch: `campaign/${run.id}` },
		});
		expect(result).not.toHaveProperty("rundown");
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD")).not.toBe(start);
		// The fix round squashed the item again: the stopped item has the commit of the fix round.
		expect(result.items[0].result.head).toBe(git(worktreeOf(run.id), "rev-parse", "--short", "HEAD"));
		expect(await todosOf(run.id)).toEqual([
			{ id: 1, text: "Fix the README typo", state: "dropped" },
			{ id: 2, text: "Add a thanks line", state: "open" },
		]);
	});

	it("resets to the last shipped commit after a stopped item, and goes on with the answer", async () => {
		const sign = "# Sign the README\n\nEnd the README with a name.";

		const run = await workflows(["campaign", "--rounds", "1", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND, sign]], edits: [FIXED, THANKED], verdicts: ["SHIP", "FIX"] },
		});

		expect(run.code).toBe(3);
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-parse", "HEAD~1")).toBe(start);
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(FIXED);
		expect(await readFile(join(runs(), run.id ?? "", "item-2", "round-1.patch"), "utf8")).toContain("+Thanks.");
		const rundown = run.model.find("rundown")?.prompt;
		expect(rundown).toContain("## handoff\nProblem: README.md says wrold.");
		expect(rundown).toContain(
			`## shipped\n${JSON.stringify([{ item: FIRST, commit: git(worktree, "rev-parse", "--short", "HEAD"), divergence: "none" }])}`,
		);
		expect(rundown).toContain(`## remaining\n${JSON.stringify([sign])}`);
		expect(await todosOf(run.id)).toEqual([
			{ id: 1, text: "Fix the README typo", state: "done" },
			{ id: 2, text: "Add a thanks line", state: "dropped" },
			{ id: 3, text: "Sign the README", state: "open" },
		]);

		const resumed = await workflows(["resume", run.id ?? "", "--answer", "Thank the reader in one line", "--json"], {
			cwd: root,
			script: { items: [[THIRD]], edits: [THANKED], commit: THANKS },
		});

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["split", ...SHIP, "judge", "harvest"]);
		const split = resumed.model.find("split")?.prompt;
		expect(split).toContain("## rundown\nRundown 1");
		expect(split).toContain("## answer\nThank the reader in one line");
		expect(progressOf(resumed.stderr)).toEqual(expect.arrayContaining(["✓ split", "✓ part 3/3: Thank the reader"]));
		expect(JSON.parse(resumed.stdout[1] ?? "").report).toEqual([
			expect.stringMatching(/^done Fix the README in 2 parts, judge 1\.00, [0-9a-f]+$/),
			itemLine(COMMIT.subject),
			itemLine(THANKS.subject),
			"branch docs/readme",
		]);
		expect(git(worktree, "rev-parse", "HEAD~2")).toBe(start);
		expect(await todosOf(run.id)).toEqual([
			{ id: 1, text: "Fix the README typo", state: "done" },
			{ id: 2, text: "Add a thanks line", state: "dropped" },
			{ id: 3, text: "Sign the README", state: "dropped" },
			{ id: 4, text: "Thank the reader", state: "done" },
		]);
	});

	it("resets an escalated part, and gives the rundown its status and the findings of its last review", async () => {
		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], verdicts: ["ESCALATE"] },
		});

		expect(run.code).toBe(3);
		expect(run.model.count("judge")).toBe(0);
		expect(run.model.count("implement")).toBe(1);
		const rundown = run.model.find("rundown")?.prompt;
		expect(rundown).toContain("## status\nescalated\n");
		expect(rundown).toContain("## findings\nFindings 1: replace wrold with world in README.md.");
		expect(rundown).toContain("## reason\nReason 1: the item does not say which word.\n");
		expect(run.stdout[1]).toContain(
			"Rundown 1: the item failed.\n\nReason: Reason 1: the item does not say which word.\n\n",
		);
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD")).toBe(start);
	});

	it("removes the untracked files of the worktree after the reset of a failed part", async () => {
		const hook = join(repo, ".git", "hooks", "post-commit");
		await writeFile(hook, "#!/bin/sh\ntouch stray.txt\n");
		await chmod(hook, 0o755);

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], verdicts: ["ESCALATE"] },
		});

		expect(run.code).toBe(3);
		const worktree = worktreeOf(run.id);
		expect(existsSync(join(worktree, "stray.txt"))).toBe(false);
		expect(git(worktree, "rev-parse", "HEAD")).toBe(start);
	});

	it("fails and removes no file when the reset of a failed part is in the main checkout", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			[
				'const start = await sh(["git", "rev-parse", "HEAD"])',
				`return await run("campaign", { goal: ${JSON.stringify(GOAL)}, start })`,
			].join("\n"),
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "parent");
		const hook = join(repo, ".git", "hooks", "post-commit");
		await writeFile(hook, "#!/bin/sh\ntouch stray.txt\n");
		await chmod(hook, 0o755);

		const run = await workflows(["parent"], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED], verdicts: ["ESCALATE"] },
		});

		expect(run.code).not.toBe(0);
		const top = await realpath(repo);
		expect(run.stderr.join("\n")).toContain(
			`${top} is the main checkout of its repository: the campaign cleans only its own worktree`,
		);
		expect(existsSync(join(repo, "stray.txt"))).toBe(true);
		expect(run.model.count("rundown")).toBe(0);
	});

	it("resumes in the second item and repeats no call of the first", async () => {
		const first = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST, SECOND]], edits: [FIXED], interruptAt: { kind: "research", nth: 2 } },
		});

		expect(first.code).toBe(130);
		expect(first.model.calls.map((call) => call.kind)).toEqual(["split", ...SHIP]);

		const resumed = await workflows(["resume", first.id ?? "", "--json"], {
			cwd: root,
			script: { edits: [THANKED], commit: THANKS },
		});

		expect(resumed.code).toBe(0);
		expect(JSON.parse(resumed.stdout[1] ?? "").report).toEqual([
			expect.stringMatching(/^done Fix the README in 2 parts, judge 1\.00, [0-9a-f]+$/),
			itemLine(COMMIT.subject),
			itemLine(THANKS.subject),
			"branch docs/readme",
		]);
		// The pending nested ship task restarts at the same time as the campaign script replays to it, so its first
		// steps can come before the item line. They move under the item line when it comes.
		expect(progressOf(resumed.stderr)).toEqual([
			"✓ part 2/2: Add a thanks line",
			...itemSteps("+1 -0 in 1 file", THANKS.subject),
			...JUDGE_STEPS,
		]);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual([...SHIP, "judge", "harvest"]);
		const worktree = worktreeOf(first.id);
		const reflog = git(worktree, "reflog", "--format=%gs").split("\n");
		expect(reflog.filter((line) => line === `commit: ${COMMIT.subject}`)).toHaveLength(1);
		expect(git(worktree, "rev-list", "--count", `${start}..HEAD`)).toBe("2");
	});

	it("adds the divergence of an item to its item line, unless it is none", async () => {
		const diverged = { ...PASSING_JUDGE, divergence: "The README also thanks the team." };

		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: {
				items: [[FIRST, SECOND]],
				edits: [FIXED, THANKED],
				commit: [COMMIT, THANKS],
				judge: [PASSING_JUDGE, diverged],
			},
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(report.slice(1, 3)).toEqual([
			itemLine(COMMIT.subject),
			expect.stringMatching(
				new RegExp(`^ {2}[0-9a-f]+ ${THANKS.subject}, judge 1\\.00, divergence The README also thanks the team\\.$`),
			),
		]);
		expect(result.items.map(({ result }: { result: { divergence: string } }) => result.divergence)).toEqual([
			"none",
			diverged.divergence,
		]);
	});

	it("renames the campaign branch with a suffix when the name of the split subject exists", async () => {
		git(repo, "branch", "docs/readme");

		const run = await workflows(["campaign", "--json", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.change.branch).toBe("docs/readme-2");
		expect(report).toEqual([expect.any(String), itemLine(COMMIT.subject), "branch docs/readme-2"]);
		expect(git(worktreeOf(run.id), "branch", "--show-current")).toBe("docs/readme-2");
		expect(git(repo, "rev-parse", "docs/readme")).toBe(start);
	});

	it("keeps the campaign branch when the name of the split subject conflicts with an existing branch", async () => {
		git(repo, "branch", "docs");

		const run = await workflows(["campaign", GOAL], {
			cwd: repo,
			script: { items: [[FIRST]], edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		expect(run.stdout).toEqual([
			`run ${run.id}`,
			expect.stringMatching(/^done Fix the README in 1 part, judge 1\.00, [0-9a-f]+$/),
			itemLine(COMMIT.subject),
			`branch docs/readme is in conflict with an existing branch; kept campaign/${run.id}`,
		]);
		expect(git(worktreeOf(run.id), "branch", "--show-current")).toBe(`campaign/${run.id}`);
	});

	it("runs the rename step again on resume after the rename was done", async () => {
		const gate = await gateGit(root, "branch -m docs/readme");
		const interrupt = new AbortController();

		const pending = workflows(["campaign", GOAL], {
			cwd: repo,
			interrupt,
			script: { items: [[FIRST]], edits: [FIXED] },
		});

		await gate.reached();
		interrupt.abort();
		const first = await pending;
		await gate.open();
		expect(first.code).toBe(130);
		const worktree = worktreeOf(first.id);
		expect(git(worktree, "branch", "--show-current")).toBe("docs/readme");

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: repo });
		expect(resumed.code).toBe(0);
		expect(resumed.model.calls).toEqual([]);
		expect(resumed.stdout).toEqual([
			`run ${first.id}`,
			expect.stringMatching(/^done Fix the README in 1 part, judge 1\.00, [0-9a-f]+$/),
			itemLine(COMMIT.subject),
			"branch docs/readme",
		]);
		expect(git(worktree, "branch", "--show-current")).toBe("docs/readme");
		expect(git(repo, "branch", "--format=%(refname:short)")).toBe("docs/readme\nmain");
	});
});
