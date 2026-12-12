import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { entriesPath } from "@vzlentin/harness/entries";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { LISTED } from "../src/cli/commands/list.ts";
import { SHOWN } from "../src/cli/commands/show.ts";
import { TASK } from "../src/run/version.ts";
import { OUTCOME } from "../src/tool.ts";
import {
	COMMIT,
	conversationOf,
	detached,
	gateGit,
	inputsOf,
	git,
	LESSON,
	lessoned,
	lessonLine,
	PASSING_JUDGE,
	REJECTING_JUDGE,
	piSettings,
	progressOf,
	repository,
	running,
	runsOf,
	sandbox,
	saveRun,
	startHost,
	statusesOf,
	storeOf,
	untimed,
	workflows,
	worktreeAt,
	logLine,
	mainSocket,
	childTasks,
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

const runs = () => runsOf(root);
const RUN_ID = Type.Object({ runId: Type.String() });

type Stored = {
	readonly kind: string;
	readonly label: string;
	readonly args: { readonly profile?: string; readonly cmd?: readonly string[] };
	readonly child?: { readonly calls: readonly Stored[] };
	readonly end?: { readonly result?: { readonly result?: object } };
};

const worktreeOf = (id: string | undefined) => worktreeAt(repo, id);
const FIXED = "# Demo\n\nHello world\n";
const SHIPPED = /^shipped Fix the README typo in (\d) rounds, judge ([\d.]+), [0-9a-f]+$/;

// The branch name of the subject of COMMIT.
const BRANCH = "fix/correct-the-readme-typo";
const TOOLS = ["read", "write", "edit", "bash"];

// The tools of the harness host, before the tools of the packages in Pi's settings.
const HARNESS_TOOLS = ["subagent", "todo", "codemode"];

const answers = (kind: string) =>
	["plan", "review", "findings", "commit", "judge", "implement", "harvest"].includes(kind) ? ["respond"] : [];

const NOTES = [
	"#0 planner: Plan 1: one word changes.",
	"#1 implementer r1: Implement 1: README.md had wrold.",
	"#2 reviewer r1: Findings 1: one word changes.",
	"#3 implementer r2: Implement 2: README.md had wrold.",
];

/** The run memory of the first `n` notes of the fake model, as the start of a prompt. */
const memory = (n: number) => `## memory\n${NOTES.slice(0, n).join("\n")}\n\n`;

describe("workflows ship", () => {
	it("ships a work item file in two rounds and keeps the checkout", async () => {
		await writeFile(join(repo, "AGENTS.md"), "Run the demo checks.\n");
		git(repo, "add", "AGENTS.md");
		git(repo, "commit", "-qm", "agents");
		start = git(repo, "rev-parse", "HEAD");
		await mkdir(join(root, "agent", "skills", "demo"), { recursive: true });
		await writeFile(
			join(root, "agent", "skills", "demo", "SKILL.md"),
			"---\nname: demo\ndescription: Use for demo work.\n---\nDemo.\n",
		);
		await writeFile(join(repo, "item.md"), "# Fix the README typo\n\nThe README says wrold.\n");
		await writeFile(join(repo, "notes.txt"), "local edit\n");
		git(repo, "add", "notes.txt");
		await writeFile(join(repo, "README.md"), "# Demo\n\nHello wrold\nunstaged\n");

		const judge = { ...PASSING_JUDGE, status: "blocked", extra: "x" };

		const run = await workflows(["ship", "--json", "item.md"], {
			cwd: repo,
			script: { edits: [FIXED, `${FIXED}Thanks.\n`], verdicts: ["FIX", "SHIP"], judge },
		});

		expect(progressOf(run.stderr)).toEqual([
			"✓ research",
			"✓ plan",
			"✓ implement",
			"  +1 -1 in 1 file",
			"✓ round 1/3: review",
			"  FIX",
			"✓ round 2/3: implement",
			"  +1 -0 in 1 file",
			"✓ round 2/3: review",
			"  SHIP",
			expect.stringMatching(/^commit [0-9a-f]+ fix: correct the README typo$/),
			"✓ judge",
			"  judge 1.00",
		]);
		expect(JSON.parse(run.stderr[0] ?? "")).toEqual({ progress: ["◉ research"], status: "research" });
		expect(statusesOf(run.stderr)).toEqual([
			"research",
			"plan",
			"implement",
			"-",
			"round 1/3: review",
			"round 2/3: implement",
			"round 2/3: review",
			"-",
			"judge",
			"-",
		]);
		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(run.stdout).toHaveLength(2);
		expect(run.stdout[0]).toBe(`run ${run.id}`);
		expect(report).toEqual([expect.stringMatching(SHIPPED), `branch ${BRANCH}`]);
		expect(report[0]).toContain("in 2 rounds, judge 1.00,");
		expect(result).toMatchObject({ ...PASSING_JUDGE, status: "shipped", memory: NOTES, divergence: "none" });
		expect(result).not.toHaveProperty("extra");
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-parse", "HEAD^")).toBe(start);
		expect(result.change).toEqual({ repository: await realpath(repo), branch: BRANCH });
		expect(result).not.toHaveProperty("branch");
		expect(git(worktree, "branch", "--show-current")).toBe(BRANCH);
		expect(git(repo, "branch", "--list", `ship/${run.id}`)).toBe("");
		expect(git(worktree, "log", "-1", "--format=%B")).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		expect(report[0]).toContain(git(worktree, "rev-parse", "--short", "HEAD"));
		expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(`${FIXED}Thanks.\n`);

		expect(git(repo, "branch", "--show-current")).toBe("main");
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
		expect(git(repo, "status", "--porcelain")).toBe(" M README.md\nA  notes.txt\n?? item.md");

		const item = join(repo, "item.md");
		const shown = await workflows(["show", run.id ?? "", "--json"], { cwd: root });
		const tree: unknown = JSON.parse(shown.stdout[0] ?? "");
		expect(Value.Check(SHOWN, tree)).toBe(true);
		expect(tree).toMatchObject({ runId: run.id, item });
		const listed = await workflows(["list", "--json"], { cwd: root });
		const rows: unknown = JSON.parse(listed.stdout[0] ?? "");
		expect(Value.Check(Type.Array(LISTED), rows)).toBe(true);
		expect(rows).toEqual([expect.objectContaining({ runId: run.id, item })]);
		const inputs = await inputsOf(run.id);
		expect(inputs.filter((input) => input.item !== undefined)).toEqual([
			expect.objectContaining({ runId: run.id, item }),
		]);
		expect(inputs.length).toBeGreaterThan(1);

		const calls = run.model.calls;
		expect(calls.map((call) => call.kind)).toEqual([
			"research",
			"plan",
			"implement",
			"review",
			"findings",
			"implement",
			"review",
			"commit",
			"judge",
			"harvest",
		]);

		for (const call of calls.filter((call) => call.kind !== "harvest")) {
			expect(call.thinking).toBe("medium");
			expect(call.model).toBe("claude-opus-5-5");
			expect(call.tools).toEqual([...TOOLS, ...HARNESS_TOOLS, ...answers(call.kind)]);
			expect(call.sections.cwd).toBe(`<cwd>\n${worktree}\n</cwd>`);
			expect(call.sections.project_context).toContain("Run the demo checks.");
			expect(call.sections.skills).toContain("<name>demo</name>");
		}

		const research = run.model.find("research");
		const plan = run.model.find("plan");
		const implement = run.model.find("implement");
		const review = run.model.find("review");
		const findings = run.model.find("findings");

		for (const call of [research, plan]) expect(call?.prompt).not.toContain("## memory");
		expect(implement?.prompt.startsWith(`${memory(1)}Implement this plan`)).toBe(true);

		expect(review?.prompt.startsWith(`${memory(2)}Perform a deep code quality audit`)).toBe(true);
		expect(run.model.find("implement", 1)?.prompt.startsWith(`${memory(3)}Implement this plan`)).toBe(true);
		expect(run.model.find("review", 1)?.prompt.startsWith(`${memory(4)}Perform a deep code quality audit`)).toBe(true);

		// Only the first prompt of a session gets the memory.
		expect(findings?.prompt).not.toContain("## memory");

		expect(run.model.find("judge")?.prompt.startsWith("You are deciding whether to merge one change.")).toBe(true);
		expect(research?.prompt).toMatch(
			/^Research the codebase[\s\S]*work item\.\n\n## item\n# Fix the README typo\n\nThe README says wrold\.$/,
		);
		expect(plan?.prompt).toMatch(
			/^Plan this change\.\n[\s\S]*ambiguity\.\n\n## item\n# Fix the README typo\n\nThe README says wrold\.\n\n## research\nSummary: README\.md:1 says wrold\.\n\nWhen you are done, answer with respond: text is the plan contract \(the brief\) as you wrote it, /,
		);
		expect(implement?.prompt).toMatch(
			/AGENTS\.md` or the lockfile gives\.\n\nReport what changed and what is unfinished\.\n\n## item\n# Fix the README typo\n\nThe README says wrold\.\n\n## research\nSummary: README\.md:1 says wrold\.\n\n## plan\nProblem: README\.md says wrold\.\n\nWhen you are done/,
		);
		const patch = join(runs(), run.id ?? "", "round-1.patch");
		expect(review?.prompt).toContain(`\n\n## change\n${patch}\n\n## reply\nI fixed the typo in README.md.`);
		expect(await readFile(patch, "utf8")).toContain("-Hello wrold\n+Hello world\n");
		expect(review?.prompt).toMatch(
			/\n\nWhen you are done, answer with respond: SHIP if your review has no finding, FIX if it has one or more, ESCALATE if a finding needs a decision of a person that the work item and the plan do not give, or a change outside the work item\. A cosmetic note alone is not a finding: do not answer FIX for it\.$/,
		);
		// Each finding quotes its evidence, and a note of the memory or the reply settles no choice.
		expect(review?.prompt).toContain(
			"Give the evidence of each finding: its `path:line`, and the text of that line quoted exactly as it is in the code.",
		);
		expect(review?.prompt).not.toContain("Do not reopen a choice");
		// Round 1 checks completeness, then correctness, then structure, and numbers its findings.
		expect(review?.prompt).toContain(
			"## scope\nCheck the change in this order, before the order of the Output section: (1) completeness against the work item and the intent, (2) correctness: bugs, and test proof that can fail when the behavior breaks, not a tautological test, (3) structural simplification by the Standards. Number the findings F1..Fn.\n\nWhen you are done",
		);
		expect(review?.prompt).not.toContain("\n## findings\n");
		// From round 2, the review gets the full change from the start, the ledger of the last FIX review and the reply,
		// with the taste closed and a contested rebuttal escalated.
		const second = join(runs(), run.id ?? "", "round-2.patch");
		expect(run.model.find("review", 1)?.prompt).toContain(
			`\n\n## change\n${second}\n\n## findings\nFindings 1: replace wrold with world in README.md.\n\n## reply\nI fixed the typo in README.md.\n\n## scope\nReview the full change from the start commit, round-2.patch, against the findings of the earlier review (F1..Fn) and the reply. Structural taste is closed after round 1: do not report a new structural or style finding. Answer FIX only for (a) an Fi of the findings that is not resolved, (b) a concrete bug or regression anywhere in the change, with its file:line evidence or a failing repro or test, or (c) a requirement of the work item that is not built. An Fi that is not resolved keeps its number, and a new finding takes the next number. When the reply rebuts a finding with file:line or test evidence and you still disagree, answer ESCALATE at once, not FIX: no fix round settles a contested rebuttal.\n\nWhen you are done`,
		);
		expect(await readFile(second, "utf8")).toContain("-Hello wrold\n+Hello world\n");

		for (const call of run.model.calls) expect(call.prompt).not.toMatch(/fix\.patch|earlier rounds is settled/);
		expect((await readdir(join(runs(), run.id ?? ""))).filter((name) => name.endsWith(".patch")).sort()).toEqual([
			"round-1.patch",
			"round-2.patch",
		]);
		expect(findings?.prompt).toMatch(
			/^Give every finding of your review, each with its fix\. The next round fixes all of them\.\n\nWhen you are done, answer with respond: text is the findings, each with its fix, and notes are what your review checked and found sound, [\s\S]* Do not repeat the findings in the notes\./,
		);
		expect(run.model.find("implement", 1)?.prompt).toMatch(
			/## plan\nProblem: README\.md says wrold\.\n\n## findings\nFindings 1: /,
		);
		expect(run.model.find("judge")?.prompt).toMatch(new RegExp(`## base\\n${start}\\n\\n## head\\n[0-9a-f]{40}$`));
		expect(run.model.find("commit")?.prompt).toMatch(
			new RegExp(
				`^Write the commit message[\\s\\S]*Answer with respond: subject and body\\.\\n\\n## item\\n[\\s\\S]*\\n\\n## base\\n${start}\\n\\n## head\\n[0-9a-f]{40}$`,
			),
		);
	});

	it("gives every session the tools of the piDurable entries in Pi's packages, which close with the host", async () => {
		const pkg = join(root, "probe-package");
		await mkdir(pkg);
		await writeFile(
			join(pkg, "package.json"),
			JSON.stringify({ name: "probe", type: "module", piDurable: { extensions: ["./a.ts", "./b.ts"] } }),
		);
		await writeFile(
			join(pkg, "a.ts"),
			`import { appendFileSync, writeFileSync } from "node:fs";
export default function ({ durable, ai, events }) {
	const probe = durable.defineTool({
		name: "probe",
		description: "Probe",
		parameters: { type: "object", properties: {} },
		replay: "safe",
		execute: async (_args, api) => {
			appendFileSync(${JSON.stringify(join(root, "probe.log"))}, api.conversationId + "\\n");
			events.emit("probe", api.conversationId);
			return { output: [{ type: "text", text: "ok" }] };
		},
	});
	return {
		extensions: [durable.defineExtension({ name: "probe-a", tools: [probe] })],
		close: async () => writeFileSync(${JSON.stringify(join(root, "a.closed"))}, ""),
	};
}
`,
		);
		await writeFile(
			join(pkg, "b.ts"),
			`import { appendFileSync, writeFileSync } from "node:fs";
export default function ({ events }) {
	events.on("probe", (id) => appendFileSync(${JSON.stringify(join(root, "events.log"))}, id + "\\n"));
	return { extensions: [], close: async () => writeFileSync(${JSON.stringify(join(root, "b.closed"))}, "") };
}
`,
		);
		await piSettings(root, [pkg]);
		const untrusted = join(root, "untrusted-package");
		await mkdir(untrusted);
		await writeFile(
			join(untrusted, "package.json"),
			JSON.stringify({ name: "untrusted", type: "module", piDurable: { extensions: ["./index.ts"] } }),
		);
		await writeFile(join(untrusted, "index.ts"), 'throw new Error("untrusted package loaded");\n');
		await mkdir(join(repo, ".pi"));
		await writeFile(join(repo, ".pi", "settings.json"), JSON.stringify({ packages: [untrusted] }));

		const run = await workflows(["ship", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], probe: true },
		});

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual([
			"research",
			"plan",
			"implement",
			"review",
			"commit",
			"judge",
			"harvest",
		]);

		for (const call of run.model.calls)
			expect(call.tools).toEqual([...TOOLS, ...HARNESS_TOOLS, "probe", ...answers(call.kind)]);
		const probed = (await readFile(join(root, "probe.log"), "utf8")).trim().split("\n");
		expect(probed).toHaveLength(4);
		expect(new Set(probed).size).toBe(4);
		expect((await readFile(join(root, "events.log"), "utf8")).trim().split("\n")).toEqual(probed);
		expect(existsSync(join(root, "a.closed")) && existsSync(join(root, "b.closed"))).toBe(true);
		expect(run.model.results.slice(0, 2)).toEqual(["ok", expect.stringContaining("README.md")]);
	});

	it("blocks a round that changes nothing", async () => {
		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo, script: { edits: [] } });

		expect(run.code).toBe(1);
		expect(run.stdout).toEqual([
			`run ${run.id}`,
			`blocked Fix the README typo after 1 rounds: ${worktreeOf(run.id)}`,
			"I found nothing to change.",
		]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["research", "plan", "implement", "harvest"]);
		expect(git(repo, "branch", "--list", `ship/${run.id}`)).toContain(`ship/${run.id}`);
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD")).toBe(start);
	});

	it("ships with --direct with no research or plan turn, and gives the implementer the item once as its plan", async () => {
		const run = await workflows(["ship", "--direct", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "shipped", rounds: 1 });
		expect(report[0]).toMatch(SHIPPED);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["implement", "review", "commit", "judge", "harvest"]);
		const prompt = run.model.find("implement")?.prompt ?? "";
		expect(prompt.split("Fix the README typo")).toHaveLength(2);
		expect(prompt).toContain("\n\n## plan\nFix the README typo");
		expect(progressOf(run.stderr).slice(0, 2)).toEqual(["✓ implement", "  +1 -1 in 1 file"]);
	});

	it("blocks a --direct ship whose implement changes nothing, after 1 rounds", async () => {
		const run = await workflows(["ship", "--direct", "Fix the README typo"], { cwd: repo, script: { edits: [] } });

		expect(run.code).toBe(1);
		expect(run.stdout).toEqual([
			`run ${run.id}`,
			`blocked Fix the README typo after 1 rounds: ${worktreeOf(run.id)}`,
			"I found nothing to change.",
		]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["implement", "harvest"]);
	});

	it("ships with judge false with no judge turn, and a report line with no judge score", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "caller.js"),
			'export const meta = { exit: { shipped: 0 } }\nconst { runId: _runId, ...result } = await run("ship", { item: "Fix the README typo", repo: ".", judge: false })\nreturn result',
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "caller");
		const run = await workflows(["caller", "--json"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({
			status: "shipped",
			rounds: 1,
			head: expect.stringMatching(/^[0-9a-f]+$/),
			subject: "fix: correct the README typo",
		});
		expect(result).not.toHaveProperty("score");
		expect(result.report[0]).toBe(`shipped Fix the README typo in 1 rounds, ${result.head}`);
		expect(run.model.calls.map((call) => call.kind)).not.toContain("judge");
	});

	it("ends escalated with exit 1 when the reviewer escalates, with the reason and the findings, and no commit turn or judge", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], verdicts: ["ESCALATE"] },
		});

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const reason = "Reason 1: the item does not say which word.";
		expect(report).toEqual([`escalated Fix the README typo after 1 rounds: ${worktreeOf(run.id)}`, reason]);
		expect(result).toMatchObject({
			status: "escalated",
			rounds: 1,
			reason,
			findings: ["Findings 1: replace wrold with world in README.md."],
		});
		expect(run.model.calls.map((call) => call.kind)).toEqual([
			"research",
			"plan",
			"implement",
			"review",
			"findings",
			"harvest",
		]);
	});

	it("ends with the status of an rpi run that did not implement, and exits 1 for that undeclared status", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "rpi.js"), 'return { status: "deferred", rounds: 1, reply: "later" }');
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "rpi");

		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo });

		expect([run.code, run.stdout]).toEqual([
			1,
			[`run ${run.id}`, `deferred Fix the README typo after 1 rounds: ${worktreeOf(run.id)}`],
		]);
		expect(run.model.calls).toEqual([]);
	});

	it("prints one JSON outcome line with --json, at the start and at resume", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [], interruptAt: { kind: "implement", nth: 1 } },
		});

		expect(run.code).toBe(130);
		expect(run.stdout).toEqual([
			`run ${run.id}`,
			JSON.stringify({ runId: run.id, state: "running", follow: "detached" }),
		]);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], { cwd: repo, script: { edits: [] } });

		const result = {
			status: "blocked",
			rounds: 1,
			reply: "I found nothing to change.",
			handoff: "Problem: README.md says wrold.",
			memory: NOTES.slice(0, 2),
		};

		const change = { repository: await realpath(repo), branch: `ship/${run.id}` };

		expect(resumed.code).toBe(1);
		expect(existsSync(join(runs(), run.id ?? "", "worktree"))).toBe(false);
		const report = [`blocked Fix the README typo after 1 rounds: ${worktreeOf(run.id)}`, result.reply];
		expect(resumed.stdout).toEqual([
			`run ${run.id}`,
			JSON.stringify({
				runId: run.id,
				state: "done",
				result: { status: "blocked", code: 1 },
				value: { ...result, report, lessons: [], change },
				report,
			}),
		]);

		const item = await workflows(["ship", "--", "--json"], { cwd: repo, script: { edits: [] } });
		expect(item.stdout.slice(1, 2)).toEqual([expect.stringMatching(/^blocked --json after 1 rounds: /)]);
	});

	it("distils no lessons by default, with one low summarizer turn at the end", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.lessons).toEqual([]);
		expect(report).toEqual([expect.stringMatching(SHIPPED), `branch ${BRANCH}`]);
		expect(run.model.calls.map((call) => call.kind).filter((kind) => kind === "harvest")).toEqual(["harvest"]);
		expect(run.model.calls.at(-1)?.kind).toBe("harvest");
		expect(run.model.find("harvest")?.thinking).toBe("low");
	});

	it("distils the lessons of the notes into the result and the report", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], lessons: [LESSON] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.lessons).toEqual([lessoned(run.id)]);
		expect(report).toEqual([expect.stringMatching(SHIPPED), lessonLine(run.id), `branch ${BRANCH}`]);
		const prompt = run.model.find("harvest")?.prompt ?? "";
		expect(prompt).toMatch(
			/^Distil the lessons of this run\.\n[\s\S]*Answer with respond: lessons\.\n\n## item\nFix the README typo\n\n## outcome\n/,
		);
		expect(prompt).toContain(`\n\n## run\n${run.id}\n\n## notes\n${NOTES.slice(0, 2).join("\n")}`);
		const outcome = JSON.parse(/\n## outcome\n(.*)\n\n## run\n/.exec(prompt)?.[1] ?? "");
		expect(outcome).toMatchObject({ status: "shipped", subject: COMMIT.subject, divergence: "none" });
		expect(outcome).not.toHaveProperty("report");
		expect(outcome).not.toHaveProperty("memory");
	});

	it("makes the evidence of each lesson name this run, whatever run the model names", async () => {
		const copied = { ...LESSON, evidence: "run:20260101T000000-abcd1234 #3" };
		const bare = { ...LESSON, evidence: "#3" };

		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], lessons: [copied, bare] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const evidence = `run:${run.id} #3`;
		expect(result.lessons.map((lesson: { evidence: string }) => lesson.evidence)).toEqual([evidence, evidence]);
		const line = `  lesson When a typo fix: grep the whole repository instead of one file. (${evidence})`;
		expect(report).toEqual([expect.stringMatching(SHIPPED), line, line, `branch ${BRANCH}`]);
		expect(run.model.find("harvest")?.prompt).not.toContain("20260101T000000-abcd1234");
	});

	it("makes no harvest turn when the run memory is empty", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], verdicts: ["SHIP"], silent: true, lessons: [LESSON] },
		});

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result.memory).toEqual([]);
		expect(result.lessons).toEqual([]);
		expect(run.model.count("harvest")).toBe(0);
	});

	it("continues a harvest turn interrupted by Ctrl+C, and keeps its lessons at the next resume", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], interruptAt: { kind: "harvest", nth: 1 } },
		});

		expect(run.code).toBe(130);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], {
			cwd: repo,
			script: { edits: [FIXED], lessons: [LESSON] },
		});

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["harvest"]);
		expect(resumed.model.find("harvest")?.prompt).toContain(`## notes\n${NOTES.slice(0, 2).join("\n")}`);
		const { value: result, report } = JSON.parse(resumed.stdout[1] ?? "");
		expect(result).toMatchObject({ divergence: "none", lessons: [lessoned(run.id)] });
		expect(report).toContain(lessonLine(run.id));

		const again = await workflows(["resume", run.id ?? "", "--json"], { cwd: repo, script: { edits: [FIXED] } });
		expect(again.stdout).toEqual(resumed.stdout);
		expect(again.model.calls).toEqual([]);
	});

	it("stops at the round limit, keeps the implementer's own commits, and cuts a long note", async () => {
		const note = `${"/very/long/path".repeat(30)} ${"word ".repeat(80)}ends here.`;

		const run = await workflows(["ship", "--json", "--rounds", "2", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED, `${FIXED}More.\n`], verdicts: ["FIX", "FIX"], commits: true, note },
		});

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(run.stdout).toHaveLength(2);
		expect(run.stdout[0]).toBe(`run ${run.id}`);
		expect(report).toEqual([`stopped Fix the README typo after 2 rounds: ${worktreeOf(run.id)}`]);
		expect(result.handoff).toBe(
			"Problem: README.md says wrold.\n\n## findings\nFindings 1: replace wrold with world in README.md.",
		);
		expect(result.findings).toEqual(["Findings 2: replace wrold with world in README.md."]);
		expect(result).not.toHaveProperty("reason");
		expect(run.model.calls.map((call) => call.kind)).toEqual(
			[
				["research", "plan"],
				["implement", "review", "findings"],
				["implement", "review", "findings", "harvest"],
			].flat(),
		);

		// The long note loses its words, then the end of its first word, a path longer than a note, to fit the 280
		// bytes of a note.
		const long = result.memory.find((line: string) => line.startsWith("#2 "));
		const cut = long.slice("#2 ".length);
		expect(cut).toMatch(/^implementer r1: (\/very\/long\/path)+\/[a-z/]*$/);
		expect(Buffer.byteLength(cut)).toBe(280);
		expect(result.memory).toEqual([
			...NOTES.slice(0, 2),
			`#2 ${cut}`,
			"#3 reviewer r1: Findings 1: one word changes.",
			"#4 implementer r2: Implement 2: README.md had wrold.",
			`#5 ${cut.replace("r1", "r2")}`,
			"#6 reviewer r2: Findings 2: one word changes.",
		]);
		expect(git(worktreeOf(run.id), "log", "--format=%s")).toBe("implementer 2\nimplementer 1\ninitial");
		expect(run.model.find("review")?.prompt).toContain("round-1.patch");
		expect(await readFile(join(runs(), run.id ?? "", "round-2.patch"), "utf8")).toMatch(
			/-Hello wrold\n\+Hello world\n\+More\./,
		);
		expect(await readdir(join(runs(), run.id ?? ""))).not.toContain("round-2-fix.patch");
	});

	it("retries a failed Git step on resume", async () => {
		const hook = join(repo, ".git", "hooks", "pre-commit");
		await writeFile(hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n");
		await chmod(hook, 0o755);

		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo, script: { edits: [FIXED] } });

		const failed = [
			expect.stringMatching(/^failed Fix the README typo: child run \S+ failed: sh -c failed: lint failed$/),
			`continue with: workflows resume ${run.id}`,
		];

		expect(run.code).toBe(1);
		expect(run.stdout).toEqual([`run ${run.id}`]);
		expect(run.stderr.slice(-2)).toEqual(failed);

		const again = await workflows(["resume", run.id ?? ""], { cwd: repo });
		expect([again.code, again.stderr, again.model.calls]).toEqual([1, ["implement", ...failed], []]);

		await rm(hook);
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: repo });
		expect(resumed.code).toBe(0);
		expect(resumed.stdout[1]).toMatch(SHIPPED);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["review", "commit", "judge", "harvest"]);
	});

	it("sends a failed turn again on resume, with Pi's retry settings", async () => {
		const run = await workflows(["ship", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], failAt: { kind: "plan", nth: 1 } },
		});

		expect(run.code).toBe(1);
		expect(run.stderr.at(-2)).toMatch(
			/^failed Fix the README typo: child run \S+ failed: The \S+ turn was not answered: model_error/,
		);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["research"]);

		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root, script: { edits: [FIXED] } });
		expect(resumed.code).toBe(0);
		expect(resumed.stdout).toEqual([`run ${run.id}`, expect.stringMatching(SHIPPED), `branch ${BRANCH}`]);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual([
			"plan",
			"implement",
			"review",
			"commit",
			"judge",
			"harvest",
		]);
	});

	it("uses the retry settings of Pi's settings, not those of the project", async () => {
		await mkdir(join(repo, ".pi"));
		await writeFile(join(repo, ".pi", "settings.json"), JSON.stringify({ retry: { enabled: true, baseDelayMs: 1 } }));
		const script = { edits: [FIXED], failAt: { kind: "plan", nth: 1 } } as const;

		const project = await workflows(["ship", "Fix the README typo"], { cwd: repo, script });
		expect(project.code).toBe(1);
		expect(project.model.calls.map((call) => call.kind)).toEqual(["research"]);

		await piSettings(root, [], { retry: { enabled: true, baseDelayMs: 1 } });
		const user = await workflows(["ship", "Fix the README typo"], { cwd: repo, script });
		expect(user.code).toBe(0);
		expect(user.stdout[1]).toMatch(SHIPPED);
	});

	it("removes the run directory when the host does not load workflows", async () => {
		// The host started before the command set the entry of workflows.
		await writeFile(entriesPath(), "{}");
		const host = await startHost();

		const run = await workflows(["ship", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED] },
			host,
		}).finally(() => host.close());

		expect([run.code, run.stdout]).toEqual([1, []]);
		expect(run.stderr).toEqual([
			`workflows: Unknown task kind: workflows.run: the harness host started before it had the entry of workflows (the harness host at ${mainSocket()}, pid ${process.pid})`,
		]);
		expect(existsSync(runs()) ? await readdir(runs()) : []).toEqual([]);
	});

	it("fails the ship when the judge fails, keeps its commit, and judges again on resume", async () => {
		const run = await workflows(["ship", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], judge: "1 PASS\n2 PASS" },
		});

		expect(run.code).toBe(1);
		expect(run.stderr.at(-2)).toMatch(
			/^failed Fix the README typo: child run \S+ failed: the answer did not call respond$/,
		);
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "log", "-1", "--format=%B")).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		expect(run.model.count("commit")).toBe(1);

		const resumed = await workflows(["resume", run.id ?? ""], { cwd: repo });
		expect(resumed.code).toBe(0);
		expect(resumed.stdout).toEqual([`run ${run.id}`, expect.stringMatching(SHIPPED), `branch ${BRANCH}`]);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["judge", "harvest"]);
	});

	it("clones a GitHub repository through gh", async () => {
		const remote = join(root, "github", "octocat", "calibre");
		await repository(remote);
		git(remote, "checkout", "-qb", "develop");
		await writeFile(join(remote, "CHANGES.md"), "develop\n");
		git(remote, "add", "CHANGES.md");
		git(remote, "commit", "-qm", "develop");
		const develop = git(remote, "rev-parse", "HEAD");
		git(remote, "checkout", "-q", "main");

		const run = await workflows(["ship", "--repo", "calibre", "--base", "develop", "Fix the README typo"], {
			cwd: root,
			script: { edits: [FIXED], judge: PASSING_JUDGE },
		});

		expect(run.code).toBe(0);
		expect(await readFile(join(root, "gh.log"), "utf8")).toBe(
			`repo clone calibre ${join(runs(), run.id ?? "", "repository")}\n`,
		);
		expect(run.stdout[1]).toMatch(SHIPPED);
		const worktree = join(runs(), run.id ?? "", ".worktrees", "repository", run.id ?? "");
		expect(git(worktree, "rev-parse", "HEAD^")).toBe(develop);
		expect(git(worktree, "log", "-1", "--format=%B")).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		expect(git(worktree, "branch", "--show-current")).toBe("fix/correct-the-readme-typo");
		expect(run.model.count("commit")).toBe(1);
		expect(git(remote, "branch", "--list", "ship/*")).toBe("");

		const owned = await workflows(["ship", "--repo", "octocat/calibre", "Fix the README typo"], {
			cwd: root,
			script: { edits: [FIXED], judge: PASSING_JUDGE },
		});

		expect(owned.code).toBe(0);
		const cloned = join(runs(), owned.id ?? "", ".worktrees", "repository", owned.id ?? "");
		expect(git(cloned, "rev-parse", "HEAD^")).toBe(git(remote, "rev-parse", "main"));
	});

	it("exits 1 with the result rejected when question 1 fails, and keeps the commit", async () => {
		const zero = { ...PASSING_JUDGE, answers: ["FAIL" as const, ...PASSING_JUDGE.answers.slice(1)] };

		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], judge: zero },
		});

		expect(run.code).toBe(1);
		const outcome = JSON.parse(run.stdout[1] ?? "");
		expect(Value.Check(OUTCOME, outcome)).toBe(true);
		expect(outcome).toMatchObject({ state: "done", result: { status: "rejected", code: 1, score: 6 / 7 } });
		expect(outcome.value.score).toBe(6 / 7);
		expect(outcome.report[0]).toMatch(/^rejected Fix the README typo in 1 rounds, judge 0\.86, [0-9a-f]+$/);
		const listed = await workflows(["list", "--json"], { cwd: repo });
		expect(JSON.parse(listed.stdout[0] ?? "")).toEqual([
			expect.objectContaining({ runId: run.id, result: { status: "rejected", code: 1, score: 6 / 7 } }),
		]);
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-parse", "--short", "HEAD")).toBe(outcome.value.head);
		expect(git(worktree, "rev-parse", "HEAD^")).toBe(start);
		expect(git(worktree, "log", "-1", "--format=%B")).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
	});

	it("exits 1 with the result rejected when only question 4 fails, and keeps the commit", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], judge: REJECTING_JUDGE },
		});

		expect(run.code).toBe(1);
		const outcome = JSON.parse(run.stdout[1] ?? "");
		expect(outcome).toMatchObject({ state: "done", result: { status: "rejected", code: 1, score: 6 / 7 } });
		expect(outcome.value.findings).toEqual(REJECTING_JUDGE.findings);
		expect(outcome.report[0]).toMatch(/^rejected Fix the README typo in 1 rounds, judge 0\.86, [0-9a-f]+$/);
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "rev-parse", "--short", "HEAD")).toBe(outcome.value.head);
		expect(git(worktree, "rev-parse", "HEAD^")).toBe(start);
	});

	it("uses a relative local repository and a piped work item", async () => {
		const run = await workflows(["ship", "--repo", "repo"], {
			cwd: root,
			stdin: "Fix the README typo\n",
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		expect(existsSync(join(root, "gh.log"))).toBe(false);
		expect(git(repo, "branch", "--list", BRANCH)).toContain(BRANCH);
		expect(git(worktreeOf(run.id), "rev-parse", "HEAD^")).toBe(start);
	});

	it("ships onto the --branch branch from the start, and keeps it", async () => {
		const run = await workflows(["ship", "--json", "--branch", "docs/typo", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.change.branch).toBe("docs/typo");
		expect(report).toEqual([expect.stringMatching(SHIPPED), "branch docs/typo"]);
		expect(git(worktreeOf(run.id), "branch", "--show-current")).toBe("docs/typo");
		expect(git(repo, "branch", "--format=%(refname:short)")).toBe("docs/typo\nmain");
		const shown = JSON.parse((await workflows(["show", run.id ?? "", "--json"], { cwd: repo })).stdout[0] ?? "");
		expect(shown.branch).toBe("docs/typo");
	});

	it("rejects a --branch name that is not valid or exists before the run", async () => {
		git(repo, "branch", "docs/typo");

		for (const [name, error] of [
			["bad..name", "--branch bad..name is not a valid branch name"],
			["docs/typo", "--branch docs/typo exists"],
		]) {
			const run = await workflows(["ship", "--branch", name ?? "", "Fix the README typo"], { cwd: repo });

			expect(run.code).toBe(2);
			expect(run.stderr[0]).toBe(`workflows: ${error}`);
			expect(run.id).toBeUndefined();
			expect(run.model.calls).toEqual([]);
		}
	});

	it("keeps the run branch when the name of the subject conflicts with an existing branch", async () => {
		git(repo, "branch", "fix");

		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.change.branch).toBe(`ship/${run.id}`);
		expect(report).toEqual([
			expect.stringMatching(SHIPPED),
			`branch ${BRANCH} is in conflict with an existing branch; kept ship/${run.id}`,
		]);
		expect(git(worktreeOf(run.id), "branch", "--show-current")).toBe(`ship/${run.id}`);
	});

	it("names the commit and the branch from the work item when the commit answer has no subject", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], commit: { subject: " ", body: "" } },
		});

		expect(run.code).toBe(0);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "shipped", subject: "Fix the README typo" });
		expect(result.change.branch).toBe("fix-the-readme-typo");
		expect(result.divergence).toBe("none");
		expect(result.score).toBe(1);
		expect(report).toEqual([expect.stringMatching(SHIPPED), "branch fix-the-readme-typo"]);
		const worktree = worktreeOf(run.id);
		expect(git(worktree, "log", "-1", "--format=%B")).toBe("Fix the README typo");
		expect(git(worktree, "branch", "--show-current")).toBe("fix-the-readme-typo");
	});

	it("logs and reports a failed commit message turn, and commits with the subject of the work item", async () => {
		const run = await workflows(["ship", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], failAt: { kind: "commit", nth: 1 } },
		});

		expect(run.code).toBe(0);

		const failed = expect.stringMatching(
			/^commit message failed on Fix the README typo: The \S+ turn was not answered: model_error "overloaded", so the message is the subject of the item$/,
		);

		expect(run.stderr).toContainEqual(failed);
		expect(run.stdout).toEqual([`run ${run.id}`, expect.stringMatching(SHIPPED), failed, "branch fix-the-readme-typo"]);
		expect(git(worktreeOf(run.id), "log", "-1", "--format=%B")).toBe("Fix the README typo");
	});

	it("gives the divergence of the judge answer in the result, on one line, and not in the commit", async () => {
		const divergence = "The commit also fixes\n  the README title.";

		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], judge: { ...PASSING_JUDGE, divergence } },
		});

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "shipped", divergence: "The commit also fixes the README title." });
		const message = git(worktreeOf(run.id), "log", "-1", "--format=%B");
		expect(message).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
	});

	it("squashes with the message of the commit turn before the judge, so the judge sees the message", async () => {
		const run = await workflows(["ship", "--json", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED], needsBody: true },
		});

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "shipped", subject: COMMIT.subject, findings: PASSING_JUDGE.findings });
		expect(result.score).toBe(1);
		const message = git(worktreeOf(run.id), "log", "-1", "--format=%B");
		expect(message).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
	});

	it("replaces package prompts with the prompts of a --prompts folder", async () => {
		await mkdir(join(root, "prompts"));
		await writeFile(join(root, "prompts", "plan.md"), "---\ndescription: x\n---\nPlan this change. MARKER\n\n$@\n");

		const run = await workflows(["ship", "--prompts", "prompts", "--repo", "repo", "Fix the README typo"], {
			cwd: root,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		expect(run.model.find("plan")?.prompt).toMatch(
			/^Plan this change\. MARKER\n\n## item\nFix the README typo\n\n## research\n/,
		);
		expect(run.model.find("research")?.prompt).toMatch(/^Research the codebase/);
	});

	it("uses the agents table and prompts of the project folder", async () => {
		const project = join(repo, ".workflows");
		await mkdir(join(project, "prompts"), { recursive: true });
		await writeFile(
			join(project, "agents.json"),
			JSON.stringify({ planner: { model: "anthropic/claude-opus-5-5", thinking: "high" } }),
		);
		await writeFile(join(project, "prompts", "plan.md"), "---\ndescription: x\n---\nPlan this change. PROJECT\n\n$@\n");

		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const plan = run.model.find("plan");
		expect([plan?.kind, plan?.thinking]).toEqual(["plan", "high"]);
		expect(plan?.prompt).toMatch(/^Plan this change\. PROJECT\n\n## item\nFix the README typo\n\n## research\n/);
	});

	it("adds the text of a project prompts/<name>.after.md at the end of the prompt of that name", async () => {
		const prompts = join(repo, ".workflows", "prompts");
		await mkdir(prompts, { recursive: true });
		await writeFile(
			join(prompts, "plan.after.md"),
			"---\ndescription: x\n---\n\nAlso keep the house rules. AFTER\n\n$@\n",
		);

		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		expect(run.model.find("plan")?.prompt).toMatch(
			/^Plan this change\.[\s\S]*\n\nAlso keep the house rules\. AFTER\n\n## item\nFix the README typo\n/,
		);
		expect(run.model.find("research")?.prompt).not.toMatch(/AFTER/);
	});

	it("adds the text of a project prompts/<name>.after.md to the project prompts/<name>.md", async () => {
		const prompts = join(repo, ".workflows", "prompts");
		await mkdir(prompts, { recursive: true });
		await writeFile(join(prompts, "plan.md"), "---\ndescription: x\n---\nPlan this change. PROJECT\n\n$@\n");
		await writeFile(join(prompts, "plan.after.md"), "Also keep the house rules. AFTER\n");

		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		expect(run.model.find("plan")?.prompt).toMatch(
			/^Plan this change\. PROJECT\n\nAlso keep the house rules\. AFTER\n\n## item\nFix the README typo\n/,
		);
	});

	it("adds the text of a <name>.after.md of a --prompts folder, in place of the one of the project", async () => {
		await mkdir(join(root, "prompts"));
		await writeFile(join(root, "prompts", "plan.after.md"), "Given rules. GIVEN\n");
		const project = join(repo, ".workflows", "prompts");
		await mkdir(project, { recursive: true });
		await writeFile(join(project, "plan.after.md"), "Project rules. PROJECT\n");

		const run = await workflows(["ship", "--prompts", "prompts", "--repo", "repo", "Fix the README typo"], {
			cwd: root,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const plan = run.model.find("plan")?.prompt ?? "";
		expect(plan).toMatch(/^Plan this change\.[\s\S]*\n\nGiven rules\. GIVEN\n\n## item\n/);
		expect(plan).not.toMatch(/PROJECT/);

		await writeFile(join(root, "prompts", "nope.after.md"), "Text.\n");

		const failed = await workflows(["ship", "--prompts", "prompts", "--repo", "repo", "Fix the README typo"], {
			cwd: root,
		});

		expect([failed.code, failed.stderr[0]]).toEqual([
			1,
			expect.stringContaining(`${join(root, "prompts")}/nope.after.md adds to no prompt`),
		]);
	});

	it("keeps the text of a prompts/<name>.after.md when the overlay of a run() call replaces the prompt", async () => {
		const folder = join(repo, ".workflows");
		await mkdir(join(folder, "prompts"), { recursive: true });
		await mkdir(join(folder, "scripts"));
		await writeFile(join(folder, "prompts", "plan.after.md"), "Also keep the house rules. AFTER\n");
		const overlay = JSON.stringify({ "prompts/plan.md": "---\ndescription: x\n---\nScript: overlaid plan\n$@" });
		await writeFile(join(folder, "scripts", "parent.js"), `return await run("child", { overlay: ${overlay} })`);
		await writeFile(
			join(folder, "scripts", "child.js"),
			"return { reply: await agent(await prompts.plan()), instructions: prompts.plan.instructions }",
		);

		const run = await workflows(["parent"], { cwd: repo });

		expect(run.code).toBe(0);
		expect(run.model.calls.map(({ prompt }) => prompt)).toEqual([
			"Script: overlaid plan\n\nAlso keep the house rules. AFTER",
		]);
		expect(JSON.parse(run.stdout[1] ?? "")).toMatchObject({ instructions: "Script: overlaid plan" });
	});

	it("fails before a run starts on a project prompts/<name>.after.md with no prompt of that name", async () => {
		const prompts = join(repo, ".workflows", "prompts");
		await mkdir(prompts, { recursive: true });
		await writeFile(join(prompts, "nope.after.md"), "Text.\n");

		const run = await workflows(["ship", "Fix the README typo"], { cwd: repo });

		expect([run.code, run.stderr[0]]).toEqual([
			1,
			expect.stringContaining(`${prompts}/nope.after.md adds to no prompt`),
		]);
	});

	it("runs ship.js from another script in a new worktree on its branch, and leaves the checkout of the caller unchanged", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "caller.js"),
			'export const meta = { exit: { shipped: 0 } }\nreturn await run("ship", { item: "Fix the README typo", repo: ".", branch: "docs/child" })',
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "caller");
		start = git(repo, "rev-parse", "HEAD");
		const run = await workflows(["caller", "--json"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "shipped", rounds: 1, runId: expect.any(String) });
		expect(result.change).toEqual({ repository: await realpath(repo), branch: "docs/child" });
		expect(git(worktreeOf(result.runId), "branch", "--show-current")).toBe("docs/child");
		expect(git(worktreeOf(result.runId), "rev-parse", "HEAD~1")).toBe(start);
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	it("chains a thermoloop on the branch of a shipped change, in the worktree of the ship run", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "caller.js"),
			[
				"export const meta = { exit: { approved: 0 } }",
				'const shipped = await run("ship", { item: "Fix the README typo", repo: "." })',
				'const reviewed = await run("thermoloop", { change: shipped.change.branch })',
				"return { ...reviewed, shipped: shipped.change, shipRunId: shipped.runId }",
			].join("\n"),
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "caller");
		start = git(repo, "rev-parse", "HEAD");
		const run = await workflows(["caller", "--json"], { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(0);
		const { value, report } = JSON.parse(run.stdout[1] ?? "");
		expect(value.status).toBe("approved");
		expect(value.change).toEqual(value.shipped);
		expect(report.at(-1)).toBe(`worktree ${worktreeOf(value.shipRunId)}`);
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
		expect(git(repo, "status", "--porcelain")).toBe("");
	});

	it("rejects bad input before a run starts", async () => {
		const cases: [string[], string, number, string?][] = [
			[["ship", "  \n"], "workflows: the work item is empty", 1],
			[["ship"], "workflows: the work item is empty", 1, "\n\n"],
			[["ship"], "workflows: missing work item", 2],
			[
				["ship", "missing.md"],
				`workflows: cannot read work item ${join(repo, "missing.md")}: give text with no space that ends in .md on stdin`,
				1,
			],
			[["ship", "--rounds", "0", "Fix it"], "workflows: --rounds must be a positive integer", 2],
			[["ship", "Fix", "it"], "workflows: give the work item as one argument", 2],
			[["ship", "--pi", "pi", "Fix it"], "workflows: Unknown option '--pi'", 2],
			[["ship", "--prompts", "none", "Fix it"], `workflows: no prompts folder ${join(repo, "none")}`, 1],
			[["ship", "--prompts=.", "Fix it"], `workflows: ${repo}/README.md replaces no prompt of the package`, 1],
			[["resume", "/tmp/run"], "workflows: /tmp/run is not a run ID", 2],
			[["resume", "nothing"], `workflows: no run nothing in ${runs()}`, 4],
			[["nope", "goal.md"], "workflows: unknown command nope", 2],
		];

		for (const [argv, error, code, stdin] of cases) {
			const run = await workflows(argv, stdin === undefined ? { cwd: repo } : { cwd: repo, stdin });
			expect([run.code, run.stderr[0]], argv.join(" ")).toEqual([code, expect.stringContaining(error)]);
		}

		const outside = await workflows(["ship", "Fix it"], { cwd: root });
		expect(outside.stderr[0]).toBe(`workflows: ${root} is not in a Git repository`);
		const missing = await workflows(["ship", "--repo", "nowhere", "Fix it"], { cwd: root });
		expect(missing.stderr[0]).toMatch(/^workflows: gh repo clone nowhere failed: GraphQL: Could not resolve/);
		expect(missing.code).toBe(1);
		expect(existsSync(runs()) ? await readdir(runs()) : []).toEqual([]);
	});
});

describe("pastRuns", () => {
	it("gives the completed ship runs of the store, newest first, and a resume replays them", async () => {
		const project = join(repo, ".workflows");
		await mkdir(join(project, "prompts"), { recursive: true });
		await mkdir(join(project, "scripts"));
		await writeFile(join(project, "prompts", "probe.md"), "---\ndescription: x\n---\nProbe template.\n$@\n");
		await writeFile(
			join(project, "scripts", "past.js"),
			'export const meta = { args: { options: { type: "string", positional: true } } }\nreturn await pastRuns("ship", JSON.parse(args.options ?? "{}"))\n',
		);
		await writeFile(
			join(project, "scripts", "asking.js"),
			'const runs = await pastRuns("ship")\nawait input("Go?")\nreturn runs.map((run) => run.runId)\n',
		);
		git(repo, "add", ".workflows");
		git(repo, "commit", "-q", "-m", "project");
		const head = git(repo, "rev-parse", "HEAD");

		const ship = async (item: string) => {
			const run = await workflows(["ship", "--json", item], { cwd: repo, script: { edits: [FIXED] } });
			expect(run.code).toBe(0);

			return { runId: run.id ?? "", result: JSON.parse(run.stdout[1] ?? "").value };
		};

		const first = await ship("Fix the README typo");
		const second = await ship("Fix the README typo again");

		const failed = await workflows(["ship", "Fix it"], {
			cwd: repo,
			script: { edits: [FIXED], failAt: { kind: "plan", nth: 1 } },
		});

		expect(failed.code).toBe(1);

		const past = async (options?: {
			readonly runs?: readonly (string | undefined)[];
			readonly limit?: number;
			/** Not an option of pastRuns. */
			readonly last?: number;
		}) => {
			const run = await workflows(["past", ...(options === undefined ? [] : [JSON.stringify(options)])], { cwd: repo });

			return [run.code, run.code === 0 ? JSON.parse(run.stdout.at(-1) ?? "") : run.stderr[0]];
		};

		const all = await past();
		expect(all[0]).toBe(0);
		const runs = all[1];
		expect(runs.map((run: { runId: string }) => run.runId)).toEqual([second.runId, first.runId]);
		expect(runs[1]).toMatchObject({
			runId: first.runId,
			item: "Fix the README typo",
			repository: git(repo, "rev-parse", "--show-toplevel"),
			start: head,
			result: first.result,
		});
		expect(runs[0].result).toEqual(second.result);
		expect(runs[1].prompts.probe).toBe("Probe template.");
		expect(runs[1].prompts.plan).toMatch(/^Plan this change\./);
		expect(await past({ limit: 1 })).toEqual([0, [runs[0]]]);
		expect(await past({ runs: [first.runId] })).toEqual([0, [runs[1]]]);
		expect(await past({ runs: [failed.id] })).toEqual([1, `failed past: no completed ship run ${failed.id}`]);
		expect(await past({ runs: ["nope"] })).toEqual([1, "failed past: no completed ship run nope"]);
		expect(await past({ last: 1 })).toEqual([1, expect.stringMatching(/^failed past: pastRuns got bad arguments: /)]);

		const waiting = await workflows(["asking"], { cwd: repo });
		expect(waiting.code).toBe(3);
		const third = await ship("Fix the README typo once more");
		const resumed = await workflows(["resume", waiting.id ?? "", "--answer", "yes"], { cwd: repo });
		expect([resumed.code, JSON.parse(resumed.stdout.at(-1) ?? "")]).toEqual([0, [second.runId, first.runId]]);
		expect((await past({ limit: 1 }))[1][0].runId).toBe(third.runId);
	});

	it("leaves out a run of the workflow that waits for an answer", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "asked.js"), 'return await input("Go?")\n');
		await writeFile(join(scripts, "past.js"), 'return (await pastRuns("asked")).map((run) => run.runId)\n');

		const past = async () => {
			const run = await workflows(["past"], { cwd: repo });
			expect(run.code).toBe(0);

			return JSON.parse(run.stdout.at(-1) ?? "");
		};

		const asked = await workflows(["asked"], { cwd: repo });
		expect(asked.code).toBe(3);
		expect(await past()).toEqual([]);
		const answered = await workflows(["resume", asked.id ?? "", "--answer", "yes"], { cwd: repo });
		expect(answered.code).toBe(0);
		expect(await past()).toEqual([asked.id]);
	});

	it("gives a run of any workflow for null", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "other.js"), 'return "done"\n');
		await writeFile(
			join(scripts, "past.js"),
			'export const meta = { args: { id: { type: "string", positional: true } } }\nreturn (await pastRuns(null, { runs: [args.id] })).map((run) => run.runId)\n',
		);

		const other = await workflows(["other"], { cwd: repo });
		expect(other.code).toBe(0);
		const found = await workflows(["past", other.id ?? ""], { cwd: repo });
		expect([found.code, JSON.parse(found.stdout.at(-1) ?? "")]).toEqual([0, [other.id]]);
		const unknown = await workflows(["past", "nope"], { cwd: repo });
		expect([unknown.code, unknown.stderr[0]]).toEqual([1, "failed past: no completed run nope"]);
	});
});

describe("workflows show", () => {
	it("logs the calls of each step of a finished ship run, and gives the same calls as JSON", async () => {
		const run = await workflows(["ship", "--repo", ".", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const id = run.id ?? "";
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stderr]).toEqual([0, []]);

		const children = (await childTasks(id)).map((child) => child.runId);
		const [rpiId, implementId, thermoloopId, judgeId] = children;
		expect(children).toHaveLength(4);
		const size = "[\\d.]+ K?B";

		const step = (path: string, text: string, name: string) =>
			logLine(`\\[${path}\\] ${text}  (?:\\d+s  )?\\d+ calls?  ${size}  ${name}`);

		const started = (path: string) => logLine(`\\[${path}\\] start`);
		const ended = (path: string, word: string) => logLine(`\\[${path}\\] ${word}  \\d+s`);

		expect(logged.stdout).toEqual([
			started("ship"),
			started("ship/rpi"),
			step("ship/rpi", "research", `${rpiId}/s1`),
			step("ship/rpi", "plan", `${rpiId}/s2`),
			step("ship/rpi", "implement", `${rpiId}/s3`),
			started("ship/rpi/implement"),
			ended("ship/rpi/implement", "implemented"),
			ended("ship/rpi", "implemented"),
			started("ship/thermoloop"),
			step("ship/thermoloop", "round 1/3: review", `${thermoloopId}/s1`),
			ended("ship/thermoloop", "approved"),
			started("ship/judge"),
			step("ship/judge", "judge", `${judgeId}/s1`),
			ended("ship/judge", "judged"),
			ended("ship", "shipped"),
		]);

		const call = (text: string) => expect.stringMatching(new RegExp(`^${text}$`));
		const asks = (p: string, n: number) => [call(`session ${p} conversation \\d+`), ...Array(n).fill(call(`ask ${p}`))];
		// The open of the run memory, the add of a note, and the read of its notes, cut at 80 characters.
		const open = call("sh sh -c mkdir .*");
		const add = call("sh sh -c grep .*");
		const notes = call("sh cat .*");

		// The first ask of a remembering session reads the notes.
		const remembering = (p: string, n: number) => [
			call(`session ${p} conversation \\d+`),
			notes,
			...Array(n).fill(call(`ask ${p}`)),
		];

		const expected = new Map([
			[
				"s0",
				[
					open,
					call("run rpi \\S+"),
					call("run thermoloop \\S+"),
					call("sh git rev-parse HEAD"),
					...asks("implementer", 1),
					call('sh sh -c git reset -q --soft "\\$1" \\|\\| exit; if git diff --cached --quiet; then echo '),
					call("run judge \\S+"),
					notes,
					...asks("summarizer", 1),
				],
			],
			[`${rpiId}/s1`, asks("researcher", 1)],
			[`${rpiId}/s2`, [...remembering("planner", 1), add]],
			[
				`${rpiId}/s3`,
				[
					call("run implement \\S+"),
					notes,
					call("sh git branch --show-current"),
					call("sh git worktree list --porcelain"),
				],
			],
			[
				`${implementId}/s0`,
				[
					call("sh git rev-parse HEAD"),
					...remembering("implementer", 1),
					add,
					call("sh git add -A"),
					call('sh sh -c git diff --cached --quiet \\|\\| exec git commit -q -m "\\$1" commit Fix the REA'),
					notes,
					call(`ok git diff --quiet ${start} HEAD`),
					call(`sh git diff --shortstat ${start} HEAD`),
					call("sh git rev-parse --short HEAD"),
				],
			],
			[`${thermoloopId}/s0`, [call("sh git branch --show-current"), call("sh git worktree list --porcelain")]],
			// The command is cut at 80 characters.
			[
				`${thermoloopId}/s1`,
				[
					call("sh git diff --binary --output=.{53}"),
					...remembering("reviewer", 1),
					call("sh git rev-parse --short HEAD"),
					notes,
				],
			],
			[
				`${judgeId}/s1`,
				[
					call("sh git rev-parse HEAD"),
					...asks("judge", 1),
					call("sh git branch --show-current"),
					call("sh git worktree list --porcelain"),
				],
			],
		]);

		const paths = new Map([
			["s0", "ship"],
			[`${rpiId}/s1`, "ship/rpi"],
			[`${rpiId}/s2`, "ship/rpi"],
			[`${rpiId}/s3`, "ship/rpi"],
			[`${implementId}/s0`, "ship/rpi/implement"],
			[`${thermoloopId}/s0`, "ship/thermoloop"],
			[`${thermoloopId}/s1`, "ship/thermoloop"],
			[`${judgeId}/s1`, "ship/judge"],
		]);

		// The steps with no phase, `s0`, have no line in the short log; `log <run> <step>` still takes them.
		const names = logged.stdout.flatMap((text) => /  ((?:\S+\/)?s\d+)$/.exec(text)?.[1] ?? []);
		expect(names.toSorted()).toEqual([...expected.keys()].filter((name) => !name.endsWith("s0")).toSorted());
		let logs = 0;

		for (const [name, path] of paths) {
			const steps = await workflows(["log", id, name], { cwd: root });
			expect([steps.code, steps.stderr], name).toEqual([0, []]);
			const head = logged.stdout.filter((text) => text.endsWith(`  ${name}`));
			expect(steps.stdout.slice(0, head.length), name).toEqual(head);
			const lines = steps.stdout.slice(head.length).map(loggedCall);
			expect(
				lines.every((line) => line.startsWith(`[${path}] `)),
				name,
			).toBe(true);
			expect(
				lines.map((line) => line.slice(path.length + 3)),
				name,
			).toEqual(expected.get(name));
			logs += lines.length;
		}

		const shown = await workflows(["show", id], { cwd: root });
		const json = await workflows(["show", id, "--json"], { cwd: root });
		expect([json.code, json.stdout.length]).toEqual([0, 1]);
		const tree = JSON.parse(json.stdout[0] ?? "");
		expect(Value.Check(SHOWN, tree)).toBe(true);
		const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
		expect(tree).toMatchObject({
			runId: id,
			workflow: "ship",
			title: "Fix the README typo",
			state: "done",
			result: { status: "shipped", code: 0 },
			report: shown.stdout.slice(-2),
		});
		expect(tree).not.toHaveProperty("item");
		const flat = (calls: readonly Stored[]): Stored[] => calls.flatMap((c) => [c, ...flat(c.child?.calls ?? [])]);
		const calls = flat(tree.calls);
		// Each call is in the log of one step.
		expect(calls).toHaveLength(logs);

		const conversation = await conversationOf(/Plan this change\./);
		const planner = calls.find((c: Stored) => c.kind === "session" && c.args.profile === "planner");
		const asked = calls.find((c: Stored) => c.kind === "ask" && c.label === "planner");
		const added = calls.find((c: Stored) => c.kind === "sh" && c.label === "git add -A");
		const rpi = calls.find((c: Stored) => c.kind === "run" && c.label.startsWith("rpi "));
		const thermoloop = calls.find((c: Stored) => c.kind === "run" && c.label.startsWith("thermoloop "));

		// The child runs of a ship get its memory, so only the ship distils lessons.
		expect(rpi?.end?.result).toMatchObject({ result: { status: "implemented" } });
		expect(rpi?.end?.result?.result).not.toHaveProperty("lessons");
		expect(thermoloop?.end?.result).toMatchObject({ result: { status: "approved" } });
		expect(thermoloop?.end?.result?.result).not.toHaveProperty("lessons");
		expect(run.model.count("harvest")).toBe(1);

		expect(planner).toEqual({
			kind: "session",
			runId: rpi?.label.split(" ")[1],
			label: `planner conversation ${conversation}`,
			phase: "plan",
			args: { profile: "planner", key: createHash("sha256").update("memory planner").digest("hex").slice(0, 16) },
			state: "done",
			mark: "✓",
			startedAt: time,
			end: { kind: "done", at: time, result: expect.any(Number) },
			conversation,
			model: { provider: "anthropic", model: "claude-opus-5-5", thinking: "medium" },
		});
		expect(asked).toMatchObject({ end: { result: { text: "Problem: README.md says wrold." } } });
		expect(added).toMatchObject({ phase: null });
		expect(added?.args).toEqual({ cmd: ["git", "add", "-A"], check: true });
	});
});

describe("workflows show --pick", () => {
	it("picks the agent of each step of a ship run, not the summarizer of its memory", async () => {
		const run = await workflows(["ship", "--repo", ".", "Fix the README typo"], {
			cwd: repo,
			script: { edits: [FIXED] },
		});

		expect(run.code).toBe(0);
		const id = run.id ?? "";
		const asked: (readonly { readonly text: string; readonly value?: unknown }[])[] = [];

		const pick = async (line: string) => {
			const picked = await workflows(["show", id, "--pick"], {
				cwd: root,
				choose: async (_question, items) => {
					asked.push(items);

					return items.find((item) => untimed(item.text) === line)?.value;
				},
			});

			expect(picked.code).toBe(0);

			return Number(picked.stdout[0]);
		};

		expect(await pick("✓ plan")).toBe(await conversationOf(/Plan this change\./));
		expect(await pick("  +1 -1 in 1 file")).toBe(await conversationOf(/Implement this plan/));
		expect(await pick("  SHIP")).toBe(await conversationOf(/Perform a deep code quality audit/));
		const [items = []] = asked;
		const closed = items.flatMap((item) => (item.value === undefined ? [untimed(item.text)] : []));

		expect(closed).toEqual([
			`run ${id} ship done, result shipped exit 0 Fix the README typo`,
			expect.stringMatching(/^commit [0-9a-f]+ fix: correct the README typo$/),
			expect.stringMatching(SHIPPED),
			`branch ${BRANCH}`,
		]);
	});
});

describe("workflows resume of ship runs", () => {
	it("refuses a run that another version saved, and lists it as such", async () => {
		// A task without a workflow name in its input has the workflow `?`.
		const run = await saveRun(root, "workflows.run", TASK.version - 1);
		const script = await saveRun(root, "workflows.run", TASK.version - 1, { name: "ship" });
		const later = await saveRun(root, "workflows.run", TASK.version + 1, { name: "ship" });

		for (const [id, name, word] of [
			[run, "?", "an earlier"],
			[script, "ship", "an earlier"],
			[later, "ship", "a later"],
		] as const) {
			const resumed = await workflows(["resume", id], { cwd: repo });
			expect([resumed.code, resumed.stdout, resumed.stderr]).toEqual([
				4,
				[],
				[`workflows: run ${id} was saved by ${word} version of ${name} and cannot resume`],
			]);
			const state = id === later ? "later-version" : "earlier-version";
			const shown = await workflows(["show", id], { cwd: repo });
			expect([shown.code, shown.stdout[0], shown.stderr]).toEqual([0, `run ${id} ${name} ${state} ${name}`, []]);
			const saved = await workflows(["save", id, "x"], { cwd: repo });
			expect([saved.code, saved.stdout, saved.stderr]).toEqual([
				4,
				[],
				[`workflows: run ${id} was saved by ${word} version of ${name} and cannot be saved`],
			]);
			// The task was not started with a key of the harness host, so no command can reach it.
			const stopped = await workflows(["stop", id], { cwd: repo });
			expect([stopped.code, stopped.stderr]).toEqual([
				1,
				[expect.stringMatching(`^workflows: run ${id} has no harness task key for its task \\d+$`)],
			]);
		}

		const listed = await workflows(["list"], { cwd: repo });
		const word = (id: string) => (id === later ? "later-version" : "earlier-version");
		const name = (id: string) => (id === run ? "?" : "ship");
		const all = [run, script, later].sort().reverse();
		expect(listed.stdout).toEqual(all.map((id) => `${id} ${name(id)} ${word(id)} ${name(id)}`));
		const unknown = await workflows(["show", "20990101T000000-00000000"], { cwd: repo });
		expect([unknown.code, unknown.stdout, unknown.stderr]).toEqual([
			4,
			[],
			[`workflows: no run 20990101T000000-00000000 in ${runs()}`],
		]);
	});

	it("starts the host with a pending run of another version, and leaves that run pending", async () => {
		const earlier = await saveRun(root, "workflows.run", TASK.version - 1, { name: "ship" }, { started: true });
		const later = await saveRun(root, "workflows.run", TASK.version + 1, { name: "ship" }, { started: true });

		const run = await workflows(["-"], { cwd: repo, stdin: 'return await agent("Script: one")' });
		expect([run.code, run.stdout]).toEqual([0, [`run ${run.id}`, "Reply to one"]]);

		const storage = await openNodeSqliteStorage(storeOf());

		try {
			const { items } = await storage.scanTasks({ kind: "workflows.run" }, 256, undefined, BACKGROUND_CONTEXT);

			const saved = items.filter(
				(task) => Value.Check(RUN_ID, task.input) && [earlier, later].includes(task.input.runId),
			);

			expect(saved.map((task) => task.state.status)).toEqual(["pending", "pending"]);
		} finally {
			await storage.close(BACKGROUND_CONTEXT);
		}

		const listed = await workflows(["list"], { cwd: repo });

		const lines = new Map([
			[run.id ?? "", `${run.id} stdin done, exit 0 stdin`],
			[earlier, `${earlier} ship earlier-version ship`],
			[later, `${later} ship later-version ship`],
		]);

		expect(listed.stdout).toEqual(
			[...lines.keys()]
				.sort()
				.reverse()
				.map((id) => lines.get(id)),
		);
	});

	it("continues a turn interrupted by Ctrl+C from the saved inputs", async () => {
		await writeFile(join(repo, "item.md"), "# Fix the README typo\n");

		const first = await workflows(["ship", "--rounds", "2", "item.md"], {
			cwd: repo,
			script: { interruptAt: { kind: "implement", nth: 1 } },
		});

		expect(first.code).toBe(130);
		expect(first.stderr.at(-1)).toBe(detached(first.id));
		expect(first.model.calls.map((call) => call.kind)).toEqual(["research", "plan"]);

		await writeFile(join(repo, "item.md"), "# Something else\n");
		await writeFile(join(repo, "README.md"), "changed on main\n");
		git(repo, "commit", "-qam", "later");

		const resumed = await workflows(["resume", first.id ?? ""], {
			cwd: root,
			script: { edits: [FIXED] },
		});

		expect(resumed.code).toBe(0);
		expect(resumed.stdout).toEqual([`run ${first.id}`, expect.stringMatching(SHIPPED), `branch ${BRANCH}`]);
		expect(resumed.stderr).toEqual([
			"implement",
			"  +1 -1 in 1 file",
			"round 1/2: review",
			"  SHIP",
			expect.stringMatching(/^commit [0-9a-f]+ fix: correct the README typo$/),
			"judge",
			"  judge 1.00",
		]);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["implement", "review", "commit", "judge", "harvest"]);
		expect(resumed.model.find("implement")?.prompt).toContain("## plan\nProblem: README.md says wrold.");
		expect(resumed.model.find("implement")?.prompt.startsWith(`${memory(1)}Implement this plan`)).toBe(true);
		const worktree = worktreeOf(first.id);
		expect(git(worktree, "rev-parse", "HEAD^")).toBe(start);
		expect(git(worktree, "log", "-1", "--format=%B")).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		expect(git(repo, "branch", "--format=%(refname:short)")).toBe(`${BRANCH}\nmain`);
		expect(git(repo, "worktree", "list").split("\n")).toHaveLength(2);

		const again = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect(again.code).toBe(0);
		expect(again.stdout).toEqual(resumed.stdout);
		expect(again.model.calls).toEqual([]);
	});

	it("lists finished and running runs without continuing them", async () => {
		const shipped = await workflows(["ship", "Fix the README typo"], { cwd: repo, script: { edits: [FIXED] } });
		expect(shipped.code).toBe(0);

		const stopped = await workflows(["ship", "# Second item"], {
			cwd: repo,
			script: { interruptAt: { kind: "implement", nth: 1 } },
		});

		expect(stopped.code).toBe(130);

		const listed = await workflows(["list", "--json"], { cwd: root });
		expect(listed.code).toBe(0);
		expect(listed.stdout).toHaveLength(1);

		const repository = git(repo, "rev-parse", "--show-toplevel");

		const stepsOf = async (id: string | undefined) =>
			JSON.parse((await workflows(["show", id ?? "", "--json"], { cwd: root })).stdout[0] ?? "").steps;

		const runs = [
			{
				runId: shipped.id,
				workflow: "ship",
				title: "Fix the README typo",
				state: "done",
				result: { status: "shipped", code: 0, score: 1 },
				branch: "fix/correct-the-readme-typo",
				startedAt: expect.any(String),
				labels: [],
				repository,
				steps: await stepsOf(shipped.id),
			},
			{
				runId: stopped.id,
				workflow: "ship",
				title: "Second item",
				state: "running",
				branch: `ship/${stopped.id}`,
				startedAt: expect.any(String),
				labels: [],
				repository,
				steps: await stepsOf(stopped.id),
			},
		].sort((a, b) => (b.runId ?? "").localeCompare(a.runId ?? ""));

		expect(JSON.parse(listed.stdout[0] ?? "")).toEqual(runs);
		expect(Value.Check(Type.Array(LISTED), JSON.parse(listed.stdout[0] ?? ""))).toBe(true);
		const text = await workflows(["list"], { cwd: root });
		expect(text.stdout).toEqual(runs.map((run) => expect.stringMatching(new RegExp(`^${run.runId} ship `))));
		expect(text.stdout).toContain(`${shipped.id} ship done, result shipped exit 0 Fix the README typo`);

		const resumed = await workflows(["resume", stopped.id ?? ""], { cwd: root, script: { edits: [FIXED] } });
		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["implement", "review", "commit", "judge", "harvest"]);
	});

	it("prints the phase of a session that a later turn interrupted", async () => {
		await writeFile(join(repo, "item.md"), "# Fix the README typo\n");

		const first = await workflows(["ship", "item.md"], {
			cwd: repo,
			script: { edits: [FIXED], verdicts: ["FIX"], interruptAt: { kind: "findings", nth: 1 } },
		});

		expect(first.code).toBe(130);

		const resumed = await workflows(["resume", first.id ?? ""], {
			cwd: root,
			script: { edits: [`${FIXED}More.\n`], verdicts: ["SHIP"] },
		});

		expect(resumed.code).toBe(0);
		// The step of the interrupted session comes again before the steps after it.
		expect(resumed.stderr).toEqual([
			"round 1/3: review",
			"  FIX",
			"round 2/3: implement",
			"  +1 -0 in 1 file",
			"round 2/3: review",
			"  SHIP",
			expect.stringMatching(/^commit [0-9a-f]+ fix: correct the README typo$/),
			"judge",
			"  judge 1.00",
		]);
	});

	it("runs the rename step again on resume after the rename was done", async () => {
		const gate = await gateGit(root, `branch -m ${BRANCH}`);
		const interrupt = new AbortController();
		const pending = workflows(["ship", "Fix the README typo"], { cwd: repo, interrupt, script: { edits: [FIXED] } });

		await gate.reached();
		interrupt.abort();
		const first = await pending;
		await gate.open();
		expect(first.code).toBe(130);
		const worktree = worktreeOf(first.id);
		expect(git(worktree, "branch", "--show-current")).toBe(BRANCH);

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: repo });
		expect(resumed.code).toBe(0);
		expect(resumed.model.calls).toEqual([]);
		expect(resumed.stdout).toEqual([`run ${first.id}`, expect.stringMatching(SHIPPED), `branch ${BRANCH}`]);
		expect(git(worktree, "branch", "--show-current")).toBe(BRANCH);
		expect(git(repo, "branch", "--format=%(refname:short)")).toBe(`${BRANCH}\nmain`);
	});

	it("continues a Git step interrupted between the implement and review sessions", async () => {
		const hook = join(repo, ".git", "hooks", "pre-commit");
		const gate = join(root, "gate");
		// Git runs the hook as its child, so the hook's parent is the `git commit` of the step.
		await writeFile(
			hook,
			`#!/bin/sh\necho $PPID > "${gate}.git"\ntouch "${gate}.reached"\nwhile [ ! -f "${gate}.open" ]; do sleep 0.02; done\n`,
		);
		await chmod(hook, 0o755);
		const interrupt = new AbortController();

		const pending = workflows(["ship", "Fix the README typo"], {
			cwd: repo,
			interrupt,
			script: { edits: [FIXED], verdicts: ["SHIP"] },
		});

		while (!existsSync(`${gate}.reached`)) await new Promise((resolve) => setTimeout(resolve, 10));
		interrupt.abort();
		// The command detaches and closes its host, which stops the Git step, before the gate opens.
		const first = await pending;
		await writeFile(`${gate}.open`, "");
		// A `git commit` that the stop did not reach makes its commit before it ends.
		const commit = Number(await readFile(`${gate}.git`, "utf8"));

		while (running(commit)) await new Promise((resolve) => setTimeout(resolve, 10));

		expect(first.code).toBe(130);
		expect(first.model.calls.map((call) => call.kind)).toEqual(["research", "plan", "implement"]);
		expect(git(worktreeOf(first.id), "log", "--format=%s")).toBe("initial");

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: repo });
		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["review", "commit", "judge", "harvest"]);
		expect(resumed.model.find("review")?.prompt).toContain("## reply\nI fixed the typo in README.md.");
		expect(resumed.model.find("review")?.prompt.startsWith(`${memory(2)}Perform a deep code quality audit`)).toBe(true);
		expect(git(worktreeOf(first.id), "log", "--format=%s")).toBe(`${COMMIT.subject}\ninitial`);
	});
});
