import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai/models";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, defineExtension, defineTask, Harness, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { REMINDER } from "@vzlentin/harness/respond";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AGENT_ROWS } from "../pi/index.ts";
import { SHOWN, SHOWN_AGENTS } from "../src/cli/commands/show.ts";
import type { Choose } from "../src/cli/main.ts";
import { programStatus } from "../src/cli/terminal/redraw.ts";
import { shellQuote } from "../src/command.ts";
import { branchOf, renameBranch } from "../src/launch/worktree.ts";
import { callRecords, reading, runRecords, runTasks } from "../src/records/store.ts";
import { CALL_KIND, CALL_RECORD, CallDoc, KEPT_OUTPUT_BYTES, type SavedCall } from "../src/run/calls.ts";
import { allPages, isOfRun, rootRuns, runStatus } from "../src/run/past.ts";
import { RESULT_OBJECT } from "../src/run/result.ts";
import { prelude } from "../src/run/sandbox.ts";
import { TASK } from "../src/run/version.ts";
import { OUTPUT_BYTES } from "../src/tool.ts";
import { loadBundle, readFolder } from "../src/workflow/bundle.ts";
import { readMeta } from "../src/workflow/meta.ts";
import {
	childTasks,
	conversationDocument,
	conversationOf,
	detached,
	fake,
	git,
	hostModel,
	inputsOf,
	overlayOf,
	repository,
	rootTasks,
	runsOf,
	sandbox,
	saveRun,
	setEntries,
	askHost,
	startHost,
	startList,
	forgetResults,
	storeOf,
	untimed,
	workflows,
	worktreeAt,
	logLine,
	type Outcome,
} from "./support.ts";

let root: string;

beforeEach(async () => {
	root = await sandbox();
	// `./gate.sh <name>` waits until `<name>.open` exists, after it creates `<name>.reached`. It ends when the sandbox
	// is removed, so a gate that a test leaves open does not loop after the test.
	await writeFile(
		join(root, "gate.sh"),
		'#!/bin/sh\ntouch "$1.reached"\nwhile [ ! -f "$1.open" ]; do [ -d "$PWD" ] || exit 1; sleep 0.02; done\n',
	);
	await chmod(join(root, "gate.sh"), 0o755);
});

afterEach(() => rm(root, { recursive: true, force: true }));

const log = () => readFile(join(root, "log"), "utf8");
const runs = () => runsOf(root);

/** Runs `argv` in `cwd` and presses Ctrl+C at the `nth` script prompt, or once the `gate` command is reached. */
async function stopped(argv: string[], stop: { readonly nth: number } | { readonly gate: string }, cwd = root) {
	if ("nth" in stop) {
		const interruptAt = { kind: "script" as const, nth: stop.nth };

		return workflows(argv, { cwd, script: { interruptAt } });
	}

	const interrupt = new AbortController();
	const pending = workflows(argv, { cwd, interrupt });
	const gate = join(cwd, stop.gate);

	while (!existsSync(`${gate}.reached`)) await new Promise((resolve) => setTimeout(resolve, 10));
	interrupt.abort();
	const outcome = await pending;
	await writeFile(`${gate}.open`, "");

	return outcome;
}

/** The `calls` of `show <id> --json`. */
async function shownCalls(id: string) {
	return Value.Parse(SHOWN, JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "")).calls;
}

/** The agent rows of `show <id> --agents --json`. */
async function agentRows(id: string) {
	const printed = (await workflows(["show", id, "--agents", "--json"], { cwd: root })).stdout[0] ?? "";

	return Value.Parse(SHOWN_AGENTS, JSON.parse(printed)).agents.flatMap((row) => (row.kind === "agent" ? [row] : []));
}

/** The prompt, provider, model and thinking level of each model call of the command `outcome`. */
function modelCalls(outcome: Outcome) {
	return outcome.model.calls.map(({ prompt, provider, model, thinking }) => [prompt, provider, model, thinking]);
}

/** Writes `table` as the agents table of the user, and gives its path. */
async function writeUserTable(table: JsonValue): Promise<string> {
	const path = join(root, "config", "workflows", "agents.json");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(table));

	return path;
}

/** A script with two turns in one session, whose options are the source `options` of the argument of `session`. */
const twoTurns = (options = '"worker"') =>
	`const s = session(${options})\nconst one = await s.ask("Script: one")\nreturn one + ", " + await s.ask("Script: two")`;

const PI_AGENT = Type.Object({
	model: Type.Object({ provider: Type.String(), modelId: Type.String() }),
	thinkingLevel: Type.String(),
});

/** The model and thinking level of the `pi.agent` document of the first conversation with a prompt that matches `prompt`. */
async function agentModel(prompt: RegExp) {
	const value = await conversationDocument("pi.agent", prompt);

	if (!Value.Check(PI_AGENT, value)) throw new Error(`no agent with a model in the conversation of ${prompt}`);

	return { model: value.model, thinkingLevel: value.thinkingLevel };
}

/** A task that saves `value` as the call `key` and fails, or, without `value`, returns the saved value of `key`. */
const probe = defineTask<{ key: string; value?: string }, { phase: "run" }, JsonValue>({
	name: "probe",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async ({ input }, runtime, context) => {
			const { key, value } = input;

			if (value === undefined) {
				const end = (await runtime.snapshot(CallDoc, key, context))?.end;
				const result = end?.kind === "done" ? end.result : null;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);

				return;
			}

			await runtime.commit(async (tx) => {
				const doc = await tx.doc(CallDoc, key, null);
				const at = "2026-01-01T00:00:00.000Z";
				Object.assign(doc, {
					kind: "sh",
					args: { cmd: "true", check: true },
					startedAt: at,
					end: { kind: "done", at, result: value },
				});

				return { status: "terminal", outcome: { status: "failed", error: { message: "no" } } };
			}, context);
		},
	},
	abort: async () => undefined,
});

/** Runs a `probe` task with `input` in a new harness on the store at `path`, and closes it. */
async function runProbe(path: string, input: { key: string; value?: string }) {
	const extension = defineExtension({ name: "probe", tasks: [probe] });
	const registry = createRegistry();
	registry.install(extension);

	const harness = await Harness.open(
		await openNodeSqliteStorage(path),
		{ models: createModels(), registry, settings: { extensions: [extension] } },
		BACKGROUND_CONTEXT,
	);

	try {
		const root = await harness.root(BACKGROUND_CONTEXT);

		const task: TaskId<JsonValue> = await root.commit(
			(tx) => tx.createTask(probe, input, { ownership: { kind: "conversation" } }),
			BACKGROUND_CONTEXT,
		);

		return (await harness.waitForTask(task, BACKGROUND_CONTEXT)).state.outcome;
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

/** Every row of every table in the store of the `main` host, read with `node:sqlite`. */
function rows() {
	const database = new DatabaseSync(storeOf(), { readOnly: true });

	try {
		const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();

		return tables.map(({ name }) => [name, database.prepare(`SELECT * FROM "${String(name)}"`).all()]);
	} finally {
		database.close();
	}
}

/** The names of the own properties of `globalThis` in a sandbox, as a script returns them. */
const NAMES = Type.Array(Type.String());

/** The names of the `declare const` and `declare function` lines of `kit/script.d.ts`, in file order. */
async function declaredNames(): Promise<string[]> {
	const declarations = await readFile("kit/script.d.ts", "utf8");

	// An overloaded function has one declaration for each overload.
	return [...new Set([...declarations.matchAll(/^declare (?:const|function) (\w+)/gm)].map(([, name]) => name ?? ""))];
}

describe("kit/script.d.ts", () => {
	it("declares every global and lib helper that a script gets", async () => {
		const declared = await declaredNames();
		const bundle = await loadBundle();
		const text = prelude({ runId: "r", runDir: root, args: {}, bundle }, root).replace(bundle.lib, "");
		const lexical = [...text.matchAll(/^(?:async function|function|const|let) (\w+)/gm)].map(([, name]) => name ?? "");
		const probe = "return Object.getOwnPropertyNames(globalThis)";
		await writeFile(join(root, "x.js"), probe);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		const globals = Value.Parse(NAMES, JSON.parse(run.stdout.at(-1) ?? "null"));
		const bare = new CodemodeSandbox({});
		const builtIn = await bare.execute(probe).finally(() => bare.close());

		if (!builtIn.ok) throw new Error(`the bare sandbox failed: ${builtIn.error.message}`);
		const builtIns = Value.Parse(NAMES, builtIn.value);

		const missing = [...lexical, ...globals].filter(
			(name) => !name.startsWith("__") && !builtIns.includes(name) && !declared.includes(name),
		);

		expect(missing).toEqual([]);
	});

	it("declares in Result the fields of RESULT_OBJECT, the result object that the engine checks", async () => {
		const declarations = await readFile("kit/script.d.ts", "utf8");
		const body = /^type Result = \{\n(.*?)\n\};$/ms.exec(declarations)?.[1] ?? "";
		const fields = [...body.matchAll(/^\t(\w+)\??:/gm)].map(([, name]) => name);

		expect(fields).toEqual(Object.keys(RESULT_OBJECT.properties));
	});

	it("gives a script no name of the lib that it does not declare", async () => {
		const declared = await declaredNames();
		const lib = await readFolder("kit", "lib", ".js");

		const names = Object.values(lib).flatMap((code) =>
			[...code.matchAll(/^(?:async function|function|const|let|class) (\w+)/gm)].map(([, name]) => name ?? ""),
		);

		const internal = names.filter((name) => !declared.includes(name));
		expect(internal).toContain("targetOf");

		const types = internal.map((name) => `${name}: typeof ${name}`).join(", ");
		await writeFile(join(root, "x.js"), `return { ${types} }`);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		expect(JSON.parse(run.stdout.at(-1) ?? "null")).toEqual(
			Object.fromEntries(internal.map((name) => [name, "undefined"])),
		);
	});

	it("lets a script's own declaration shadow a lib helper", async () => {
		await writeFile(join(root, "x.js"), 'const subjectOf = () => "own"\nreturn subjectOf("# x")');
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "own"]);
	});

	it("declares only globals that a script has", async () => {
		const names = await declaredNames();
		const types = names.map((name) => `${name}: typeof ${name}`).join(", ");
		await writeFile(join(root, "x.js"), `return { ${types} }`);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		const found = JSON.parse(run.stdout.at(-1) ?? "{}");
		expect(Object.keys(found)).toEqual(names);
		expect(Object.entries(found).filter(([, type]) => type === "undefined")).toEqual([]);
	});

	it("gives workflowsCommand, the workflows command of this package and not the one on PATH", async () => {
		await fake(root, "workflows", "echo fake");
		await writeFile(join(root, "x.js"), "return await sh(`${workflowsCommand} --version`)");
		const { version } = JSON.parse(await readFile("package.json", "utf8"));

		const run = await workflows(["x.js"], { cwd: root });

		expect([run.code, run.stdout.at(-1)]).toEqual([0, version]);
	});
});

describe("shellQuote", () => {
	it("keeps each word whole through a real shell", () => {
		const words = ["a b", "it's", "$HOME", "", "'\\'"];

		const output = execFileSync("sh", ["-c", `printf '%s\\n' ${shellQuote(words)}`], { encoding: "utf8" });

		expect(output.split("\n").slice(0, -1)).toEqual(words);
	});
});

const SOURCE = 'export const meta = { args: { word: { type: "string" } } }\nreturn "word " + args.word\n';
const SAVE = "usage: workflows save <run-id> <name> [--force]";

/** A finished run of the script `SOURCE` from stdin in a new repository, and the path that `workflows save <id> tweak` writes. */
async function stdinRun() {
	const repo = join(root, "repo");
	await repository(repo);
	const run = await workflows(["-", "--word", "a"], { cwd: repo, stdin: SOURCE });
	expect([run.code, run.stdout.at(-1)]).toEqual([0, "word a"]);
	// Git prints the real path of the repository, which differs from `repo` where the temporary folder is a link.
	const file = join(await realpath(repo), ".workflows", "scripts", "tweak.js");

	return { repo, id: run.id ?? "", file };
}

describe("workflows save", () => {
	it("saves the script of a run as a project workflow", async () => {
		const { repo, id, file } = await stdinRun();
		const sub = join(repo, "sub");
		await mkdir(sub);
		const saved = await workflows(["save", id, "tweak"], { cwd: sub });
		expect([saved.code, saved.stdout, saved.stderr]).toEqual([0, [file], []]);
		expect(await readFile(file, "utf8")).toBe(SOURCE);
		const tweak = await workflows(["tweak", "--word", "x"], { cwd: repo });
		expect([tweak.code, tweak.stdout.at(-1)]).toEqual([0, "word x"]);
	});

	it("rejects a bad name, a command name, a bad run ID and bad usage", async () => {
		const { repo, id } = await stdinRun();

		for (const name of ["show", "outline"]) {
			const command = await workflows(["save", id, name], { cwd: repo });
			expect([command.code, command.stderr], name).toEqual([
				1,
				[`workflows: ${name} is a command and cannot be a workflow name`],
			]);
		}

		const unknown = await workflows(["save", "nothing", "other"], { cwd: repo });
		expect([unknown.code, unknown.stderr]).toEqual([4, [`workflows: no run nothing in ${runs()}`]]);

		const cases = [
			[id, "Fix"],
			[id, "-x"],
			["a/b", "tweak"],
			["-x", "tweak"],
			[id],
			[id, "tweak", "more"],
			[id, "tweak", "--forse"],
		];

		for (const args of cases) {
			const bad = await workflows(["save", ...args], { cwd: repo });
			expect([bad.code, bad.stderr.at(-1)], args.join(" ")).toEqual([2, SAVE]);
		}

		expect(existsSync(join(repo, ".workflows"))).toBe(false);
	});

	it("replaces a project or package workflow of the name only with --force", async () => {
		const { repo, id, file } = await stdinRun();
		await mkdir(join(repo, ".workflows", "scripts"), { recursive: true });
		await writeFile(file, 'return "old"');
		const taken = await workflows(["save", id, "tweak"], { cwd: repo });
		expect([taken.code, taken.stderr]).toEqual([1, ["workflows: a workflow tweak exists; replace it with --force"]]);
		const ship = await workflows(["save", id, "ship"], { cwd: repo });
		expect([ship.code, ship.stderr]).toEqual([1, ["workflows: a workflow ship exists; replace it with --force"]]);
		expect(await readFile(file, "utf8")).toBe('return "old"');

		const forced = await workflows(["save", "--force", id, "tweak"], { cwd: repo });
		expect([forced.code, forced.stdout]).toEqual([0, [file]]);
		expect(await readFile(file, "utf8")).toBe(SOURCE);
		const shipped = await workflows(["save", id, "ship", "--force"], { cwd: repo });
		expect(shipped.code).toBe(0);
		const replaced = await workflows(["ship", "--word", "y"], { cwd: repo });
		expect([replaced.code, replaced.stdout.at(-1)]).toEqual([0, "word y"]);
	});
});

describe("usage errors", () => {
	it("print the usage line of their own command", async () => {
		const cases: [string[], string][] = [
			[["resume"], "usage: workflows resume <run-id> [--answer <text>] [--background] [--json]"],
			[["resume", "a/b"], "usage: workflows resume <run-id> [--answer <text>] [--background] [--json]"],
			[["resume", "--background"], "usage: workflows resume <run-id> [--answer <text>] [--background] [--json]"],
			[["wait", "r1", "r2"], "usage: workflows wait <run-id> [--json]"],
			[["show", "r1", "r2"], "usage: workflows show (<run-id> [--agents] [--json] | [<run-id>] --pick)"],
			[["show", ".."], "usage: workflows show (<run-id> [--agents] [--json] | [<run-id>] --pick)"],
			[["show"], "usage: workflows show (<run-id> [--agents] [--json] | [<run-id>] --pick)"],
			[["show", "a", "b", "--pick"], "usage: workflows show (<run-id> [--agents] [--json] | [<run-id>] --pick)"],
			[["list", "x"], "usage: workflows list [--json]"],
			[["list", "--pick"], "usage: workflows list [--json]"],
			[["check"], "usage: workflows check <workflow>"],
			[["outline", "ship", "judge"], "usage: workflows outline [<workflow>] [--json]"],
			[["outline", "--x"], "usage: workflows outline [<workflow>] [--json]"],
		];

		for (const [argv, usage] of cases) {
			const run = await workflows(argv, { cwd: root });
			expect([run.code, run.stderr], argv.join(" ")).toEqual([2, [expect.stringMatching(/^workflows: /), usage]]);
		}
	});

	it("refuse show --calls, which log replaces", async () => {
		const run = await workflows(["show", "r1", "--calls"], { cwd: root });
		expect([run.code, run.stderr[1]]).toEqual([
			2,
			"usage: workflows show (<run-id> [--agents] [--json] | [<run-id>] --pick)",
		]);
		expect(run.stderr[0]).toMatch(/^workflows: Unknown option '--calls'/);
	});
});

describe("input", () => {
	it("waits for each answer, and gives the answers to the script on resume", async () => {
		await writeFile(join(root, "x.js"), 'const a = await input("A?");\nconst b = await input("B?");\nreturn a + b;');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect([first.code, first.stdout]).toEqual([3, [`run ${id}`, "A?"]]);

		const json = await workflows(["resume", id, "--json"], { cwd: root });
		expect([json.code, json.stdout]).toEqual([
			3,
			[
				`run ${id}`,
				JSON.stringify({
					runId: id,
					state: "waiting",
					question: "A?",
					result: { status: "waiting", code: 3 },
					value: { status: "waiting", question: "A?", report: ["A?"] },
					report: ["A?"],
				}),
			],
		]);
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toEqual([`${id} x waiting, result waiting exit 3 x`]);
		const listedJson = await workflows(["list", "--json"], { cwd: root });
		expect(JSON.parse(listedJson.stdout[0] ?? "")).toEqual([
			{
				runId: id,
				workflow: "x",
				title: "x",
				state: "waiting",
				result: { status: "waiting", code: 3 },
				question: "A?",
				startedAt: expect.any(String),
				labels: [],
				repository: null,
				steps: [],
			},
		]);
		const shown = await workflows(["show", id], { cwd: root });
		expect(shown.stdout).toEqual([`run ${id} x waiting, result waiting exit 3 x`, "  ✗ input A?  waiting", "A?"]);

		const second = await workflows(["resume", id, "--answer", "x"], { cwd: root });
		expect([second.code, second.stdout]).toEqual([3, [`run ${id}`, "B?"]]);
		const last = await workflows(["resume", id, "--answer", "y"], { cwd: root });
		expect([last.code, last.stdout]).toEqual([0, [`run ${id}`, "xy"]]);
		const again = await workflows(["resume", id], { cwd: root });
		expect([again.code, again.stdout]).toEqual([0, [`run ${id}`, "xy"]]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "completed" },
			{ status: "terminal", outcome: "completed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("writes one ask for each input, answers it with --answer, and asks again what the run asks next", async () => {
		await writeFile(
			join(root, "x.js"),
			'try { await sh("test -f f") } catch { return await input("A?") }\nreturn await input("B?")',
		);
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect([first.code, first.stdout]).toEqual([3, [`run ${id}`, "A?"]]);
		await writeFile(join(root, "f"), "");

		// The answer goes to ask 1, and the run, which no longer reaches that call, asks B? as ask 2.
		const answered = await workflows(["resume", id, "--answer", "a"], { cwd: root });
		expect([answered.code, answered.stdout]).toEqual([3, [`run ${id}`, "B?"]]);
		const again = await workflows(["resume", id], { cwd: root });
		expect([again.code, again.stdout]).toEqual([3, [`run ${id}`, "B?"]]);

		const [one, two, three] = await askHost(
			{ type: "ask", action: "read", id: 1 },
			{ type: "ask", action: "read", id: 2 },
			{ type: "ask", action: "read", id: 3 },
		);

		const asker = `workflows:${id}`;
		expect(one).toMatchObject({ title: "A?", asker, state: "answered", answer: "own", label: "a", words: ["a"] });
		expect(two).toMatchObject({ title: "B?", asker, state: "open" });
		expect(String(three)).toBe("Error: Unknown ask: 3");

		const last = await workflows(["resume", id, "--answer", "b"], { cwd: root });
		expect([last.code, last.stdout]).toEqual([0, [`run ${id}`, "b"]]);
	});

	it("goes on with the answer that the ask got elsewhere, on a resume without --answer", async () => {
		await writeFile(join(root, "x.js"), 'return await input("Which `name` is **best**?")');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect([first.code, first.stdout]).toEqual([3, [`run ${id}`, "Which `name` is **best**?"]]);

		const [answered] = await askHost({
			type: "ask",
			action: "answer",
			caller: "test",
			answers: [{ id: 1, answer: "own", label: "the short one", words: ["the `short`", "one"] }],
		});

		expect(answered).toMatchObject({
			asks: [{ title: "Which name is *best*?", view: "Which `name` is **best**?", state: "answered" }],
		});

		const resumed = await workflows(["resume", id, "--json"], { cwd: root });
		expect([resumed.code, JSON.parse(resumed.stdout.at(-1) ?? "null").value]).toEqual([0, "the `short`\none"]);
	});

	it("refuses --answer to an ask that is not open, and a resume goes on without the answer", async () => {
		await writeFile(join(root, "x.js"), 'try { return await input("A?") } catch (error) { return String(error) }');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(3);
		await askHost({ type: "ask", action: "drop", caller: "test", id: 1 });

		const refused = await workflows(["resume", id, "--answer", "a"], { cwd: root });
		expect([refused.code, refused.stderr]).toEqual([
			1,
			[`workflows: run ${id}: ask 1 is dropped; continue with: workflows resume ${id}`],
		]);
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, 'Error: the user dropped ask 1 of input "A?"']]);
	});

	it("refuses a blank --answer", async () => {
		const blank = await workflows(["resume", "r1", "--answer", " "], { cwd: root });
		expect([blank.code, blank.stderr]).toEqual([
			2,
			[
				"workflows: --answer needs a text that is not blank",
				"usage: workflows resume <run-id> [--answer <text>] [--background] [--json]",
			],
		]);
	});

	it("uses the open ask of the run when the record of its input call lost the ask", async () => {
		await writeFile(join(root, "x.js"), 'return await input("A?")');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(3);
		const database = new DatabaseSync(storeOf());
		database
			.prepare(
				`UPDATE document_revisions SET content = json_remove(content, '$.ask') WHERE kind = 'base' AND content LIKE '{"kind":"input"%'`,
			)
			.run();
		database.close();

		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([3, [`run ${id}`, "A?"]]);
		const [listed] = await askHost({ type: "ask", action: "list" });
		expect(listed).toMatchObject({ asks: [{ id: 1, title: "A?" }] });
		expect(listed).toHaveProperty("asks.length", 1);
	});

	it("fails an input call in a child run at once, and writes no ask", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), 'return await run("child", {})');
		await writeFile(join(scripts, "child.js"), 'return await input("A?")');

		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(1);
		expect(run.stderr[0]).toMatch(/^failed parent: .*input\(\) in the child run \S+: only a root run can ask the user/);
		expect(await askHost({ type: "ask", action: "list" })).toEqual([{ asks: [] }]);
	});

	it("fails a script that returns the status waiting without an open input call", async () => {
		await writeFile(join(root, "x.js"), 'return { status: "waiting", question: "A?", report: ["A?"] }');
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([
			1,
			"failed x: the script returned the status waiting, but no input() call waits",
		]);
	});

	it("fails a script whose result has a bad field", async () => {
		await writeFile(join(root, "x.js"), 'return { report: ["a", 1] }');
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([
			1,
			"failed x: the script result has a bad field: /report/1 must be string",
		]);
	});

	it("fails a run whose script catches a second input call that would wait", async () => {
		await setEntries({ workflows: fileURLToPath(new URL("slow-entry.ts", import.meta.url)) });
		await writeFile(join(root, "x.js"), 'input("A?")\ntry { await input("B?") } catch { return "caught" }');
		const host = await startHost("main", hostModel().models);

		try {
			const run = await workflows(["x.js"], { cwd: root, host });
			expect([run.code, run.stderr[0]]).toEqual([1, "failed x: the run waits for an answer to: A?"]);
		} finally {
			await host.close();
		}
	});

	it("fails a run whose script catches a second input call that comes late in the same turn", async () => {
		await writeFile(
			join(root, "x.js"),
			'input("A?")\nfor (let i = 0; i < 3e7; i++);\ntry { await input("B?") } catch { return "caught" }',
		);

		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([1, "failed x: the run waits for an answer to: A?"]);
	});

	it("reads one committed state of the store in each reading callback", async () => {
		await writeFile(join(root, "x.js"), 'return "done"');
		const run = await workflows(["x.js"], { cwd: root });
		const id = run.id ?? "";
		const versionOf = async (store: Parameters<typeof runTasks>[0]) => (await runTasks(store)).get(id)?.[0]?.version;

		const versions = await reading(storeOf(), [0, 0], async ({ store }) => {
			const before = await versionOf(store);
			const database = new DatabaseSync(storeOf());
			database
				.prepare(
					`UPDATE tasks SET record = json_set(record, '$.version', 99) WHERE record ->> '$.kind' = 'workflows.run'`,
				)
				.run();
			database.close();

			return [before, await versionOf(store)];
		});

		expect(versions).toEqual([TASK.version, TASK.version]);
		expect(await reading(storeOf(), 0, async ({ store }) => versionOf(store))).toBe(99);
	});

	it("asks each question on a terminal, and goes on with the typed answer", async () => {
		await writeFile(join(root, "x.js"), 'const a = await input("A?");\nconst b = await input("B?");\nreturn a + b;');
		const run = await workflows(["x.js"], { cwd: root, lines: ["x", "y"] });
		const id = run.id ?? "";
		expect([run.code, run.stdout]).toEqual([0, [`run ${id}`, "A?", `run ${id}`, "B?", `run ${id}`, "xy"]]);
		expect(run.status).toEqual([
			programStatus("blocked", "A?", "question"),
			programStatus("blocked", "B?", "question"),
			programStatus("done", "xy"),
		]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "completed" },
			{ status: "terminal", outcome: "completed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("gives a typed answer that starts with a dash to the script", async () => {
		await writeFile(join(root, "x.js"), 'return await input("A?");');
		const run = await workflows(["x.js"], { cwd: root, lines: ["-x"] });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "-x"]);
	});

	it("asks on resume, and prints how to continue at the end of input", async () => {
		await writeFile(join(root, "x.js"), 'const a = await input("A?");\nconst b = await input("B?");\nreturn a + b;');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect([first.code, first.status]).toEqual([3, [programStatus("error", "A?")]]);

		const hint = `run ${id} waits for an answer; continue with: workflows resume ${id} --answer <text>`;
		const resumed = await workflows(["resume", id], { cwd: root, lines: ["x"] });
		expect([resumed.code, resumed.stdout, resumed.stderr]).toEqual([
			130,
			[`run ${id}`, "A?", `run ${id}`, "B?"],
			[hint],
		]);
		expect(resumed.status).toEqual([
			programStatus("blocked", "A?", "question"),
			programStatus("blocked", "B?", "question"),
			programStatus("idle", hint),
		]);
		expect((await workflows(["list"], { cwd: root })).stdout).toEqual([`${id} x waiting, result waiting exit 3 x`]);

		const waited = await workflows(["wait", id], { cwd: root, lines: ["y"] });
		expect([waited.code, waited.stdout]).toEqual([3, [`run ${id}`, "B?"]]);
		const json = await workflows(["resume", id, "--json"], { cwd: root, lines: ["y"] });
		expect([json.code, json.status]).toEqual([3, []]);
		expect(await rootTasks(id)).toHaveLength(2);
	});

	it("refuses an answer to a run that does not wait for one", async () => {
		await writeFile(join(root, "x.js"), "return 1");
		const done = await workflows(["x.js"], { cwd: root });
		const run = await workflows(["resume", done.id ?? "", "--answer", "x"], { cwd: root });
		expect([run.code, run.stderr]).toEqual([
			2,
			[
				`workflows: run ${done.id} does not wait for an answer`,
				"usage: workflows resume <run-id> [--answer <text>] [--background] [--json]",
			],
		]);
	});
});

describe("workflows show", () => {
	it("shows the failed step, the failed call and the error of a failed run", async () => {
		const body = `phase("check")\nlog("checking")\nawait sh("echo a")\nawait ok("false")\nawait sh("exit 3")`;
		await writeFile(join(root, "x.js"), body);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		const id = run.id ?? "";
		const steps = await workflows(["show", id], { cwd: root });
		expect([steps.code, steps.stderr]).toEqual([0, []]);
		expect(steps.stdout).toEqual([
			`run ${id} x failed x`,
			expect.stringMatching(/^✗ check {2}\d+s$/),
			"  checking",
			"failed x: sh exited with 3: exit 3",
			`continue with: workflows resume ${id}`,
		]);
		const logged = await workflows(["log", id, "s1"], { cwd: root });
		expect([logged.code, logged.stderr]).toEqual([0, []]);
		expect(logged.stdout).toEqual([
			// The step failed, so its line has `failed` after its name, and the failed call has `failed` before its facts.
			logLine("\\[x\\] check  failed  \\d+s  3 calls  \\d+ B  s1"),
			logLine("\\[x\\] sh echo a  \\d+s  exit 0  2 B  [0-9a-f]{16}\\.1"),
			logLine("\\[x\\] ok false  \\d+s  exit 1  0 B  [0-9a-f]{16}\\.1"),
			logLine("\\[x\\] sh exit 3  failed  \\d+s  exit 3  0 B  [0-9a-f]{16}\\.1"),
			logLine("\\[x\\] \\| sh exited with 3: exit 3"),
		]);
		const shownJson = await workflows(["show", id, "--json"], { cwd: root });
		const { calls, steps: json, ...tree } = JSON.parse(shownJson.stdout[0] ?? "");
		expect(tree).toEqual({
			runId: id,
			workflow: "x",
			title: "x",
			state: "failed",
			startedAt: expect.any(String),
			labels: [],
			error: "sh exited with 3: exit 3",
			todos: [],
			stepNames: ["s1", null],
			agents: [],
		});
		expect(Value.Check(SHOWN, JSON.parse(shownJson.stdout[0] ?? ""))).toBe(true);
		expect(json).toEqual(steps.stdout.slice(1, 3));
		const at = expect.any(String);
		expect(calls.map((call: { mark: string; end?: unknown }) => [call.mark, call.end])).toEqual([
			["✓", { kind: "done", at, result: { code: 0, stdout: "a\n", stderr: "" } }],
			["✓", { kind: "done", at, result: { code: 1, stdout: "", stderr: "" } }],
			["✗", { kind: "failed", at, error: "sh exited with 3: exit 3" }],
		]);
	});

	it("shows the call that a stop interrupted, and does not change the store", async () => {
		await writeFile(
			join(root, "x.js"),
			`phase("talk")\nawait agent("Script: one")\nawait agent("Script: two", { as: "default" })`,
		);
		const first = await stopped(["x.js"], { nth: 2 });
		expect(first.code).toBe(130);
		const id = first.id ?? "";
		const before = rows();
		const steps = await workflows(["show", id], { cwd: root });
		// The task has not ended, so the step runs.
		expect(steps.stdout).toEqual([`run ${id} x running x`, "◉ talk"]);
		const logged = await workflows(["log", id, "s1"], { cwd: root });
		expect(rows()).toEqual(before);
		const a = await conversationOf(/Script: one/);
		const b = await conversationOf(/Script: two/);
		expect(logged.stdout).toEqual([
			// The step has not ended, so its line has no duration.
			logLine("\\[x\\] talk  running  4 calls  \\d+ B  s1"),
			logLine(`\\[x\\] session default conversation ${a}  \\d+s  \\d+ B  [0-9a-f]{16}\\.\\d`),
			logLine("\\[x\\] ask default  \\d+s  \\d+ B  [0-9a-f]{16}\\.\\d"),
			logLine(`\\[x\\] session default conversation ${b}  \\d+s  \\d+ B  [0-9a-f]{16}\\.\\d`),
			logLine("\\[x\\] ask default  running  [0-9a-f]{16}\\.\\d"),
		]);
		const { calls } = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(calls[0].conversation).toBe(a);
		expect(calls[2]).toMatchObject({ kind: "session", conversation: b, mark: "✓" });
		// The session record keeps a digest of the prompt, not the prompt.
		const two = createHash("sha256").update("Script: two").digest("hex").slice(0, 16);
		expect(calls[2].args).toEqual({ profile: "default", key: two });
		expect(calls[3]).toMatchObject({ kind: "ask", label: "default", mark: "◉", args: { prompt: "Script: two" } });
		expect(calls[3].endedAt).toBeUndefined();
		const resumed = await workflows(["resume", id], { cwd: root });
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(["Script: two"]);
		const done = await workflows(["log", id, "s1"], { cwd: root });
		expect(done.stdout.filter((text) => text.includes(`session default conversation ${b} `))).toEqual([
			logLine(`\\[x\\] session default conversation ${b}  \\d+s  \\d+ B  [0-9a-f]{16}\\.\\d`),
		]);
		expect(done.stdout.filter((text) => text.includes("running"))).toEqual([]);
	});

	it("shows a failed call that a resume runs again as running, without its old end", async () => {
		await writeFile(join(root, "x.js"), 'return await agent("Script: one")');
		const first = await workflows(["x.js"], { cwd: root, script: { failAt: { kind: "script", nth: 1 } } });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		expect((await shownCalls(id))[1]).toMatchObject({ kind: "ask", state: "failed" });

		const resumed = await stopped(["resume", id], { nth: 1 });
		expect(resumed.code).toBe(130);
		const ask = (await shownCalls(id))[1];
		expect(ask).toMatchObject({ kind: "ask", state: "running" });
		expect(ask).not.toHaveProperty("end");
	});

	it("shows a cancelled call that a resume runs again as running, without its old end", async () => {
		await writeFile(join(root, "x.js"), 'const p = sh("./gate.sh c")\nawait sh("test -f ok")\nreturn await p');
		const first = await workflows(["x.js"], { cwd: root });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		expect((await shownCalls(id))[0]).toMatchObject({ kind: "sh", state: "cancelled" });

		// The cancel can come before the gate is reached.
		await rm(join(root, "c.reached"), { force: true });
		await writeFile(join(root, "ok"), "");
		const resumed = await stopped(["resume", id], { gate: "c" });
		expect(resumed.code).toBe(130);
		const call = (await shownCalls(id))[0];
		expect(call).toMatchObject({ kind: "sh", state: "running" });
		expect(call).not.toHaveProperty("end");
	});

	it("shows an sh call that a resume runs again without its old output", async () => {
		await writeFile(join(root, "x.js"), 'await sh("echo first; test -f ok && ./gate.sh g")');
		const first = await workflows(["x.js"], { cwd: root });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		expect((await shownCalls(id))[0]).toMatchObject({ output: { code: 1, stdout: "first\n", stderr: "" } });

		await writeFile(join(root, "ok"), "");
		const resumed = await stopped(["resume", id], { gate: "g" });
		expect(resumed.code).toBe(130);
		const call = (await shownCalls(id))[0];
		expect(call).toMatchObject({ kind: "sh", state: "running" });
		expect(call).not.toHaveProperty("output");
	});

	it("shows the agents of a run and of its child runs, named by their first prompt line", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });

		await writeFile(
			join(scripts, "parent.js"),
			[
				'phase("plan")',
				'await agent("Script: plan.\\nMore.")',
				'phase("work")',
				'await sh("true")',
				'await parallel(["a", "b"].map((region) => () => agent(`Script: work.\\nRegion: ${region}\\nShared.`)))',
				'return await run("child", {})',
			].join("\n"),
		);

		await writeFile(join(scripts, "child.js"), 'phase("item")\nawait agent("Script: child.")');
		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		const id = run.id ?? "";
		const shown = await workflows(["show", id, "--agents"], { cwd: repo });

		const printed = JSON.parse((await workflows(["show", id, "--agents", "--json"], { cwd: repo })).stdout[0] ?? "");
		expect(Value.Check(AGENT_ROWS, printed)).toBe(true);
		expect(Value.Check(SHOWN_AGENTS, printed)).toBe(true);
		const { agents, ...head } = printed;

		const child = String(agents.find((row: { kind: string }) => row.kind === "run")?.text).slice("run child ".length);
		const agent = (text: string) => new RegExp(`^ *\\u2713 ${text} {2}claude-opus-5-5 {2}1 ask {2}\\d+s$`);
		expect([shown.code, shown.stderr]).toEqual([0, []]);

		expect(shown.stdout).toEqual([
			`run ${id} parent done, exit 0 parent`,
			"plan",
			expect.stringMatching(agent("Script: plan\\.")),
			"work",
			expect.stringMatching(agent("Region: a")),
			expect.stringMatching(agent("Region: b")),
			`  \u2713 run child ${child}`,
			"    item",
			expect.stringMatching(agent("Script: child\\.")),
			...run.stdout.slice(-1),
		]);

		expect(head).toEqual({
			runId: id,
			workflow: "parent",
			title: "parent",
			state: "done",
			result: { code: 0 },
			startedAt: expect.any(String),
			labels: [],
			agent: { conversation: await conversationOf(/Script: child/), host: expect.any(String) },
			ended: true,
		});
		expect(agents[1]).toMatchObject({ kind: "agent", depth: 0, mark: "\u2713", text: "Script: plan.", asks: 1 });
		expect(agents[1].conversation).toBe(await conversationOf(/Script: plan/));
		expect(agents.at(-1)).toMatchObject({ kind: "agent", depth: 1, text: "Script: child." });
	});

	it("picks the agent of a session or ask line of a run without steps, and exits 130 or 2 without a pick", async () => {
		await writeFile(join(root, "x.js"), 'await sh("true")\nawait agent("Script: one")');
		const run = await workflows(["x.js"], { cwd: root });
		const id = run.id ?? "";
		const one = await conversationOf(/Script: one/);
		const asked: (readonly [string, readonly string[], readonly boolean[]])[] = [];

		const choose =
			(index: number): Choose =>
			async (question, items) => {
				asked.push([question, items.map((item) => item.text), items.map((item) => item.value !== undefined)]);

				return items[index]?.value;
			};

		const picked = await workflows(["show", id, "--pick"], { cwd: root, choose: choose(2) });
		expect([picked.code, picked.stdout, picked.stderr]).toEqual([0, [String(one)], []]);
		const asks = await workflows(["show", id, "--pick"], { cwd: root, choose: choose(3) });
		expect([asks.code, asks.stdout]).toEqual([0, [String(one)]]);
		expect(asked[0]).toEqual([
			"Pick an agent:",
			[
				`run ${id} x done, exit 0 x`,
				expect.stringMatching(/^ {2}✓ sh true {2}\d+s$/),
				expect.stringMatching(new RegExp(`^ {2}✓ session default conversation ${one} {2}\\d+s$`)),
				expect.stringMatching(/^ {2}✓ ask default {2}\d+s$/),
				...run.stdout.slice(-1),
			],
			[false, false, true, true, false],
		]);
		const cancelled = await workflows(["show", id, "--pick"], { cwd: root, choose: async () => undefined });
		expect([cancelled.code, cancelled.stdout, cancelled.stderr]).toEqual([130, [], []]);
		const bare = await workflows(["show", id, "--pick"], { cwd: root });
		expect([bare.code, bare.stderr[0]]).toEqual([2, "workflows: --pick needs a terminal on stdin and stderr"]);
		const agents = await workflows(["show", id, "--pick", "--agents"], { cwd: root, choose: choose(2) });
		expect([agents.code, agents.stderr[0]]).toEqual([2, "workflows: give --pick without --agents or --json"]);
		await writeFile(join(root, "y.js"), 'phase("a")\nreturn "done"');
		const none = (await workflows(["y.js"], { cwd: root })).id ?? "";
		const empty = await workflows(["show", none, "--pick"], { cwd: root, choose: choose(0) });
		expect([empty.code, empty.stderr]).toEqual([1, [`workflows: run ${none} has no agent`]]);
	});

	it("picks the agent of its own time for a step whose text comes back", async () => {
		const body = 'phase("split")\nawait agent("Script: one")\nphase("b")\nphase("split")\nawait agent("Script: two")';
		await writeFile(join(root, "x.js"), body);
		const id = (await workflows(["x.js"], { cwd: root })).id ?? "";

		const pick = async (nth: number) => {
			const picked = await workflows(["show", id, "--pick"], {
				cwd: root,
				choose: async (_question, items) => items.filter((item) => item.text.startsWith("✓ split"))[nth]?.value,
			});

			return [picked.code, picked.stdout];
		};

		const one = String(await conversationOf(/Script: one/));
		const two = String(await conversationOf(/Script: two/));
		expect([await pick(0), await pick(1)]).toEqual([
			[0, [one]],
			[0, [two]],
		]);
	});

	it("reads the run again while the pick waits, and shows its new steps and their end", async () => {
		await writeFile(
			join(root, "x.js"),
			'phase("talk")\nawait agent("Script: one")\nphase("more")\nawait agent("Script: two")',
		);
		const running = await stopped(["x.js"], { nth: 1 });
		const id = running.id ?? "";
		const seen: string[][] = [];
		const ends: string[] = [];

		const choose: Choose = async (_question, items, refresh) => {
			seen.push(items.map((item) => item.text));
			const resumed = await workflows(["resume", id], { cwd: root });
			expect(resumed.code).toBe(0);
			ends.push(...resumed.stdout.slice(-1));
			const after = (await refresh?.()) ?? [];
			seen.push(after.map((item) => item.text));

			return after.find((item) => item.text.startsWith("✓ more"))?.value;
		};

		const picked = await workflows(["show", id, "--pick"], { cwd: root, choose });
		const two = String(await conversationOf(/Script: two/));
		expect([picked.code, picked.stdout]).toEqual([0, [two]]);
		expect(seen).toEqual([
			[`run ${id} x running x`, "◉ talk"],
			[
				`run ${id} x done, exit 0 x`,
				expect.stringMatching(/^✓ talk {2}\d+s$/),
				expect.stringMatching(/^✓ more {2}\d+s$/),
				...ends,
			],
		]);
	});

	it("waits with --pick while a running run has no agent, until Ctrl+C", async () => {
		await writeFile(join(root, "x.js"), 'const s = session()\nphase("talk")\nawait s.ask("Script: one")');
		const running = await stopped(["x.js"], { nth: 1 });
		const id = running.id ?? "";
		const interrupt = new AbortController();
		const started = Date.now();
		setTimeout(() => interrupt.abort(), 1500);
		let asked = 0;

		const waited = await workflows(["show", id, "--pick"], {
			cwd: root,
			interrupt,
			choose: async () => {
				asked++;

				return undefined;
			},
		});

		expect([waited.code, waited.stdout, waited.stderr, asked]).toEqual([130, [], [], 0]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
	});

	it("reads the store while another process holds its write lock", async () => {
		await writeFile(join(root, "x.js"), `phase("talk")\nawait agent("Script: one")\nawait agent("Script: two")`);
		const first = await stopped(["x.js"], { nth: 2 });
		const id = first.id ?? "";

		const lock = [
			'const { DatabaseSync } = require("node:sqlite");',
			"const database = new DatabaseSync(process.argv[1]);",
			'database.exec("BEGIN IMMEDIATE");',
			'process.stdout.write("locked\\n");',
			'setTimeout(() => { database.exec("COMMIT"); database.close(); }, 5500);',
		].join("\n");

		const holder = spawn(process.execPath, ["-e", lock, storeOf()]);
		const exited = new Promise((resolve) => holder.on("exit", resolve));
		await new Promise((resolve) => holder.stdout.once("data", resolve));
		const shown = await workflows(["show", id], { cwd: root });
		expect(await exited).toBe(0);
		expect(shown.code).toBe(0);
		expect(shown.stdout[0]).toBe(`run ${id} x running x`);
	});
});

describe("workflows log", () => {
	it("logs the steps of a run with each child run in place, and does not change the store", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			'phase("build")\nawait sh("echo 1")\nawait sh("echo 2")\nawait sh("echo 3")\nphase("spawn")\nreturn await run("child", {})',
		);
		await writeFile(
			join(scripts, "child.js"),
			'phase("inner")\nawait ok("printf abc; exit 2")\nphase("deeper")\nawait run("grandchild", {})\nreturn "x"',
		);
		await writeFile(join(scripts, "grandchild.js"), 'phase("leaf")\nawait sh("echo leaf")\nreturn "y"');
		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		const id = run.id ?? "";
		const before = rows();
		const logged = await workflows(["log", id], { cwd: repo });
		expect(rows()).toEqual(before);
		expect([logged.code, logged.stderr]).toEqual([0, []]);
		const [child, grandchild] = [4, 7].map((n) => /  (\S+)\/s1$/.exec(logged.stdout[n] ?? "")?.[1] ?? "");
		// Each line has the path of its run: the workflow of the root run, then of each child run down to it.
		expect(logged.stdout).toEqual([
			logLine("\\[parent\\] start"),
			logLine("\\[parent\\] build  \\d+s  3 calls  6 B  s1"),
			logLine("\\[parent\\] spawn  \\d+s  1 call  \\d+ B  s2"),
			logLine("\\[parent/child\\] start"),
			logLine(`\\[parent/child\\] inner  \\d+s  1 call  3 B  ${child}/s1`),
			logLine(`\\[parent/child\\] deeper  \\d+s  1 call  \\d+ B  ${child}/s2`),
			logLine("\\[parent/child/grandchild\\] start"),
			logLine(`\\[parent/child/grandchild\\] leaf  \\d+s  1 call  5 B  ${grandchild}/s1`),
			logLine("\\[parent/child/grandchild\\] done  \\d+s"),
			logLine("\\[parent/child\\] done  \\d+s"),
			logLine("\\[parent\\] done  \\d+s"),
		]);
		const step = await workflows(["log", id, "s1"], { cwd: repo });
		expect([step.code, step.stderr]).toEqual([0, []]);
		expect(step.stdout).toEqual([
			logLine("\\[parent\\] build  \\d+s  3 calls  6 B  s1"),
			...["1", "2", "3"].map((n) => logLine(`\\[parent\\] sh echo ${n}  \\d+s  exit 0  2 B  [0-9a-f]{16}\\.\\d`)),
		]);
		const name = step.stdout[2]?.split("  ").at(-1) ?? "";
		const call = await workflows(["log", id, name], { cwd: repo });
		expect(call.stdout.slice(0, 2)).toEqual([`call ${name}`, "sh echo 2"]);
		const inner = await workflows(["log", id, `${child}/s1`], { cwd: repo });
		expect(inner.stdout).toEqual([
			logLine(`\\[parent/child\\] inner  \\d+s  1 call  3 B  ${child}/s1`),
			logLine(`\\[parent/child\\] ok printf abc; exit 2  \\d+s  exit 2  3 B  ${child}/[0-9a-f]{16}\\.1`),
		]);
		const leaf = await workflows(["log", id, `${grandchild}/s1`], { cwd: repo });
		expect(leaf.stdout).toEqual([
			logLine(`\\[parent/child/grandchild\\] leaf  \\d+s  1 call  5 B  ${grandchild}/s1`),
			logLine(`\\[parent/child/grandchild\\] sh echo leaf  \\d+s  exit 0  5 B  ${grandchild}/[0-9a-f]{16}\\.1`),
		]);
		const unknown = await workflows(["log", id, "s9"], { cwd: repo });
		expect([unknown.code, unknown.stderr]).toEqual([
			2,
			[`workflows: no step s9 in run ${id}`, "usage: workflows log <run-id> [<step> | <call>] [--follow]"],
		]);
	});

	it("logs the error of the run call of a failed child run under the end line of the child run", async () => {
		await writeFile(join(root, "parent.js"), 'phase("go")\nawait run("child", {})');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'phase("c")\nthrow new Error("bad")');
		const id = (await workflows(["parent.js"], { cwd: root })).id ?? "";
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stderr]).toEqual([0, []]);
		const child = /  (\S+)\/s1$/.exec(logged.stdout[3] ?? "")?.[1] ?? "";
		const error = `child run ${child} failed: bad`;
		expect(logged.stdout).toEqual([
			logLine("\\[parent\\] start"),
			logLine("\\[parent\\] go  failed  \\d+s  1 call  \\d+ B  s1"),
			logLine("\\[parent/child\\] start"),
			logLine(`\\[parent/child\\] c  failed  \\d+s  0 calls  0 B  ${child}/s1`),
			logLine("\\[parent/child\\] failed  \\d+s"),
			logLine(`\\[parent/child\\] \\| ${error}`),
			logLine("\\[parent\\] failed  \\d+s"),
			logLine(`\\[parent\\] \\| ${error}`),
		]);
	});

	it("logs a failed call with the last lines of its error, and not the calls that ended done", async () => {
		await writeFile(join(root, "x.js"), 'phase("check")\nawait sh("true")\nawait sh("seq 1 200 >&2; exit 3")');
		const id = (await workflows(["x.js"], { cwd: root })).id ?? "";
		const logged = await workflows(["log", id], { cwd: root });
		expect(logged.code).toBe(0);
		const tail = ["196", "197", "198", "199", "200"].map((n) => logLine(`\\[x\\] \\| ${n}`));
		expect(logged.stdout).toEqual([
			logLine("\\[x\\] start"),
			logLine("\\[x\\] check  failed  \\d+s  2 calls  \\d+ B  s1"),
			logLine("\\[x\\] sh seq 1 200 >&2; exit 3  failed  \\d+s  exit 3  692 B  [0-9a-f]{16}\\.\\d"),
			...tail,
			logLine("\\[x\\] failed  \\d+s"),
			...tail,
		]);
	});

	it("logs the last lines of the error of a failed run under its end line", async () => {
		await writeFile(join(root, "x.js"), 'throw new Error("no")');
		const id = (await workflows(["x.js"], { cwd: root })).id ?? "";
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stdout.at(-2), logged.stdout.at(-1)]).toEqual([
			0,
			logLine("\\[x\\] failed  \\d+s"),
			logLine("\\[x\\] \\| no"),
		]);
	});

	it("keeps the exit code and the output of a failed sh in its record", async () => {
		await writeFile(join(root, "x.js"), 'phase("check")\nawait sh("echo out; echo err >&2; exit 3")');
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		const id = run.id ?? "";
		const shown = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(Value.Check(SHOWN, shown)).toBe(true);
		expect(shown.calls[0].output).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
		const step = await workflows(["log", id, "s1"], { cwd: root });
		const line = step.stdout[1] ?? "";
		expect(line).toMatch(/ {2}\d+s {2}exit 3 {2}8 B {2}[0-9a-f]{16}\.1$/);
		const call = await workflows(["log", id, line.split("  ").at(-1) ?? ""], { cwd: root });
		expect(call.code).toBe(0);
		expect(call.stdout.slice(5)).toEqual([
			"exit 3",
			"--- stdout (4 B)",
			"out",
			"--- stderr (4 B)",
			"err",
			"--- error",
			"sh exited with 3: echo out; echo err >&2; exit 3",
			"err",
		]);
	});

	it("keeps the output of a failed sh with settle in its record, and returns its error", async () => {
		await writeFile(
			join(root, "x.js"),
			'return (await sh("echo out; echo err >&2; exit 3", { settle: true })).error.split("\\n")[0]',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "sh exited with 3: echo out; echo err >&2; exit 3"]);
		const shown = JSON.parse((await workflows(["show", run.id ?? "", "--json"], { cwd: root })).stdout[0] ?? "");
		expect(Value.Check(SHOWN, shown)).toBe(true);
		expect(shown.calls[0].end.kind).toBe("done");
		expect(shown.calls[0].output).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
	});

	it("keeps a bounded tail of the output of a failed sh in its record", async () => {
		const command = "head -c 1100000 /dev/zero | tr '\\0' 'x' | fold -w 99; echo last; exit 4";
		await writeFile(join(root, "x.js"), `await sh(${JSON.stringify(command)})`);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		const shown = JSON.parse((await workflows(["show", run.id ?? "", "--json"], { cwd: root })).stdout[0] ?? "");
		const { code, stdout, stderr } = shown.calls[0].output;
		expect([code, stderr]).toEqual([4, ""]);
		expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(KEPT_OUTPUT_BYTES);
		expect(stdout).toMatch(/^\[… \d+ bytes cut\]\n/);
		expect(stdout).toMatch(/xlast\n$/);
	});

	it("keeps no output in the record of a sh that passes at resume", async () => {
		await writeFile(join(root, "x.js"), 'await sh("echo try; test -f go")');
		const first = await workflows(["x.js"], { cwd: root });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		const failed = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(failed.calls[0].output).toEqual({ code: 1, stdout: "try\n", stderr: "" });
		await writeFile(join(root, "go"), "");
		expect((await workflows(["resume", id], { cwd: root })).code).toBe(0);
		const shown = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(shown.calls).toHaveLength(1);
		expect(shown.calls[0].end.kind).toBe("done");
		expect(shown.calls[0]).not.toHaveProperty("output");
	});

	it("logs one end of a run that failed and then ended after a resume", async () => {
		await writeFile(join(root, "x.js"), 'phase("a")\nawait sh("test -f go")\nreturn "done"');
		const first = await workflows(["x.js"], { cwd: root });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		await writeFile(join(root, "go"), "");
		expect((await workflows(["resume", id], { cwd: root })).code).toBe(0);
		const logged = await workflows(["log", id], { cwd: root });
		const ends = logged.stdout.filter((text) => /^\S+ {2}\[x\] (?:done|failed) /.test(text));
		expect(ends).toEqual([logLine("\\[x\\] done  \\d+s")]);
		expect(logged.stdout.at(-1)).toBe(ends[0]);
		expect(logged.stdout.filter((text) => text.endsWith("[x] start"))).toHaveLength(1);
	});

	it("logs the todo calls of a step, and prints one in full", async () => {
		await writeFile(
			join(root, "x.js"),
			'phase("plan")\nawait todo.add("one")\nawait todo.set(1, "done")\nreturn await todo.list()',
		);
		const id = (await workflows(["x.js"], { cwd: root })).id ?? "";
		const step = await workflows(["log", id, "s1"], { cwd: root });
		expect([step.code, step.stderr]).toEqual([0, []]);
		expect(step.stdout).toEqual([
			logLine("\\[x\\] plan  \\d+s  3 calls  \\d+ B  s1"),
			logLine("\\[x\\] todo add one  \\d+s  \\d+ B  [0-9a-f]{16}\\.1"),
			logLine("\\[x\\] todo set 1 done  \\d+s  \\d+ B  [0-9a-f]{16}\\.1"),
			logLine("\\[x\\] todo list  \\d+s  \\d+ B  [0-9a-f]{16}\\.1"),
		]);
		const name = step.stdout[2]?.split("  ").at(-1) ?? "";
		const call = await workflows(["log", id, name], { cwd: root });
		expect([call.code, call.stderr]).toEqual([0, []]);
		expect(call.stdout.slice(0, 2)).toEqual([`call ${name}`, "todo set 1 done"]);
	});

	it("prints the whole output of one call, named as the short log names it", async () => {
		await writeFile(join(root, "x.js"), 'await ok("seq 1 3000; seq 1 50 >&2")');
		const id = (await workflows(["x.js"], { cwd: root })).id ?? "";
		// The calls of a script with no phase are in step `s0`, which has no line of its own.
		const name = (await workflows(["log", id, "s0"], { cwd: root })).stdout[0]?.split("  ").at(-1) ?? "";
		const call = await workflows(["log", id, name], { cwd: root });
		const seq = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
		expect([call.code, call.stderr]).toEqual([0, []]);
		expect(call.stdout).toEqual([
			`call ${name}`,
			"ok seq 1 3000; seq 1 50 >&2",
			"phase -",
			expect.stringMatching(/^started \d{4}-/),
			expect.stringMatching(/^ended \d{4}-\S+ {2}\d+s$/),
			"exit 0",
			"--- stdout (13.6 KB)",
			...seq(3000),
			"--- stderr (141 B)",
			...seq(50),
		]);
		const unknown = await workflows(["log", id, "0000000000000000.1"], { cwd: root });
		expect([unknown.code, unknown.stderr]).toEqual([
			2,
			[
				`workflows: no call 0000000000000000.1 in run ${id}`,
				"usage: workflows log <run-id> [<step> | <call>] [--follow]",
			],
		]);
	});
});

describe("store reads", () => {
	/** A parent run with a todo, whose child run failed before its first todo and completed after a resume. */
	async function parentAndChild(): Promise<string> {
		await writeFile(join(root, "parent.js"), 'await todo.add("parent")\nreturn await run("child")');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "scripts", "child.js"),
			'await sh("test -f fixed")\nawait todo.add("child")\nreturn await todo.list()',
		);
		const failed = await workflows(["parent.js"], { cwd: root });
		expect(failed.code).toBe(1);
		await writeFile(join(root, "fixed"), "");
		expect((await workflows(["resume", failed.id ?? ""], { cwd: root })).code).toBe(0);

		return failed.id ?? "";
	}

	/** Replaces with `null` the record of each task of the `main` store that `where` selects, and gives back the old records. */
	function damage(where: string, ...params: string[]): Array<{ id: number; record: string }> {
		const database = new DatabaseSync(storeOf());

		try {
			const old = database.prepare(`SELECT id, record FROM tasks WHERE ${where}`).all(...params);
			database.prepare(`UPDATE tasks SET record = 'null' WHERE ${where}`).run(...params);

			return old.map((row) => ({ id: Number(row.id), record: String(row.record) }));
		} finally {
			database.close();
		}
	}

	/** Writes back the records that `damage` replaced. */
	function repair(old: ReadonlyArray<{ id: number; record: string }>): void {
		const database = new DatabaseSync(storeOf());

		try {
			for (const { id, record } of old) database.prepare("UPDATE tasks SET record = ? WHERE id = ?").run(record, id);
		} finally {
			database.close();
		}
	}

	it("give the root tasks, child tasks, live tasks and todo lists of a full scan", async () => {
		const id = await parentAndChild();
		const current = await saveRun(root, "workflows.run", TASK.version, { name: "x" }, { started: true });
		const earlier = await saveRun(root, "workflows.run", TASK.version - 1, { name: "x" }, { started: true });

		const scanned = await reading(storeOf(), [], ({ store }) =>
			allPages((cursor) => store.scanTasks({ kind: TASK.name }, 256, cursor, BACKGROUND_CONTEXT)),
		);

		const roots = rootRuns(scanned);
		expect([...roots.keys()].toSorted()).toEqual([id, current, earlier].toSorted());
		expect(await reading(storeOf(), new Map(), ({ store }) => runTasks(store))).toEqual(roots);

		const read = await runRecords(storeOf(), id, () => true);
		const [child] = await childTasks(id);
		expect(read.tasks).toEqual(roots.get(id));
		// The `run` record keeps the last task of its child run.
		const last = scanned.findLast((task) => isOfRun(task, child?.runId ?? ""));
		expect([...read.children]).toEqual([[last?.id, last]]);
		expect([...read.children.values()].map(runStatus)).toEqual(["done"]);
		expect([...read.live]).toEqual(roots.get(current)?.map((task) => task.id));
		expect(read.todos).toEqual(
			new Map([
				[id, [{ id: 1, text: "parent", state: "open" }]],
				[child?.runId, [{ id: 1, text: "child", state: "open" }]],
			]),
		);
	});

	it("read no task of another run for list and show", async () => {
		const id = await parentAndChild();
		await writeFile(join(root, "other.js"), "return 0");
		const other = await workflows(["other.js"], { cwd: root });
		expect(other.code).toBe(0);
		const listed = await workflows(["list"], { cwd: root });
		const shown = await workflows(["show", id, "--json"], { cwd: root });

		const children = damage("record ->> '$.input.root' = ? AND record -> '$.owner' IS NOT NULL", id);
		expect(children.length).toBe(2);
		expect((await workflows(["list"], { cwd: root })).stdout).toEqual(listed.stdout);
		repair(children);

		const unrelated = damage("record ->> '$.input.runId' = ?", other.id ?? "");
		expect(unrelated.length).toBe(1);
		const again = await workflows(["show", id, "--json"], { cwd: root });
		expect([again.code, again.stdout]).toEqual([0, shown.stdout]);
		repair(unrelated);
	});

	/** The call records of the `main` store under each of `runs`, from a full scan of the call documents, run by run. */
	async function scannedCalls(...runs: string[]): Promise<Map<string, SavedCall>> {
		return await reading(storeOf(), new Map<string, SavedCall>(), async ({ store }) => {
			const scanned = await allPages((cursor) =>
				store.scanDocuments(
					{ scope: { kind: "session" }, at: "current", kind: CALL_KIND },
					256,
					cursor,
					BACKGROUND_CONTEXT,
				),
			);

			const expected = new Map<string, SavedCall>();

			for (const run of runs) {
				for (const { key, id } of scanned) {
					if (key === undefined || !key.startsWith(`${run}/`)) continue;
					const value = (await store.document(id, "current", BACKGROUND_CONTEXT))?.value;

					if (Value.Check(CALL_RECORD, value)) expected.set(key, value);
				}
			}

			return expected;
		});
	}

	/** The call records that `callRecords` reads for `run` in the `main` store. */
	async function readCalls(run: string): Promise<Map<string, SavedCall>> {
		return await reading(storeOf(), new Map<string, SavedCall>(), (opened) => callRecords(opened.store, run));
	}

	it("read the call records of a run and its child runs by key prefix", async () => {
		const id = await parentAndChild();
		expect(await runProbe(storeOf(), { key: "ab/k.1", value: "other" })).toMatchObject({ status: "failed" });
		const [child] = await childTasks(id);
		const childRun = child?.runId ?? "";

		const expected = await scannedCalls(id, childRun);
		expect(expected.size).toBeGreaterThan(2);
		expect([...(await readCalls(id))]).toEqual([...expected]);

		const expectedChild = await scannedCalls(childRun);
		expect(expectedChild.size).toBeGreaterThan(0);
		expect([...(await readCalls(childRun))]).toEqual([...expectedChild]);

		const database = new DatabaseSync(storeOf());

		const damaged = database
			.prepare("UPDATE documents SET record = 'null' WHERE kind = ? AND key_value = ? RETURNING id")
			.all(CALL_KIND, "ab/k.1");

		database.close();
		expect(damaged.length).toBe(1);
		expect([...(await readCalls(id))]).toEqual([...expected]);
	});

	it("keep apart the call records of two runs whose IDs share a prefix", async () => {
		expect(await runProbe(storeOf(), { key: "a/k.1", value: "short" })).toMatchObject({ status: "failed" });
		expect(await runProbe(storeOf(), { key: "ab/k.1", value: "long" })).toMatchObject({ status: "failed" });

		for (const run of ["a", "ab"]) {
			const expected = await scannedCalls(run);
			expect([...expected.keys()]).toEqual([`${run}/k.1`]);
			expect([...(await readCalls(run))]).toEqual([...expected]);
		}
	});

	it("read the call records of each run in document order, and only those with the prefix of the run", async () => {
		for (const [key, value] of [
			["ab/k.2", "two"],
			["a/k.1", "one-a"],
			["ab/k.1", "one"],
		] as const) {
			expect(await runProbe(storeOf(), { key, value })).toMatchObject({ status: "failed" });
		}

		const results = async (run: string) =>
			[...(await readCalls(run))].map(([key, call]) => [key, call.end?.kind === "done" ? call.end.result : undefined]);

		expect(await results("ab")).toEqual([
			["ab/k.2", "two"],
			["ab/k.1", "one"],
		]);
		expect(await results("a")).toEqual([["a/k.1", "one-a"]]);
	});

	it("list the runs of a store without harness's document of the keys", async () => {
		await writeFile(join(root, "x.js"), "return 0");
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		const database = new DatabaseSync(storeOf());

		const removed = database.prepare("DELETE FROM documents WHERE kind = ? RETURNING id").all("harness.tasks");

		database.close();
		expect(removed.length).toBe(1);

		const listed = await workflows(["list"], { cwd: root });
		expect([listed.code, listed.stdout]).toEqual([0, [expect.stringContaining(run.id ?? "")]]);
	});
});

describe("saved calls", () => {
	it("keeps a saved call of a failed task for a new task after a reopen", async () => {
		const path = join(root, "durable.sqlite");
		const key = "run1/k.1";
		expect(await runProbe(path, { key, value: "saved" })).toMatchObject({ status: "failed" });
		expect(await runProbe(path, { key })).toEqual({ status: "completed", result: "saved" });
	});
});

describe("workflow scripts", () => {
	it("resumes after a stop at each call and repeats no finished call", async () => {
		await writeFile(
			join(root, "x.js"),
			`export const meta = { args: { word: { type: "string" } } }
phase("start")
const one = await agent("Script: one")
const planner = session()
const two = await planner.ask("Script: two")
const { n } = await planner.ask('Script respond: {"n": 3}', { schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } })
await sh("./gate.sh a && echo a >> log")
await sh("./gate.sh b && echo b >> log")
return [one, two, n, args.word].join(", ")`,
		);
		const first = await stopped(["x.js", "--word", "done"], { nth: 1 });
		expect(first.code).toBe(130);
		expect(first.stderr.at(-1)).toBe(detached(first.id));
		const resume = ["resume", first.id ?? ""];
		const answered = [...first.model.calls];

		for (const stop of [{ nth: 2 }, { nth: 2 }, { gate: "a" }, { gate: "b" }]) {
			const again = await stopped(resume, stop);
			expect(again.code, JSON.stringify(stop)).toBe(130);
			expect(again.stderr[0], JSON.stringify(stop)).toBe("start");
			answered.push(...again.model.calls);
		}

		const last = await workflows(resume, { cwd: root });
		answered.push(...last.model.calls);

		expect(last.code).toBe(0);
		expect(last.stdout).toEqual([`run ${first.id}`, "Reply to one, Reply to two, 3, done"]);
		expect(answered.map((call) => call.prompt)).toEqual(["Script: one", "Script: two", 'Script respond: {"n": 3}']);
		expect(answered.map((call) => call.sections.answer_schema)).toEqual([
			undefined,
			undefined,
			'<answer_schema>\nThe answer of respond must match this JSON Schema:\n{"type":"object","properties":{"n":{"type":"number"}},"required":["n"]}\n</answer_schema>',
		]);
		expect(await log()).toBe("a\nb\n");
		const tools = ["read", "write", "edit", "bash", "subagent", "todo", "codemode"];
		expect(answered.map((call) => [call.model, call.thinking, call.tools])).toEqual([
			["claude-opus-5-5", "medium", tools],
			["claude-opus-5-5", "medium", tools],
			["claude-opus-5-5", "medium", [...tools, "respond"]],
		]);
	});

	it("keys identical calls by their position", async () => {
		await writeFile(
			join(root, "x.js"),
			`await sh("echo a >> log")
await sh("echo a >> log")
await sh("./gate.sh g && echo b >> log")
return "ok"`,
		);
		const first = await stopped(["x.js"], { gate: "g" });
		expect(first.code).toBe(130);
		expect(await log()).toBe("a\na\n");
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "ok"]);
		expect(await log()).toBe("a\na\nb\n");
	});

	it("replays pipeline calls whose order changes between runs", async () => {
		await writeFile(
			join(root, "x.js"),
			`const first = (n) => sh(n === 1 ? "./gate.sh w && echo 1a >> log && echo 1" : "echo 2a >> log && echo 2")
const second = (n) => sh(n === "1" ? "./gate.sh g && echo 1b >> log && echo 1b" : "echo 2b >> log && touch w.open && echo 2b")
return (await pipeline([1, 2], first, second)).join(" ")`,
		);
		const first = await stopped(["x.js"], { gate: "g" });
		expect(first.code).toBe(130);
		expect(await log()).toBe("2a\n2b\n1a\n");
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "1b 2b"]);
		expect(await log()).toBe("2a\n2b\n1a\n1b\n");
	});

	it("keeps each agent session of a parallel branch when the branches open them in another order", async () => {
		await writeFile(
			join(root, "x.js"),
			`const [a, b] = await parallel([
	async () => {
		await sh("./gate.sh a")
		const reply = await agent("Script: a", { as: "x" })
		await sh("touch b.open")
		return reply
	},
	async () => {
		await sh("./gate.sh b")
		const reply = await agent("Script: b", { as: "x" })
		await sh("touch a.open")
		return reply
	},
])
await sh("./gate.sh end")
return a + " | " + b`,
		);
		await writeFile(join(root, "b.open"), "");
		const first = await stopped(["x.js"], { gate: "end" });
		expect(first.code).toBe(130);
		expect(forgetResults("sh", "./gate.sh b", "touch b.open")).toBe(2);
		await rm(join(root, "b.open"));
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to a | Reply to b"]);
		expect(resumed.model.calls).toEqual([]);
	});

	it("adds each note once when a resume adds the notes in another order", async () => {
		await writeFile(
			join(root, "x.js"),
			`const notes = await memory()
for (const text of (await sh("cat order")).split(" ")) await notes.note("planner", undefined, [text])
await sh("./gate.sh end")
return (await noteLines(notes)).join(" | ")`,
		);
		await writeFile(join(root, "order"), "A");
		const first = await stopped(["x.js"], { gate: "end" });
		expect(first.code).toBe(130);
		expect(forgetResults("sh", "cat order")).toBe(1);
		await writeFile(join(root, "order"), "B A A");
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "#0 planner: A | #1 planner: B | #2 planner: A"]);
	});

	it("cuts a multi-byte note to 280 UTF-8 bytes, by words, then by characters", async () => {
		await writeFile(
			join(root, "x.js"),
			`const notes = await memory()
await notes.note("planner", undefined, ["${"日本 ".repeat(60)}", "${"é".repeat(200)}"])
return JSON.stringify(await noteLines(notes))`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		const lines: string[] = JSON.parse(run.stdout.at(-1) ?? "");
		const stored = lines.map((line) => line.replace(/^#\d+ /, ""));
		expect(stored).toEqual([`planner: ${Array(38).fill("日本").join(" ")}`, `planner: ${"é".repeat(135)}`]);
		expect(stored.map((line) => Buffer.byteLength(line))).toEqual([274, 279]);
	});

	it("stores a note with a lone surrogate, and counts it as the 3 bytes of U+FFFD", async () => {
		await writeFile(
			join(root, "x.js"),
			`const notes = await memory()
await notes.note("planner", undefined, ["x\\ud800${"y".repeat(300)}"])
return JSON.stringify(await noteLines(notes))`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stderr]).toEqual([0, []]);
		const [line = ""] = JSON.parse(run.stdout.at(-1) ?? "");
		expect(line).toBe(`#0 planner: x\ufffd${"y".repeat(267)}`);
		expect(Buffer.byteLength(line.slice("#0 ".length))).toBe(280);
	});

	it("starts only the first prompt of a remembering session with the notes", async () => {
		await writeFile(
			join(root, "x.js"),
			`const notes = await memory()
await notes.note("planner", 1, ["first note"])
const s = notes.session("planner")
await s.ask("Script: one")
await s.ask("Script: two")
return "done"`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.prompt)).toEqual([
			"## memory\n#0 planner r1: first note\n\nScript: one",
			"Script: two",
		]);
	});

	it("keeps each keyed session of a parallel branch when the branches open them in another order", async () => {
		await writeFile(
			join(root, "x.js"),
			`const branch = (name, other) => async () => {
	await sh("./gate.sh " + name)
	const s = session({ as: "x", key: name })
	const one = await s.ask("Script: " + name + "1")
	const two = await s.ask("Script: " + name + "2")
	await sh("touch " + other + ".open")
	return one + ", " + two
}
const [a, b] = await parallel([branch("a", "b"), branch("b", "a")])
await sh("./gate.sh end")
return a + " | " + b`,
		);
		await writeFile(join(root, "b.open"), "");
		const first = await stopped(["x.js"], { gate: "end" });
		expect(first.code).toBe(130);
		expect(forgetResults("sh", "./gate.sh b", "touch b.open")).toBe(2);
		await rm(join(root, "b.open"));
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to a1, Reply to a2 | Reply to b1, Reply to b2"]);
		expect(resumed.model.calls).toEqual([]);
	});

	it("accepts an object answer sent as JSON text, and keeps a string answer to a string schema", async () => {
		await writeFile(
			join(root, "x.js"),
			`const planner = session()
const object = { type: "object", properties: { n: { type: "number" } }, required: ["n"] }
const text = JSON.stringify(JSON.stringify({ n: 3 }))
const { n } = await planner.ask(\`Script respond: \${text}\`, { schema: object })
const verdict = await planner.ask('Script respond: "SHIP"', { schema: { type: "string", enum: ["SHIP", "FIX"] } })
return [n, typeof n, verdict].join(", ")`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.stderr).toEqual([]);
		expect(run.stdout).toEqual([`run ${run.id}`, "3, number, SHIP"]);
	});

	it("shows the schema in the prompt and sends back the error of a parsed JSON text answer", async () => {
		const schema = {
			type: "object",
			properties: {
				findings: {
					type: "array",
					items: { type: "object", properties: { finding: { type: "string" } }, required: ["finding"] },
				},
			},
			required: ["findings"],
		};

		// The first attempt sends the object as JSON text, without the required `finding`.
		const wrongAsText = JSON.stringify(JSON.stringify({ findings: [{ title: "x" }] }));
		const right = JSON.stringify({ findings: [{ finding: "y" }] });
		const prompt = `Script respond: ${wrongAsText}\n${right}`;
		await writeFile(
			join(root, "x.js"),
			`const { findings } = await agent(${JSON.stringify(prompt)}, { schema: ${JSON.stringify(schema)} })
return findings[0].finding`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.stderr).toEqual([]);
		expect(run.stdout).toEqual([`run ${run.id}`, "y"]);
		expect(run.model.results[0]).toContain("findings.0.finding: missing");
		expect(run.model.calls[0]?.prompt).toBe(prompt);
		expect(run.model.calls[0]?.sections.answer_schema).toContain(JSON.stringify(schema));
	});

	it("fails an ask whose answer was cut, and asks again on resume", async () => {
		await writeFile(
			join(root, "x.js"),
			'const one = await agent("Script: one")\nreturn await agent("Script: two") + ", " + one',
		);

		const run = await workflows(["x.js"], {
			cwd: root,
			script: { failAt: { kind: "script", nth: 2, cut: { stopReason: "length" } } },
		});

		expect(run.code).toBe(1);
		expect(run.stderr[0]).toMatch(/^failed x: The \S+ turn stopped: length$/);
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${run.id}`, "Reply to two, Reply to one"]]);
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(["Script: two"]);
	});

	it("names the provider error of a cut answer", async () => {
		await writeFile(
			join(root, "x.js"),
			'const one = await agent("Script: one")\nreturn await agent("Script: two") + ", " + one',
		);

		const run = await workflows(["x.js"], {
			cwd: root,
			script: { failAt: { kind: "script", nth: 2, cut: { stopReason: "length", errorMessage: "rate_limit_error" } } },
		});

		expect(run.code).toBe(1);
		expect(run.stderr[0]).toMatch(/^failed x: The \S+ turn stopped: length: rate_limit_error$/);
	});

	it("reminds the model to call respond after an answer without it", async () => {
		await writeFile(
			join(root, "x.js"),
			`const { n } = await agent('Script respond: {"n": 3}', { schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } })
return n`,
		);
		const run = await workflows(["x.js"], { cwd: root, script: { skipRespond: 1 } });
		expect(run.stderr).toEqual([]);
		expect(run.stdout).toEqual([`run ${run.id}`, "3"]);
		expect(run.model.calls.map((call) => call.prompt)).toEqual(['Script respond: {"n": 3}', REMINDER]);
	});

	it("fails an ask whose answer did not call respond after two reminders, and asks again on resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`const { n } = await agent('Script respond: {"n": 3}', { schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } })
return n`,
		);
		const run = await workflows(["x.js"], { cwd: root, script: { skipRespond: 3 } });
		expect(run.code).toBe(1);
		expect(run.stderr[0]).toBe("failed x: the answer did not call respond");
		expect(run.model.calls.map((call) => call.prompt)).toEqual(['Script respond: {"n": 3}', REMINDER, REMINDER]);
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${run.id}`, "3"]]);
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(['Script respond: {"n": 3}']);
	});

	it("asks a failed schema ask again on resume after a later text ask in its session", async () => {
		await writeFile(
			join(root, "x.js"),
			`const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"] }
const s = session()
let a
try {
	a = await s.ask('Script respond: {"n": 3}', { schema })
} catch {
	await s.ask("Script: two")
	throw new Error("x")
}
return a.n`,
		);
		const run = await workflows(["x.js"], { cwd: root, script: { skipRespond: 3 } });
		expect(run.code).toBe(1);
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${run.id}`, "3"]]);
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(['Script respond: {"n": 3}']);
	});

	it("does not return the answer of a later schema ask in its session on resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"] }
const s = session()
let a
try {
	a = await s.ask('Script respond: {"n": 3}', { schema })
} catch {
	await s.ask('Script respond: {"n": 5}', { schema })
	throw new Error("x")
}
return a.n`,
		);
		const run = await workflows(["x.js"], { cwd: root, script: { skipRespond: 3 } });
		expect(run.code).toBe(1);
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${run.id}`, "3"]]);
	});

	it("keeps the reminder count of a turn across an interruption", async () => {
		await writeFile(
			join(root, "x.js"),
			`const { n } = await agent('Script respond: {"n": 3}', { schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } })
return n`,
		);

		const run = await workflows(["x.js"], {
			cwd: root,
			script: { interruptAt: { kind: "script", nth: 2 }, skipRespond: 9 },
		});

		expect(run.code).not.toBe(0);
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root, script: { skipRespond: 9 } });
		expect(resumed.code).toBe(1);
		expect(resumed.stderr[0]).toBe("failed x: the answer did not call respond");
		// The interrupted turn sends its first reminder again and gets one more. The ask then sends its prompt again
		// under the next request ID, and that turn gets its own two reminders.
		const prompt = 'Script respond: {"n": 3}';
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual([REMINDER, REMINDER, prompt, REMINDER, REMINDER]);
	});

	it("returns the respond answer of a message that also calls another tool", async () => {
		await writeFile(
			join(root, "x.js"),
			`const { n } = await agent('Script respond and ls: {"n": 3}', { schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } })
return n`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.stderr).toEqual([]);
		expect(run.stdout).toEqual([`run ${run.id}`, "3"]);
	});

	it("prints no outcome line and does not say that the run failed when the command loses its wait", async () => {
		await writeFile(join(root, "x.js"), 'phase("one")\nreturn "done"');
		const run = await workflows(["x.js", "--json"], { cwd: root, dropWait: true });
		expect([run.code, run.stdout, run.stderr]).toEqual([1, [`run ${run.id}`], ["workflows: the wait was lost"]]);
		const waited = await workflows(["wait", run.id ?? "", "--json"], { cwd: root });
		expect(JSON.parse(waited.stdout.at(-1) ?? "")).toMatchObject({ state: "done", value: "done" });
	});

	it("runs a failed call again on resume, and no finished call", async () => {
		await writeFile(
			join(root, "x.js"),
			`const reply = await agent("Script: one")
await sh("echo a >> log")
await sh("test -f fixed")
await sh("echo b >> log")
return { reply }`,
		);
		const run = await workflows(["x.js", "--json"], { cwd: root });
		expect(run.code).toBe(1);
		const error = "sh exited with 1: test -f fixed";
		expect(run.stdout).toEqual([`run ${run.id}`, JSON.stringify({ runId: run.id, state: "failed", error })]);
		expect(run.stderr).toEqual([]);

		await writeFile(join(root, "fixed"), "");
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(resumed.stdout).toEqual([`run ${run.id}`, '{"reply":"Reply to one"}']);
		expect(resumed.model.calls).toEqual([]);
		expect(await log()).toBe("a\nb\n");
	});

	it("runs a caught failure again on resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`let seen = "ok"
try { await sh("test -f flag") } catch { seen = "missing" }
await sh("touch flag")
await sh("./gate.sh g")
return seen`,
		);
		const first = await stopped(["x.js"], { gate: "g" });
		expect(first.code).toBe(130);
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "ok"]);
	});

	it("gives sh and ok a closed stdin", { timeout: 10_000 }, async () => {
		await writeFile(
			join(root, "x.js"),
			`const read = await sh("read x", { settle: true })
const empty = await ok("read x")
return JSON.stringify([read, empty])`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, JSON.stringify([{ error: "sh exited with 1: read x" }, false])]);
	});

	it("bounds the output in the error of a failed sh, and names the call in the cut note", async () => {
		const command = "head -c 100000 /dev/zero | tr '\\0' 'x' | fold -w 99 >&2; echo last >&2; exit 1";
		await writeFile(
			join(root, "x.js"),
			`const array = await sh(${JSON.stringify(["sh", "-c", command])}, { settle: true })
const string = await sh(${JSON.stringify(command)}, { settle: true })
return JSON.stringify([array.error, string.error])`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(0);
		const errors: string[] = JSON.parse(run.stdout.at(-1) ?? "[]");
		const heads = ["sh -c failed: ", `sh exited with 1: ${command}\n`];
		expect(errors).toHaveLength(2);

		for (const [index, error] of errors.entries()) {
			const head = heads[index] ?? "";
			expect(error.startsWith(head)).toBe(true);
			const note = /^\[… \d+ bytes cut; workflows log (\S+) (\S+) shows the call\]\n/.exec(error.slice(head.length));
			expect(note?.[1]).toBe(run.id);
			expect(Buffer.byteLength(error)).toBeLessThanOrEqual(Buffer.byteLength(head) + OUTPUT_BYTES);
			expect(error).toMatch(/xlast$/);
			const logged = await workflows(["log", note?.[1] ?? "", note?.[2] ?? ""], { cwd: root });
			expect(logged.code).toBe(0);
			expect(logged.stdout[0]).toMatch(/^call \S+$/);
			expect(logged.stdout[1]).toMatch(/^sh /);
		}
	});

	it("replays a settled failure of sh on resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`const seen = await sh("test -f flag", { settle: true })
await sh("touch flag")
await sh("./gate.sh g")
return JSON.stringify(seen)`,
		);
		const first = await stopped(["x.js"], { gate: "g" });
		expect(first.code).toBe(130);
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([
			0,
			JSON.stringify({ error: "sh exited with 1: test -f flag" }),
		]);
	});

	it("replays a settled failure of a turn on resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`const seen = await agent("Script: one", { settle: true })
await sh("./gate.sh g")
return JSON.stringify(seen)`,
		);
		const interrupt = new AbortController();
		const pending = workflows(["x.js"], { cwd: root, interrupt, script: { failAt: { kind: "script", nth: 1 } } });

		while (!existsSync(join(root, "g.reached"))) await new Promise((resolve) => setTimeout(resolve, 10));
		interrupt.abort();
		const first = await pending;
		await writeFile(join(root, "g.open"), "");
		expect(first.code).toBe(130);
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(JSON.parse(resumed.stdout.at(-1) ?? "")).toEqual({
			error: expect.stringMatching(/ turn was not answered: model_error "overloaded"$/),
		});
		expect(resumed.model.calls.filter((call) => call.kind === "script")).toEqual([]);
	});

	it("commits once when commitAll runs again at resume", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const head = git(repo, "rev-parse", "HEAD");
		await writeFile(join(repo, ".git", "info", "exclude"), "x.js\n");

		await writeFile(
			join(repo, "x.js"),
			`await sh("echo new > new.txt")
await commitAll("commit-once")
await sh("${root}/gate.sh ${root}/g")
return "done"`,
		);

		const first = await stopped(["x.js"], { gate: "../g" }, repo);
		expect(first.code).toBe(130);
		// The commit ran, but its result is not saved, as after a stop between the two.
		expect(forgetResults("sh", "commit-once")).toBe(1);

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: repo });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "done"]);
		expect(git(repo, "log", "--format=%s", `${head}..HEAD`)).toBe("commit-once");
	});

	it("runs every failed call again in one resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`const results = await Promise.allSettled([sh("test -f a"), ok("true"), sh("test -f b")])
const failed = results.find((r) => r.status === "rejected")
if (failed) throw failed.reason
return "done"`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		await writeFile(join(root, "a"), "");
		await writeFile(join(root, "b"), "");
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "done"]);
	});

	it("runs and resumes project workflows from .workflows/ of the repository", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			`export const meta = { args: { word: { type: "string" } } }\nawait sh("echo x >> log")\nreturn await run("child", args)`,
		);
		const gate = join(root, "gate.sh");
		await writeFile(join(scripts, "child.js"), `await sh("echo x >> log")\nawait sh("${gate} c")\nreturn args.word`);
		const cwd = join(repo, "sub", "dir");
		await mkdir(cwd, { recursive: true });

		const first = await stopped(["parent", "--word", "nested"], { gate: "c" }, cwd);
		expect(first.code).toBe(130);
		const resumed = await workflows(["resume", first.id ?? ""], { cwd });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "nested"]);
		expect(await readFile(join(cwd, "log"), "utf8")).toBe("x\nx\n");
	});

	/** A repository with the `worktree: true` script `w`, whose body is `body` with `ROOT` as the sandbox. */
	async function worktreeScript(body: string) {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "w.js"), `export const meta = { worktree: true }\n${body.replaceAll("ROOT", root)}`);

		return repo;
	}

	it("ends the task as failed when a phase fails, and a resume continues its saved calls in a new task", async () => {
		const repo = await worktreeScript(
			`const one = await agent("Script: one")\nconst two = await agent("Script: two")\nreturn [one, two].join(", ")`,
		);

		const first = await stopped(["w", "--repo", "."], { nth: 2 }, repo);
		expect(first.code).toBe(130);
		const id = first.id ?? "";
		// Another worktree holds the run's branch, so the worktree step of the resume fails.
		const worktree = worktreeAt(repo, id);
		const branch = git(worktree, "branch", "--show-current");
		expect(branch).toBe(`w/${id}`);
		await rm(worktree, { recursive: true, force: true });
		git(repo, "worktree", "prune");
		git(repo, "worktree", "add", "-q", join(root, "other"), branch);

		const failed = await workflows(["resume", id], { cwd: repo });
		expect(failed.code).toBe(1);
		expect(failed.stderr.at(-2)).toBe(
			`failed w: branch ${branch} is checked out at ${await realpath(join(root, "other"))}`,
		);
		expect(failed.stderr.at(-1)).toBe(`continue with: workflows resume ${id}`);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "failed" }]);

		git(repo, "worktree", "remove", "--force", join(root, "other"));
		const resumed = await workflows(["resume", id], { cwd: repo });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to one, Reply to two"]);
		// The open store continues the interrupted turn, so the failed resume can already send it. The new task submits
		// it again in the conversation of the failed task, and the saved turn is not sent again.
		const sent = [...failed.model.calls, ...resumed.model.calls].map((call) => call.prompt);
		expect(sent).toEqual(["Script: two"]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("refuses a worktree folder that Git cannot read, and keeps the folder", async () => {
		const repo = await worktreeScript(`await sh("echo x >> log")\nawait sh("ROOT/gate.sh ROOT/g")\nreturn "done"`);
		const first = await stopped(["w", "--repo", "."], { gate: "../g" }, repo);
		expect(first.code).toBe(130);
		const id = first.id ?? "";
		const worktree = worktreeAt(repo, id);
		await rm(join(worktree, ".git"));
		await writeFile(join(worktree, "notes.txt"), "mine\n");

		const failed = await workflows(["resume", id], { cwd: repo });
		expect(failed.code).toBe(1);
		expect(failed.stderr.at(-2)).toBe(
			`failed w: run ${id}: ${worktree} exists, but Git cannot read it as a worktree of ${await realpath(repo)}: move or repair the folder, then resume`,
		);
		expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("mine\n");
		expect(await readFile(join(worktree, "log"), "utf8")).toBe("x\n");
	});

	it("adds a deleted worktree again when Git lists its stale registration at another path", async () => {
		const repo = await worktreeScript(`await sh("echo x >> log")\nawait sh("ROOT/gate.sh ROOT/g")\nreturn "done"`);
		// Git lists the canonical path of the worktree, not the saved path through the symlink.
		await mkdir(join(root, "elsewhere"));
		await symlink(join(root, "elsewhere"), join(dirname(await realpath(repo)), ".worktrees"));
		const first = await stopped(["w", "--repo", "."], { gate: "../g" }, repo);
		expect(first.code).toBe(130);
		const id = first.id ?? "";
		const worktree = worktreeAt(repo, id);
		await rm(worktree, { recursive: true, force: true });

		const resumed = await workflows(["resume", id], { cwd: repo });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "done"]);
		expect(git(worktree, "branch", "--show-current")).toBe(`w/${id}`);
	});

	it("refuses to make the branch again after the first task, in the task and in resume", async () => {
		const repo = await worktreeScript(`await sh("test -f ROOT/go")\nawait sh("ROOT/gate.sh ROOT/g")\nreturn "done"`);
		const first = await workflows(["w", "--repo", "."], { cwd: repo });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		await writeFile(join(root, "go"), "");
		const second = await stopped(["resume", id], { gate: "../g" }, repo);
		expect(second.code).toBe(130);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "failed" }, { status: "pending" }]);
		const branch = `w/${id}`;
		git(repo, "worktree", "remove", "--force", worktreeAt(repo, id));
		git(repo, "branch", "-D", branch);
		const line = `run ${id}: branch ${branch} does not exist, and only the first task of a run makes it from ${git(repo, "rev-parse", "main")}: restore the branch, then resume`;

		const failed = await workflows(["resume", id], { cwd: repo });
		expect(failed.code).toBe(1);
		expect(failed.stderr.at(-2)).toBe(`failed w: ${line}`);
		expect(git(repo, "branch", "--list", branch)).toBe("");
		const tasks = await rootTasks(id);
		expect(tasks).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "failed" },
		]);

		const refused = await workflows(["resume", id], { cwd: repo });
		expect([refused.code, refused.stderr]).toEqual([1, [`workflows: ${line}`]]);
		expect(await rootTasks(id)).toEqual(tasks);
		expect(git(repo, "branch", "--list", branch)).toBe("");
	});

	it("refuses a worktree on another branch, and leaves that branch", async () => {
		const repo = await worktreeScript(`await sh("echo x >> log")\nawait sh("test -f ROOT/go")\nreturn "done"`);
		const first = await workflows(["w", "--repo", "."], { cwd: repo });
		expect(first.code).toBe(1);
		const id = first.id ?? "";
		const worktree = worktreeAt(repo, id);
		git(worktree, "switch", "-q", "-c", "other");
		git(worktree, "commit", "-q", "--allow-empty", "-m", "other");
		const head = git(repo, "rev-parse", "other");
		await writeFile(join(root, "go"), "");

		const refused = await workflows(["resume", id], { cwd: repo });
		expect([refused.code, refused.stderr]).toEqual([
			1,
			[
				`workflows: run ${id}: the worktree ${worktree} is on other, not on w/${id}: check out w/${id} in it, then resume`,
			],
		]);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "failed" }]);
		expect(git(repo, "rev-parse", "other")).toBe(head);
		expect(git(worktree, "branch", "--show-current")).toBe("other");
	});

	it("resumes an aborted run in a new task with its saved calls", async () => {
		await writeFile(
			join(root, "x.js"),
			`const one = await agent("Script: one")\nconst two = await agent("Script: two")\nreturn [one, two].join(", ")`,
		);
		const first = await stopped(["x.js"], { nth: 2 });
		expect(first.code).toBe(130);
		const id = first.id ?? "";
		// The model of the host that `stop` starts does not answer, so the resumed task cannot finish the turn first.
		const stop = await workflows(["stop", id], { cwd: root, script: { interruptAt: { kind: "script", nth: 1 } } });
		expect([stop.code, stop.stdout, stop.stderr]).toEqual([
			0,
			[`aborted x; continue with: workflows resume ${id}`],
			[],
		]);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);

		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to one, Reply to two"]);
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(["Script: two"]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "aborted" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("runs a child run with its own run directory, worktree and prompts", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			`const child = await run("child", { repo: ".", prompts: { plan: "---\\ndescription: x\\n---\\nChild plan.\\n$@" } })
return { child, runId, plan: await prompts.plan() }`,
		);
		await writeFile(
			join(scripts, "child.js"),
			`export const meta = { worktree: true }
const branch = await sh(["git", "branch", "--show-current"])
return { runId, runDir, cwd, branch, start: args.start, plan: await prompts.plan() }`,
		);

		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		const { child, runId, plan } = JSON.parse(run.stdout[1] ?? "");
		expect(runId).toBe(run.id);
		expect(child.runId).not.toBe(run.id);
		expect(child).toEqual({
			runId: child.runId,
			runDir: join(runs(), child.runId),
			cwd: worktreeAt(repo, child.runId),
			branch: `child/${child.runId}`,
			start: git(repo, "rev-parse", "HEAD"),
			plan: "Child plan.",
			change: { repository: await realpath(repo), branch: `child/${child.runId}` },
		});
		expect(plan).toMatch(/^Plan this change\./);
		expect(existsSync(join(worktreeAt(repo, child.runId), "README.md"))).toBe(true);
		expect(existsSync(join(runs(), child.runId, "project"))).toBe(false);
		const listed = await workflows(["list"], { cwd: repo });
		expect(listed.stdout).toEqual([`${run.id} parent done, exit 0 parent`]);
	});

	it("gives a child run an overlay of its templates and of the files that its sessions and child runs see", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		await writeFile(join(repo, "NOTES.md"), "On disk.\n");

		const folder = join(repo, ".workflows");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await mkdir(join(folder, "prompts"), { recursive: true });
		await writeFile(join(folder, "prompts", "probe.md"), "---\ndescription: x\n---\nScript: disk probe\n$@\n");

		const overlay = JSON.stringify({
			"prompts/probe.md": "Script: overlaid probe\n$@",
			"NOTES.md": "Overlaid.",
		});

		await writeFile(join(folder, "scripts", "parent.js"), `return await run("child", { overlay: ${overlay} })`);
		await writeFile(
			join(folder, "scripts", "child.js"),
			'const reply = await agent(await prompts.probe())\nreturn { args, cwd, reply, grandchild: await run("grandchild") }',
		);
		await writeFile(join(folder, "scripts", "grandchild.js"), 'return await agent("Script: grandchild")');
		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);

		const child = JSON.parse(run.stdout[1] ?? "");
		expect(child).toMatchObject({ args: {}, reply: "Reply to overlaid probe", grandchild: "Reply to grandchild" });
		expect(run.model.calls.map(({ prompt }) => prompt)).toEqual(["Script: overlaid probe", "Script: grandchild"]);
		const files = { files: { [join(child.cwd, "NOTES.md")]: "Overlaid." } };
		expect(await overlayOf(/^Script: overlaid probe/)).toEqual(files);
		expect(await overlayOf(/^Script: grandchild/)).toEqual(files);
		expect(await readFile(join(repo, "NOTES.md"), "utf8")).toBe("On disk.\n");

		await writeFile(join(folder, "scripts", "parent.js"), 'return await run("child")');
		const plain = await workflows(["parent"], { cwd: repo });
		expect(plain.code).toBe(0);
		expect(plain.model.calls.map(({ prompt }) => prompt)).toEqual(["Script: disk probe", "Script: grandchild"]);
		expect(await overlayOf(/^Script: disk probe/)).toBeUndefined();
		expect((await inputsOf(plain.id)).map((input) => Object.hasOwn(input, "overlay"))).toEqual([false, false, false]);
	});

	it("starts a child run with the prompts and agents table of a saved run, under the overlay of the call", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const folder = join(repo, ".workflows");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await mkdir(join(folder, "prompts"));
		const template = (text: string) => `---\ndescription: x\n---\n${text}\n$@\n`;
		await writeFile(join(folder, "prompts", "probe.md"), template("Script: saved probe"));
		await writeFile(join(folder, "prompts", "other.md"), template("Script: saved other"));
		await writeFile(join(folder, "agents.json"), JSON.stringify({ "*": { thinking: "high" } }));
		await writeFile(
			join(folder, "scripts", "child.js"),
			"return { args, replies: [await agent(await prompts.probe()), await agent(await prompts.other())] }",
		);
		const saved = await workflows(["child"], { cwd: repo });
		expect(saved.code).toBe(0);

		await writeFile(join(folder, "prompts", "other.md"), template("Script: new other"));
		await writeFile(join(folder, "agents.json"), JSON.stringify({ "*": { thinking: "low" } }));

		const call = (args: string) =>
			writeFile(join(folder, "scripts", "parent.js"), `return await run("child", ${args})`);

		await call(`{ from: ${JSON.stringify(saved.id)}, overlay: { "prompts/probe.md": "Script: X" } }`);
		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		expect(JSON.parse(run.stdout[1] ?? "")).toMatchObject({
			args: {},
			replies: ["Reply to X", "Reply to saved other"],
		});
		expect(run.model.calls.map(({ prompt, thinking }) => [prompt, thinking])).toEqual([
			["Script: X", "high"],
			["Script: saved other", "high"],
		]);

		const failure = async (args: string) => {
			await call(args);
			const failed = await workflows(["parent"], { cwd: repo });

			return [failed.code, failed.stderr[0]];
		};

		expect(await failure('{ from: "nope" }')).toEqual([1, "failed parent: run child: no run nope"]);
		expect(await failure("{ from: 1 }")).toEqual([1, "failed parent: run child: from is not a run ID"]);
		const child = JSON.parse(run.stdout[1] ?? "").runId;
		expect(await failure(`{ from: ${JSON.stringify(child)} }`)).toEqual([
			1,
			`failed parent: run child: no run ${child}`,
		]);
	});

	it("gives a child run from a saved run the run layer of --agents above the saved table", async () => {
		const folder = join(root, ".workflows");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await writeFile(
			join(folder, "agents.json"),
			JSON.stringify({ "*": { thinking: "high" }, j: { model: "other/o-1" } }),
		);
		await writeFile(
			join(folder, "scripts", "child.js"),
			'await agent("Script: one")\nreturn await agent("Script: two", { as: "j" })',
		);
		const saved = await workflows(["child"], { cwd: root });
		expect(saved.code).toBe(0);

		await writeFile(join(folder, "agents.json"), "{}");
		await writeFile(
			join(folder, "scripts", "parent.js"),
			`return await run("child", { from: ${JSON.stringify(saved.id)} })`,
		);
		const run = await workflows(["parent", "--agents", "*=:minimal"], { cwd: root });
		expect(run.code).toBe(0);
		expect(run.model.calls.map(({ provider, model, thinking }) => [provider, model, thinking])).toEqual([
			["anthropic", "claude-opus-5-5", "minimal"],
			["other", "o-1", "minimal"],
		]);
	});

	it("fails a run call whose overlay is not an object of path to text or null, or names no template", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "child.js"), "return await prompts.plan()");

		const failure = async (given: string) => {
			await writeFile(join(scripts, "parent.js"), `return await run("child", { overlay: ${given} })`);
			const run = await workflows(["parent"], { cwd: repo });

			return [run.code, run.stderr[0]];
		};

		const bad = "failed parent: run child: overlay is not an object of path to text or null";
		expect(await failure('{ "NOTES.md": 1 }')).toEqual([1, bad]);
		expect(await failure('["NOTES.md"]')).toEqual([1, bad]);
		expect(await failure('{ "prompts/none.md": "x" }')).toEqual([1, "failed parent: run child: no prompt none"]);
		const after = "failed parent: run child: prompts/plan.after.md: an overlay cannot replace a .after text";
		expect(await failure('{ "prompts/plan.after.md": "x" }')).toEqual([1, after]);
		await writeFile(join(scripts, "parent.js"), 'return await run("child", { prompts: { "a/b": "x" } })');
		const nested = await workflows(["parent"], { cwd: repo });
		expect([nested.code, nested.stderr[0]]).toEqual([1, "failed parent: run child: no prompt a/b"]);
		const removed = /^failed parent: child run \S+ failed: not a function$/;
		expect(await failure('{ "prompts/plan.md": null }')).toEqual([1, expect.stringMatching(removed)]);
		await writeFile(join(scripts, "child.js"), "return await prompts.none()");
		expect(await failure("{}")).toEqual([1, expect.stringMatching(removed)]);
	});

	it("runs a child run without repo in the directory of the caller", async () => {
		const repo = join(root, "repo");
		const start = await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), `return await run("child", { start: "${start}" })`);
		await writeFile(
			join(scripts, "child.js"),
			`export const meta = { worktree: true }
return { branch: await sh(["git", "branch", "--show-current"]), start: args.start }`,
		);

		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		const child = JSON.parse(run.stdout[1] ?? "");
		expect(child).toEqual({ branch: "main", start, runId: expect.any(String) });
		expect(existsSync(worktreeAt(repo, child.runId))).toBe(false);
		expect(git(repo, "worktree", "list", "--porcelain").split("\n\n")).toHaveLength(1);
	});

	it("squashes nothing when nothing changed since the start, and gives the short head and subject", async () => {
		const repo = join(root, "repo");
		const start = await repository(repo);
		await writeFile(join(repo, "x.js"), `return await squash("${start}", "m")`);

		const run = await workflows(["x.js", "--json"], { cwd: repo });

		expect(run.code).toBe(0);
		const short = git(repo, "rev-parse", "--short", "HEAD");
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
		expect(JSON.parse(run.stdout[1] ?? "").value).toEqual({ head: short, subject: "m" });
		expect(run.stderr).toContainEqual(expect.stringContaining(`nothing to commit since ${short}`));
	});

	it("starts no hc terminal and records no caller for a run that an hc terminal started", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "w.js"), "export const meta = { worktree: true }\nreturn 1");

		process.env.HC_TERMINAL_ID = "t3";
		const run = await workflows(["w"], { cwd: repo });
		delete process.env.HC_TERMINAL_ID;
		expect(run.code).toBe(0);
		expect(existsSync(join(root, "hc.log"))).toBe(false);

		const listed = JSON.parse((await workflows(["list", "--json"], { cwd: repo })).stdout[0] ?? "");
		const row = listed.find((entry: { runId: string }) => entry.runId === run.id);
		expect(row).toBeDefined();
		expect("caller" in row).toBe(false);

		for (const form of [["--json"], ["--agents", "--json"]]) {
			const shown = JSON.parse((await workflows(["show", run.id ?? "", ...form], { cwd: repo })).stdout[0] ?? "");
			expect(shown.runId).toBe(run.id);
			expect("caller" in shown).toBe(false);
		}
	});

	it("fails a child run on a branch that another worktree has checked out", async () => {
		const repo = join(root, "repo");
		const start = await repository(repo);
		git(repo, "worktree", "add", "-q", "-b", "feature", join(root, "other"));
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			`return await run("child", { start: "${start}", checkout: "feature" })`,
		);
		await writeFile(join(scripts, "child.js"), "return cwd");

		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(1);
		const other = await realpath(join(root, "other"));
		expect(run.stderr[0]).toMatch(
			new RegExp(`^failed parent: child run \\S+ failed: branch feature is checked out at ${other}$`),
		);
	});

	it("gives a child run without meta.worktree its repo, base and branch args", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), 'return await run("child", { repo: "r", base: "dev", branch: "b" })');
		await writeFile(
			join(scripts, "child.js"),
			`export const meta = { args: { base: { type: "string", default: "main" } } }
return args`,
		);

		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		expect(JSON.parse(run.stdout[1] ?? "")).toEqual({ repo: "r", base: "dev", branch: "b", runId: expect.any(String) });
	});

	it("runs a meta.repo script and its child run in the repository of repo", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const top = await realpath(repo);
		const scripts = join(root, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "here.js"), "export const meta = { repo: true }\nreturn cwd");

		const own = await workflows(["here", "--repo", "repo"], { cwd: root });
		expect([own.code, own.stdout.at(-1)]).toEqual([0, top]);

		const parent = (value: string) =>
			writeFile(join(scripts, "parent.js"), `return await run("here", { repo: ${value} })`);

		await parent('"repo"');
		const child = await workflows(["parent"], { cwd: root });
		expect([child.code, child.stdout.at(-1)]).toEqual([0, top]);

		await parent("1");
		const number = await workflows(["parent"], { cwd: root });
		expect([number.code, number.stderr[0]]).toEqual([1, "failed parent: run here: repo must be a string"]);

		await parent('"nowhere"');
		const nowhere = await workflows(["parent"], { cwd: root });
		expect([nowhere.code, nowhere.stderr[0]]).toEqual([
			1,
			"failed parent: run here: repo nowhere is not the top level of a Git repository",
		]);

		for (const [meta, problem] of [
			["{ repo: true, worktree: true }", "meta.repo is for a script without meta.worktree"],
			['{ repo: "yes" }', "meta.repo is not a boolean"],
			['{ repo: true, args: { repo: { type: "string" } } }', "meta.args.repo is a reserved name"],
		]) {
			await writeFile(join(scripts, "here.js"), `export const meta = ${meta}\nreturn cwd`);
			const bad = await workflows(["here"], { cwd: root });
			expect([bad.code, bad.stderr[0]], meta).toEqual([1, `workflows: here: ${problem}`]);
		}
	});

	it("runs a child run with checkout in a worktree on that existing branch, with the start of its caller", async () => {
		const repo = join(root, "repo");
		const start = await repository(repo);
		git(repo, "branch", "feature");
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "parent.js"),
			`return await run("child", { start: "${start}", checkout: "feature" })`,
		);
		await writeFile(
			join(scripts, "child.js"),
			'return { cwd, args, branch: await sh(["git", "branch", "--show-current"]), head: await sh("git rev-parse HEAD") }',
		);

		const run = await workflows(["parent"], { cwd: repo });
		expect(run.code).toBe(0);
		const child = JSON.parse(run.stdout[1] ?? "");
		const path = worktreeAt(repo, child.runId);
		expect(child).toEqual({
			cwd: path,
			args: { start },
			branch: "feature",
			head: start,
			change: { repository: await realpath(repo), branch: "feature" },
			runId: child.runId,
		});
		expect(git(repo, "branch", "--show-current")).toBe("main");

		await writeFile(join(scripts, "parent.js"), 'return await run("child", { checkout: "feature" })');
		const unstarted = await workflows(["parent"], { cwd: repo });
		expect([unstarted.code, unstarted.stderr[0]]).toEqual([
			1,
			"failed parent: run child: checkout needs start as a string",
		]);

		await writeFile(join(scripts, "parent.js"), 'return await run("child", { start: "s", checkout: "none" })');
		const missing = await workflows(["parent"], { cwd: repo });
		expect([missing.code, missing.stderr[0]]).toEqual([1, "failed parent: run child: no branch none"]);

		await writeFile(join(scripts, "parent.js"), 'return await run("ship", { item: "x", checkout: "feature" })');
		const refused = await workflows(["parent"], { cwd: repo });
		expect([refused.code, refused.stderr[0]]).toEqual([
			1,
			"failed parent: run ship: checkout is for a script without meta.worktree",
		]);
	});

	it("fails a run call that gives a worktree script a start that is not a string", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), 'return await run("ship", { item: "x", start: 1 })');

		const run = await workflows(["parent"], { cwd: repo });
		expect([run.code, run.stderr[0]]).toEqual([1, "failed parent: run ship: start must be a string"]);
		expect(await readdir(runs())).toHaveLength(1);
	});

	it("fails a run call that gives a placement arg that is not a string", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), 'return await run("ship", { item: "x", base: 2 })');

		const run = await workflows(["parent"], { cwd: repo });
		expect([run.code, run.stderr[0]]).toEqual([1, "failed parent: run ship: base must be a string"]);
		expect(await readdir(runs())).toHaveLength(1);
	});

	it("checks the args of a run call against the meta of the child before the child starts", async () => {
		const scripts = join(root, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });

		await writeFile(
			join(scripts, "child.js"),
			`export const meta = { args: { n: { type: "number" }, t: { type: "text", required: true } } }
return [args.n, args.t, args.other].join(" ")`,
		);

		await writeFile(join(scripts, "parent.js"), 'return await run("child", { n: "2", t: "x" })');
		const wrong = await workflows(["parent"], { cwd: root });
		expect([wrong.code, wrong.stderr[0]]).toEqual([1, "failed parent: run child: n must be a positive integer"]);
		expect(await readdir(runs())).toHaveLength(1);
		expect(await childTasks(wrong.id ?? "")).toEqual([]);

		await writeFile(join(scripts, "parent.js"), 'return await run("child", {})');
		const missing = await workflows(["parent"], { cwd: root });
		expect([missing.code, missing.stderr[0]]).toEqual([1, "failed parent: run child: t is missing"]);
		expect(await readdir(runs())).toHaveLength(2);
		expect(await childTasks(missing.id ?? "")).toEqual([]);

		await writeFile(join(scripts, "parent.js"), 'return await run("child", { n: 2, t: "x", other: "y" })');
		const valid = await workflows(["parent"], { cwd: root });
		expect([valid.code, valid.stdout.at(-1)]).toEqual([0, "2 x y"]);
	});

	it("starts a child run again in the run directory of its saved run ID, which a crash left", async () => {
		const scripts = join(root, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "parent.js"), 'return await run("child", { repo: "repo" })');
		await writeFile(join(scripts, "child.js"), 'export const meta = { worktree: true }\nreturn "done"');
		const first = await workflows(["parent"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(1);

		const records = await reading(storeOf(), new Map<string, SavedCall>(), (opened) => callRecords(opened.store, id));

		const child = [...records.values()].find((record) => record.kind === "run")?.childRun ?? "";
		expect(child).not.toBe("");
		// A crash after the directory existed and before the child task, such as with part of a clone in it.
		await mkdir(join(runs(), child));
		await writeFile(join(runs(), child, "partial"), "");

		await repository(join(root, "repo"));
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "done"]);
		expect((await readdir(runs())).sort()).toEqual([id, child].sort());
		expect(existsSync(join(runs(), child, "partial"))).toBe(false);
	});

	it("resumes an interrupted child run and repeats no call of a finished one", async () => {
		await writeFile(
			join(root, "parent.js"),
			`const one = await run("child", { word: "one" })
const two = await run("child", { word: "two" })
return [one.reply, two.reply].join(", ")`,
		);
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "scripts", "child.js"),
			'return { reply: await agent("Script: " + args.word) }',
		);

		const first = await stopped(["parent.js"], { nth: 2 });
		expect(first.code).toBe(130);
		expect(first.stderr).toEqual([detached(first.id)]);
		const children = await readdir(runs());
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${first.id}`, "Reply to one, Reply to two"]]);
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(["Script: two"]);
		expect(await readdir(runs())).toEqual(children);
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toHaveLength(1);
	});

	it("fails the caller with a failed child run, and its resume continues the child run", async () => {
		await writeFile(join(root, "parent.js"), 'return await run("child")');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'return await agent("Script: one")');

		const run = await workflows(["parent.js"], { cwd: root, script: { failAt: { kind: "script", nth: 1 } } });
		expect(run.code).toBe(1);
		const [line = "", next] = run.stderr;
		const child = /^failed parent: child run (\S+) failed: /.exec(line)?.[1];
		expect(child).toBeDefined();
		expect(next).toBe(`continue with: workflows resume ${run.id}`);
		const own = await workflows(["resume", child ?? ""], { cwd: root });
		expect([own.code, own.stderr[0]]).toEqual([4, `workflows: no run ${child} in ${runs()}`]);
		const directories = await readdir(runs());
		expect(directories).toEqual([run.id ?? "", child ?? ""].toSorted());
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${run.id}`, "Reply to one"]]);
		expect(resumed.model.calls.map((call) => call.prompt)).toEqual(["Script: one"]);
		expect(await readdir(runs())).toEqual(directories);
		// The failed child task stays, and a new child task continues its run ID.
		expect(await childTasks(run.id ?? "")).toEqual([
			{ runId: child, status: "terminal", outcome: "failed" },
			{ runId: child, status: "terminal", outcome: "completed" },
		]);
	});

	it("takes the result of a child task that ended before the caller recorded it, and starts no other", async () => {
		await writeFile(join(root, "parent.js"), 'const r = await run("child")\nawait sh("test -f ok")\nreturn r');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'return "c"');

		const run = await workflows(["parent.js"], { cwd: root });
		expect(run.code).toBe(1);
		const id = run.id ?? "";
		// As a stop after the child task ended and before the caller saved the end of its `run` call.
		expect(forgetResults("run", '"name":"child"')).toBe(1);

		await writeFile(join(root, "ok"), "");
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "c"]);
		const [child] = await childTasks(id);
		expect(await childTasks(id)).toEqual([{ runId: child?.runId, status: "terminal", outcome: "completed" }]);
	});

	it("names the kind and version of a failed child task that another version saved", async () => {
		await writeFile(join(root, "parent.js"), 'return await run("child")');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'await sh("test -f f")\nreturn "done"');

		const run = await workflows(["parent.js"], { cwd: root });
		const child = /^failed parent: child run (\S+) failed: /.exec(run.stderr[0] ?? "")?.[1] ?? "";
		const database = new DatabaseSync(storeOf());
		database
			.prepare("UPDATE tasks SET record = json_set(record, '$.version', ?) WHERE record ->> '$.input.runId' = ?")
			.run(TASK.version - 1, child);
		database.close();
		await writeFile(join(root, "f"), "");

		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		const named = ` is ${TASK.name} version ${TASK.version - 1}, not ${TASK.name} version ${TASK.version}`;
		expect([resumed.code, resumed.stderr[0]?.endsWith(named)]).toEqual([1, true]);
	});

	it("keeps one session and one child run when a run stops after it opens them", async () => {
		await writeFile(join(root, "parent.js"), 'session()\nreturn await run("child")');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'await sh("./gate.sh c")\nreturn "done"');

		const first = await stopped(["parent.js"], { gate: "c" });
		expect(first.code).toBe(130);
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "done"]);
		const id = first.id ?? "";
		const storage = await openNodeSqliteStorage(storeOf());

		try {
			const { items } = await storage.scanConversations({}, 256, undefined, BACKGROUND_CONTEXT);
			expect(items.filter((conversation) => conversation.owner !== undefined)).toHaveLength(1);
		} finally {
			await storage.close(BACKGROUND_CONTEXT);
		}

		expect(await childTasks(id)).toHaveLength(1);
		expect((await readdir(runs())).filter((run) => run !== id)).toHaveLength(1);
	});

	it("ends a caller that catches the failure of a child run", async () => {
		await writeFile(join(root, "parent.js"), 'try { await run("child") } catch (error) { return "caught" }');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'throw new Error("no")');

		const run = await workflows(["parent.js"], { cwd: root });
		expect([run.code, run.stdout, run.stderr]).toEqual([0, [`run ${run.id}`, "caught"], []]);
	});

	it("reads the agents tables again on resume, for new sessions and child runs", async () => {
		const folder = join(root, ".workflows");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await writeFile(join(folder, "agents.json"), JSON.stringify({ "*": { thinking: "high" } }));
		await writeFile(join(folder, "scripts", "child.js"), 'return await agent("Script: child")');
		await writeFile(
			join(root, "x.js"),
			'await agent("Script: one")\nawait input("Go?")\nreturn [await agent("Script: two"), await run("child")].join(", ")',
		);
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect([first.code, first.model.calls.map(({ thinking }) => thinking)]).toEqual([3, ["high"]]);

		await writeFile(join(folder, "agents.json"), JSON.stringify({ "*": { thinking: "low" } }));
		const resumed = await workflows(["resume", id, "--answer", "go"], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to two, Reply to child"]);
		expect(resumed.model.calls.map(({ prompt, thinking }) => [prompt, thinking])).toEqual([
			["Script: two", "low"],
			["Script: child", "low"],
		]);
	});

	it("moves a session to the model of its role in the tables of the resume", async () => {
		await writeUserTable({ worker: { thinking: "high" } });
		await writeFile(join(root, "x.js"), twoTurns());
		const first = await workflows(["x.js"], { cwd: root, script: { failAt: { kind: "script", nth: 2 } } });
		const id = first.id ?? "";
		expect(first.code).toBe(1);
		const [before] = await agentRows(id);
		expect(before?.conversation).toEqual(expect.any(Number));

		await writeUserTable({ worker: { model: "other/o-1" } });
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, "Reply to one, Reply to two"]]);
		expect(modelCalls(resumed)).toEqual([["Script: two", "other", "o-1", "high"]]);
		const after = await agentRows(id);
		expect(after).toHaveLength(1);

		expect(after[0]).toMatchObject({
			conversation: before?.conversation,
			asks: 2,
			model: { provider: "other", model: "o-1", thinking: "high" },
		});

		expect(await agentModel(/Script: one/)).toEqual({
			model: { provider: "other", modelId: "o-1" },
			thinkingLevel: "high",
		});
	});

	it("gives a restarted child run the tables of the resume of its caller", async () => {
		await writeUserTable({ worker: { thinking: "high" } });
		await writeFile(join(root, "parent.js"), 'return await run("child")');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), twoTurns());
		const first = await workflows(["parent.js"], { cwd: root, script: { failAt: { kind: "script", nth: 2 } } });
		const id = first.id ?? "";
		expect(first.code).toBe(1);

		await writeUserTable({ worker: { model: "other/o-1" } });
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to one, Reply to two"]);
		expect(modelCalls(resumed)).toEqual([["Script: two", "other", "o-1", "high"]]);
		expect(await childTasks(id)).toMatchObject([{ outcome: "failed" }, { outcome: "completed" }]);
	});

	it("keeps the model of a session whose role the tables of the resume do not change", async () => {
		await writeUserTable({ worker: { thinking: "high" } });
		await writeFile(join(root, "x.js"), twoTurns());
		const first = await workflows(["x.js"], { cwd: root, script: { failAt: { kind: "script", nth: 2 } } });
		const id = first.id ?? "";
		const before = [await agentModel(/Script: one/), (await agentRows(id))[0]?.model];

		expect([first.code, before]).toEqual([
			1,
			[
				{ model: { provider: "anthropic", modelId: "claude-opus-5-5" }, thinkingLevel: "high" },
				{ provider: "anthropic", model: "claude-opus-5-5", thinking: "high" },
			],
		]);

		const resumed = await workflows(["resume", id], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(modelCalls(resumed)).toEqual([["Script: two", "anthropic", "claude-opus-5-5", "high"]]);
		expect([await agentModel(/Script: one/), (await agentRows(id))[0]?.model]).toEqual(before);
	});

	it("reads at resume the project table of the start, not of the repository of --repo", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(root, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await mkdir(join(repo, ".workflows"), { recursive: true });
		await writeFile(join(root, ".workflows", "agents.json"), JSON.stringify({ worker: { thinking: "high" } }));
		await writeFile(join(repo, ".workflows", "agents.json"), JSON.stringify({ worker: { thinking: "low" } }));
		await writeFile(join(scripts, "w.js"), `export const meta = { repo: true }\n${twoTurns()}`);
		const failing = { cwd: root, script: { failAt: { kind: "script", nth: 2 } } } as const;
		const first = await workflows(["w", "--repo", "repo"], failing);
		expect(first.code).toBe(1);

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(modelCalls(resumed)).toEqual([["Script: two", "anthropic", "claude-opus-5-5", "high"]]);
	});

	it("keeps the fields of a session call over the tables of the resume", async () => {
		await writeFile(join(root, "x.js"), twoTurns('{ as: "worker", provider: "anthropic", model: "claude-haiku-5" }'));
		const first = await workflows(["x.js"], { cwd: root, script: { failAt: { kind: "script", nth: 2 } } });
		expect(first.code).toBe(1);

		await writeUserTable({ worker: { model: "other/o-1", thinking: "low" } });
		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(modelCalls(resumed)).toEqual([["Script: two", "anthropic", "claude-haiku-5", "low"]]);
	});

	it("refuses a bad table at resume before a task starts, and fails a turn on an unknown model", async () => {
		const table = await writeUserTable({ worker: { thinking: "high" } });
		await writeFile(join(root, "x.js"), twoTurns());
		const first = await workflows(["x.js"], { cwd: root, script: { failAt: { kind: "script", nth: 2 } } });
		const id = first.id ?? "";
		expect(first.code).toBe(1);

		await writeUserTable({ worker: { model: "nope" } });
		const bad = await workflows(["resume", id], { cwd: root });
		expect([bad.code, bad.stdout, bad.stderr]).toEqual([
			1,
			[],
			[`workflows: ${table}: worker.model must be <provider>/<id>`],
		]);
		expect(await rootTasks(id)).toHaveLength(1);

		await writeUserTable({ worker: { model: "anthropic/nope" } });
		const unknown = await workflows(["resume", id], { cwd: root });
		expect([unknown.code, unknown.stderr[0]]).toEqual([1, "failed x: Unknown model: anthropic/nope"]);

		await writeUserTable({ worker: { thinking: "high" } });
		const fixed = await workflows(["resume", id], { cwd: root });
		expect([fixed.code, fixed.stdout.at(-1)]).toEqual([0, "Reply to one, Reply to two"]);
	});

	it("keeps the table of the saved run of from in a restarted child run", async () => {
		const folder = join(root, ".workflows");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await writeFile(join(folder, "agents.json"), JSON.stringify({ worker: { thinking: "high" } }));
		await writeFile(join(folder, "scripts", "child.js"), twoTurns());
		const saved = await workflows(["child"], { cwd: root });
		expect(saved.code).toBe(0);

		await writeFile(join(folder, "agents.json"), JSON.stringify({ worker: { thinking: "low" } }));
		await writeFile(
			join(folder, "scripts", "parent.js"),
			`return await run("child", { from: ${JSON.stringify(saved.id)} })`,
		);
		const first = await workflows(["parent"], { cwd: root, script: { failAt: { kind: "script", nth: 2 } } });
		const id = first.id ?? "";
		expect([first.code, modelCalls(first)]).toEqual([1, [["Script: one", "anthropic", "claude-opus-5-5", "high"]]]);

		await writeFile(join(folder, "agents.json"), JSON.stringify({ worker: { thinking: "minimal" } }));
		const resumed = await workflows(["resume", id], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(modelCalls(resumed)).toEqual([["Script: two", "anthropic", "claude-opus-5-5", "high"]]);
	});

	it("gives the run layer of --agents to its child runs, above the tables, also on resume", async () => {
		const folder = join(root, ".workflows");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await writeFile(join(folder, "agents.json"), JSON.stringify({ "*": { thinking: "low" } }));
		await writeFile(join(folder, "scripts", "child.js"), 'return await agent("Script: child")');
		await writeFile(
			join(root, "x.js"),
			'await agent("Script: one")\nawait input("Go?")\nreturn [await agent("Script: two"), await run("child")].join(", ")',
		);
		const first = await workflows(["x.js", "--agents", "*=:high"], { cwd: root });
		const id = first.id ?? "";
		expect([first.code, first.model.calls.map(({ thinking }) => thinking)]).toEqual([3, ["high"]]);

		await writeFile(join(folder, "agents.json"), JSON.stringify({ "*": { thinking: "minimal" } }));
		const resumed = await workflows(["resume", id, "--answer", "go"], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to two, Reply to child"]);
		expect(resumed.model.calls.map(({ prompt, thinking }) => [prompt, thinking])).toEqual([
			["Script: two", "high"],
			["Script: child", "high"],
		]);
	});

	it("rejects bad scripts and arguments", async () => {
		for (const [code, name] of [
			["Date.now()", "Date.now"],
			["new Date()", "Date"],
			["Math.random()", "Math.random"],
			["globalThis.Date.now()", "Date.now"],
			["new globalThis.Date()", "Date"],
			["globalThis.Math.random()", "Math.random"],
			["globalThis.globalThis.Date.now()", "Date.now"],
		]) {
			await writeFile(join(root, "clock.js"), `return [globalThis.Math.max(1, 2), Math.max(1, 2), ${code}]`);
			const clock = await workflows(["clock.js"], { cwd: root });
			expect([clock.code, clock.stderr[0]], code).toEqual([
				1,
				`failed clock: ${name} is not available in workflow scripts`,
			]);
		}

		await writeFile(join(root, "bypass.js"), 'return typeof Function("return Date")().now()');
		const bypass = await workflows(["bypass.js"], { cwd: root });
		expect([bypass.code, bypass.stdout.at(-1)], "a known limit of the lockdown; update docs/spec.md").toEqual([
			0,
			"number",
		]);

		await writeFile(join(root, "global.js"), "return typeof __global");
		const global = await workflows(["global.js"], { cwd: root });
		expect([global.code, global.stdout.at(-1)]).toEqual([0, "undefined"]);

		await writeFile(join(root, "x.js"), 'await tools.read({ path: "x" })');
		const tools = await workflows(["x.js"], { cwd: root });
		expect([tools.code, tools.stderr[0]]).toEqual([1, expect.stringContaining("failed x: tools.read does not exist")]);

		await writeFile(join(root, "ok.js"), "const ok = 1; return ok");
		await writeFile(join(root, "status.js"), 'return { status: "toString" }');
		await writeFile(
			join(root, "pos.js"),
			'export const meta = { args: { toString: { type: "string", positional: true } } };\nreturn args.toString',
		);

		const cases: [string[], string, number][] = [
			[["ok.js"], "1", 0],
			[["status.js"], '{"status":"toString"}', 1],
			[["pos.js", "hello"], "hello", 0],
			[["ok.js", "--word", "x"], "workflows: Unknown option '--word'", 2],
			[["nope"], "workflows: unknown command nope", 2],
			[["toString"], "workflows: unknown command toString", 2],
			[["missing.js"], `workflows: cannot read workflow ${join(root, "missing.js")}`, 1],
			[["-"], "workflows: missing workflow script on stdin", 2],
		];

		for (const [argv, error, code] of cases) {
			const run = await workflows(argv, { cwd: root });
			expect([run.code, run.stderr[0] ?? run.stdout.at(-1)], argv.join(" ")).toEqual([
				code,
				expect.stringContaining(error),
			]);
		}
	});

	it("fails a call with bad arguments at the deepest wrong value", async () => {
		for (const [code, error] of [
			['sh(["git", 1])', "sh got bad arguments: /0/1 must be string"],
			["ok(1)", "ok got bad arguments: /0 must be string"],
			["input(1)", "input got bad arguments: /0 must be string"],
			['sh("true", { settle: "yes" })', "sh got bad arguments: /1 must be boolean"],
			['agent("Script: one", { settle: "yes" })', "ask got bad arguments: /3 must be boolean"],
			['session({ key: 1 }).ask("Script: one")', "session got bad arguments: /0/key must be string"],
		]) {
			await writeFile(join(root, "bad.js"), `await ${code}`);
			const run = await workflows(["bad.js"], { cwd: root });
			expect([run.code, run.stderr[0]], code).toEqual([1, `failed bad: ${error}`]);
		}
	});

	it("finds a project script before a package script of the same name", async () => {
		const repo = join(root, "repo");
		await repository(repo);
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "ship.js"), 'return "project ship"');
		await writeFile(join(scripts, "tweak.js"), 'return "project tweak"');

		const ship = await workflows(["ship"], { cwd: repo });
		const tweak = await workflows(["tweak"], { cwd: repo });
		const outside = await workflows(["tweak"], { cwd: root });
		expect([ship.code, ship.stdout.at(-1)]).toEqual([0, "project ship"]);
		expect([tweak.code, tweak.stdout.at(-1)]).toEqual([0, "project tweak"]);
		expect([outside.code, outside.stderr[0]]).toEqual([2, "workflows: unknown command tweak"]);
	});

	it("lists the workflows and prints the usage of one from its meta", async () => {
		await writeFile(
			join(root, "count.js"),
			`// Not the description.\nexport const meta = { description: "Count words.", args: { path: { type: "string", positional: true, required: true }, depth: { type: "number", default: 2 }, all: { type: "boolean" } } }\nreturn args`,
		);
		const scripts = join(root, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "plain.js"), "// Not the description.\nreturn 1");
		const listed = await workflows([], { cwd: root });
		expect(listed.code).toBe(0);
		expect(listed.stdout).toEqual([
			"campaign: Split a goal into parts and ship each one as a commit on one branch.",
			"fix: Fix a work item on the judge's findings in one implement turn, squash it into one commit, and judge it again.",
			"implement: Implement a plan in the current directory, and commit the change.",
			"judge: Judge a change (the current branch, a PR, a ref or a range) against its intent with the fixed rubric.",
			"land: Land a change (a branch, a PR number or a run ID) on main: rebase its branch onto main when it is behind, push its branch, wait for its CI, fast-forward main, push main, and sweep the branch.",
			"rpi: Research, plan and implement one work item, and commit it on a new branch.",
			"ship: Ship one work item onto a new branch: research and plan (not with direct), implement, review rounds, one squashed commit, and judge (not with judge false).",
			"thermoloop: Review a change (the current branch, a PR, a ref or a range), and fix it in rounds until the reviewer answers SHIP.",
			"plain",
		]);
		const plain = await workflows(["plain", "--help"], { cwd: root });
		expect(plain.stdout).toEqual([
			"usage: workflows plain [--prompts <folder>] [--agents <name>=<provider/id>:<thinking>,...] [--serves <label>, such as item:<id>] [--background] [--json]",
		]);

		const ship = await workflows(["ship", "--help"], { cwd: root });
		expect([ship.code, ship.stdout[0]]).toEqual([
			0,
			"usage: workflows ship [--rounds <n>] [--direct] [--judge] [--repo <repository>, none when --serves item:<id> gives it] [--base <branch>] [--branch <name>] [--prompts <folder>] [--agents <name>=<provider/id>:<thinking>,...] [--serves <label>, such as item:<id>] [<item.md> | <text>] [--background] [--json]",
		]);
		const own = await workflows(["count.js", "--help"], { cwd: root });
		expect(own.stdout).toEqual([
			"usage: workflows count [--depth <n>] [--all] [--prompts <folder>] [--agents <name>=<provider/id>:<thinking>,...] [--serves <label>, such as item:<id>] <path> [--background] [--json]",
			"Count words.",
		]);

		const run = await workflows(["count.js", "--all", "--", "-p"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, '{"path":"-p","depth":2,"all":true}']);
		const flag = await workflows(["count.js", "--path", "src"], { cwd: root });
		expect(flag.stdout.at(-1)).toBe('{"path":"src","depth":2,"all":false}');
	});

	it("leaves out an optional text argument without a value and without stdin or with a blank stdin", async () => {
		await writeFile(
			join(root, "note.js"),
			`export const meta = { args: { note: { type: "text" } } }\nreturn "note" in args`,
		);
		const run = await workflows(["note.js"], { cwd: root });
		expect([run.code, run.stderr, run.stdout.at(-1)]).toEqual([0, [], "false"]);
		const blank = await workflows(["note.js"], { cwd: root, stdin: " \n" });
		expect([blank.code, blank.stderr, blank.stdout.at(-1)]).toEqual([0, [], "false"]);

		await writeFile(
			join(root, "need.js"),
			`export const meta = { args: { note: { type: "text", required: true } } }\nreturn args.note`,
		);
		const required = await workflows(["need.js"], { cwd: root, stdin: "" });
		expect([required.code, required.stderr]).toEqual([1, ["workflows: the note is empty"]]);
	});

	it("reads a text argument with no whitespace that ends in .md as a file, and any other argument as text", async () => {
		await writeFile(
			join(root, "note.js"),
			`export const meta = { args: { note: { type: "text", positional: true, required: true } } }\nreturn args.note`,
		);
		await mkdir(join(root, "items"));
		await writeFile(join(root, "plan.md"), "the plan");
		await writeFile(join(root, "items", "plan.md"), "the item plan");

		const cases: [string[], string, string | undefined][] = [
			[["plan.md"], "the plan", join(root, "plan.md")],
			[["./items/plan.md"], "the item plan", join(root, "items", "plan.md")],
			[["fix the login bug"], "fix the login bug", undefined],
			[["edit plan.md"], "edit plan.md", undefined],
			[["Add a line second to SECOND.md"], "Add a line second to SECOND.md", undefined],
			[["--note", "edit plan.md"], "edit plan.md", undefined],
		];

		for (const [argv, note, item] of cases) {
			const run = await workflows(["note.js", ...argv], { cwd: root });
			expect([run.code, run.stderr, run.stdout.at(-1)], argv.join(" ")).toEqual([0, [], note]);
			const shown = await workflows(["show", run.id ?? "", "--json"], { cwd: root });
			expect(JSON.parse(shown.stdout[0] ?? "").item, argv.join(" ")).toBe(item);
		}

		const missing = await workflows(["note.js", "plna.md"], { cwd: root });

		expect([missing.code, missing.stderr]).toEqual([
			1,
			[`workflows: cannot read note ${join(root, "plna.md")}: give text with no space that ends in .md on stdin`],
		]);
	});

	it("rejects bad arguments with the usage of the workflow", async () => {
		await writeFile(
			join(root, "x.js"),
			`export const meta = { args: { path: { type: "string", positional: true, required: true }, depth: { type: "number" } } }\nreturn args`,
		);

		const usage =
			"usage: workflows x [--depth <n>] [--prompts <folder>] [--agents <name>=<provider/id>:<thinking>,...] [--serves <label>, such as item:<id>] <path> [--background] [--json]";

		const cases: [string[], string][] = [
			[["x.js", "--depth", "two", "src"], "workflows: --depth must be a positive integer"],
			[["x.js"], "workflows: missing path"],
			[["x.js", "--path", "a", "b"], "workflows: give the path once"],
			[["x.js", "--agents", "x", "src"], "workflows: --agents 'x' must be <name>=<provider>/<id>:<thinking>"],
			[["x.js", "--agents", "=:high", "src"], "workflows: --agents '=:high' must be <name>=<provider>/<id>:<thinking>"],
			[["x.js", "--agents", "j=opus", "src"], "workflows: --agents 'j=opus' has a model that is not <provider>/<id>"],
			[["x.js", "--agents", "j=:", "src"], "workflows: --agents 'j=:' must be <name>=<provider>/<id>:<thinking>"],
			[["x.js", "--agents", "j=:high,j=:low", "src"], "workflows: --agents 'j=:low' gives j again"],
		];

		for (const [argv, error] of cases) {
			const run = await workflows(argv, { cwd: root });
			expect([run.code, run.stderr], argv.join(" ")).toEqual([2, [error, usage]]);
		}

		await writeFile(join(root, "bad.js"), `export const meta = { args: { n: { type: "integer" } } }\nreturn 1`);
		const bad = await workflows(["bad.js"], { cwd: root });
		expect([bad.code, bad.stderr[0]]).toEqual([
			1,
			"workflows: bad: meta.args.n.type is not string, number, boolean or text",
		]);

		for (const [meta, problem] of [
			['{ args: { background: { type: "boolean" } } }', "meta.args.background is a reserved name"],
			["{ exit: { failed: 3 } }", "meta.exit.failed is 3, which the command reserves"],
			["{ exit: { failed: 256 } }", "meta.exit.failed is 256, not an exit code from 0 to 255"],
		]) {
			await writeFile(join(root, "reserved.js"), `export const meta = ${meta}\nreturn 1`);
			const reserved = await workflows(["reserved.js"], { cwd: root });
			expect([reserved.code, reserved.stderr[0]], meta).toEqual([1, `workflows: reserved: ${problem}`]);
		}

		await writeFile(join(root, "described.js"), `export const meta = { description: 1 }\nreturn 1`);
		const described = await workflows(["described.js"], { cwd: root });
		expect([described.code, described.stderr[0]]).toEqual([
			1,
			"workflows: described: meta.description is not a string",
		]);
	});

	it("checks the prompts of a workflow without a run, and passes any role name", async () => {
		await writeFile(join(root, "missing.js"), 'return await agent(prompts.nothing(), { as: "planner" })');
		await writeFile(join(root, "profile.js"), 'return await session("nobody").ask(prompts.plan())');
		await writeFile(join(root, "inherited.js"), "return prompts.toString()");

		const ship = await workflows(["check", "ship"], { cwd: root });
		const missing = await workflows(["check", "missing.js"], { cwd: root });
		const profile = await workflows(["check", "profile.js"], { cwd: root });
		const inherited = await workflows(["check", "inherited.js"], { cwd: root });
		const started = await workflows(["missing.js"], { cwd: root });
		expect([ship.code, ship.stdout]).toEqual([0, ["ok ship"]]);
		expect([missing.code, missing.stderr]).toEqual([
			1,
			["workflows: missing uses prompts.nothing, which has no template"],
		]);
		expect([profile.code, profile.stdout]).toEqual([0, ["ok profile"]]);
		expect([inherited.code, inherited.stderr]).toEqual([
			1,
			["workflows: inherited uses prompts.toString, which has no template"],
		]);
		expect([started.code, started.stdout]).toEqual([1, []]);
		expect(existsSync(join(root, "state", "workflows", "runs"))).toBe(false);
	});
});

describe("todo calls", () => {
	it("keep each todo once in the list of the run after a host stop and a resume", async () => {
		await writeFile(
			join(root, "x.js"),
			`const one = await todo.add("one")
await todo.add("two")
await todo.set(one.id, "doing")
await sh("./gate.sh g")
await todo.set(2, "done", "two, done")
await todo.add("three")
return await todo.list()`,
		);
		const first = await stopped(["x.js"], { gate: "g" });
		expect(first.code).toBe(130);
		expect(await startList(first.id)).toEqual({
			todos: [
				{ id: 1, text: "one", state: "doing" },
				{ id: 2, text: "two", state: "open" },
			],
		});

		const resumed = await workflows(["resume", first.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);

		const todos = [
			{ id: 1, text: "one", state: "doing" },
			{ id: 2, text: "two, done", state: "done" },
			{ id: 3, text: "three", state: "open" },
		];

		expect(JSON.parse(resumed.stdout.at(-1) ?? "")).toEqual(todos);
		expect(await startList(first.id)).toEqual({ todos });
	});

	it("change the list of the first task of the run in a new task after a failure", async () => {
		await writeFile(
			join(root, "x.js"),
			'await todo.add("one")\nawait todo.add("two")\nawait sh("test -f fixed")\nawait todo.set(1, "done")\nreturn await todo.list()',
		);
		const failed = await workflows(["x.js"], { cwd: root });
		expect(failed.code).toBe(1);

		await writeFile(join(root, "fixed"), "");
		const resumed = await workflows(["resume", failed.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(await rootTasks(failed.id ?? "")).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "completed" },
		]);

		const todos = [
			{ id: 1, text: "one", state: "done" },
			{ id: 2, text: "two", state: "open" },
		];

		expect(JSON.parse(resumed.stdout.at(-1) ?? "")).toEqual(todos);
		expect(await startList(failed.id)).toEqual({ todos });

		const shown = await workflows(["show", failed.id ?? "", "--json"], { cwd: root });
		expect(JSON.parse(shown.stdout[0] ?? "").todos).toEqual(todos);
	});

	it("give a child run the driver of its caller's current task, also in a new child task", async () => {
		await writeFile(join(root, "parent.js"), 'return await run("child")');
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'await sh("test -f fixed")\nreturn "child"');
		process.env.HARNESS_HOST = "main";
		process.env.PI_SESSION_ID = "1";
		const failed = await workflows(["parent.js"], { cwd: root });
		expect(failed.code).toBe(1);
		const id = failed.id ?? "";
		const drivers = async () => (await inputsOf(id)).map(({ runId, driver }) => [runId === id, driver]);
		expect(await drivers()).toEqual([
			[true, "1"],
			[false, "1"],
		]);

		delete process.env.HARNESS_HOST;
		delete process.env.PI_SESSION_ID;
		await writeFile(join(root, "fixed"), "");
		const resumed = await workflows(["resume", id], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(await drivers()).toEqual([
			[true, "1"],
			[false, "1"],
			[true, undefined],
			[false, undefined],
		]);
	});

	it("keep the list of a child run apart from the list of its caller, also in a new child task", async () => {
		await writeFile(
			join(root, "parent.js"),
			'await todo.add("parent")\nconst child = await run("child")\nreturn { child, parent: await todo.list() }',
		);
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "scripts", "child.js"),
			'await todo.add("child")\nawait sh("test -f fixed")\nawait todo.set(1, "done")\nreturn await todo.list()',
		);
		const failed = await workflows(["parent.js"], { cwd: root });
		expect(failed.code).toBe(1);

		await writeFile(join(root, "fixed"), "");
		const resumed = await workflows(["resume", failed.id ?? ""], { cwd: root });
		expect(resumed.code).toBe(0);
		expect((await childTasks(failed.id ?? "")).map((task) => task.outcome)).toEqual(["failed", "completed"]);
		const parent = [{ id: 1, text: "parent", state: "open" }];
		expect(JSON.parse(resumed.stdout.at(-1) ?? "")).toEqual({
			child: [{ id: 1, text: "child", state: "done" }],
			parent,
		});
		expect(await startList(failed.id)).toEqual({ todos: parent });

		const shown = JSON.parse((await workflows(["show", failed.id ?? "", "--json"], { cwd: root })).stdout[0] ?? "");
		expect(shown.todos).toEqual(parent);
		expect(shown.calls.find((call: { kind: string }) => call.kind === "run").child.todos).toEqual([
			{ id: 1, text: "child", state: "done" },
		]);
	});

	it("give the list of the run and of each child run in show --json", async () => {
		await writeFile(
			join(root, "parent.js"),
			'await todo.add("one")\nawait todo.add("two")\nawait todo.set(2, "done")\nawait run("child")\nawait run("empty")\nreturn 0',
		);
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "scripts", "child.js"),
			'await todo.add("child")\nawait todo.set(1, "doing")\nawait run("grandchild")\nreturn 0',
		);
		await writeFile(join(root, ".workflows", "scripts", "grandchild.js"), 'await todo.add("grandchild")\nreturn 0');
		await writeFile(join(root, ".workflows", "scripts", "empty.js"), "return 0");
		const run = await workflows(["parent.js"], { cwd: root });
		expect(run.code).toBe(0);

		const shown = await workflows(["show", run.id ?? "", "--json"], { cwd: root });

		type Call = { kind: string; child?: { todos: unknown; calls: Call[] } };

		const { todos, calls } = JSON.parse(shown.stdout[0] ?? "");
		expect(todos).toEqual([
			{ id: 1, text: "one", state: "open" },
			{ id: 2, text: "two", state: "done" },
		]);
		const runs = calls.filter((call: Call) => call.kind === "run");
		expect(runs.map((call: Call) => call.child?.todos)).toEqual([[{ id: 1, text: "child", state: "doing" }], []]);
		const grandchild = runs[0].child.calls.find((call: Call) => call.kind === "run");
		expect(grandchild.child.todos).toEqual([{ id: 1, text: "grandchild", state: "open" }]);

		const all = (list: Call[]): Call[] => list.flatMap((call) => [call, ...all(call.child?.calls ?? [])]);

		expect(all(calls).filter((call) => call.child !== undefined)).toEqual([runs[0], grandchild, runs[1]]);
	});

	it("fail with the errors of harness and of bad arguments", async () => {
		for (const [code, error] of [
			['todo.add("")', "The text of a todo is empty"],
			['todo.set(99, "done")', "Unknown todo: 99"],
			['todo.set(1, "finished")', "todo got bad arguments: /1 must be equal to one of the allowed values"],
			['todo.set(0, "done")', "todo got bad arguments: /0 must be >= 1"],
			['todo.set(1, "done", 2)', "todo got bad arguments: /2 must be string"],
			["todo.add(1)", "todo got bad arguments: /0 must be string"],
		]) {
			await writeFile(join(root, "bad.js"), `await ${code}`);
			const run = await workflows(["bad.js"], { cwd: root });
			expect([run.code, run.stderr[0]], code).toEqual([1, `failed bad: ${error}`]);
		}
	});

	it("show their actions in show of a run without steps", async () => {
		await writeFile(
			join(root, "x.js"),
			'await todo.add("one")\nawait todo.add("a long\\ntext " + "word ".repeat(30))\nawait todo.set(1, "done")\nreturn (await todo.list()).length',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "2"]);

		const shown = await workflows(["show", run.id ?? ""], { cwd: root });
		expect(shown.stdout.slice(1).map(untimed)).toEqual([
			"  ✓ todo add one",
			`  ✓ todo add a long text ${"word ".repeat(12)}word`,
			"  ✓ todo set 1 done",
			"  ✓ todo list",
			"2",
		]);
	});
});

describe("branchOf", () => {
	it("names a branch from the type and the words of a commit subject", () => {
		expect(branchOf("feat(pi)!: Show the Runs, in Pi")).toBe("feat/show-the-runs-in-pi");
		expect(branchOf("Fix the README typo")).toBe("fix-the-readme-typo");
		expect(branchOf(`fix: ${"word ".repeat(20)}`)).toBe(`fix/${Array(9).fill("word").join("-")}`);
		expect(branchOf("docs: ...")).toBe("");
	});
});

describe("renameBranch", () => {
	it("gives a detached HEAD, and a name that Git refuses, as their own kinds", async () => {
		const repo = join(root, "repo");
		const start = await repository(repo);
		const signal = new AbortController().signal;
		git(repo, "branch", "feat");
		git(repo, "checkout", "-q", "-b", "wf/1");
		expect(await renameBranch(repo, "wf/1", "feat/x", signal)).toEqual({ kind: "refused", name: "feat/x" });
		git(repo, "checkout", "-q", "--detach", start);
		expect(await renameBranch(repo, "wf/1", "fix/y", signal)).toEqual({ kind: "detached" });
	});
});

describe("readMeta", () => {
	it("reads a meta while the timers of a busy thread are late", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const read = readMeta('export const meta = { description: "Count words." }\nreturn 1', "x");
		// This fires every timer of the read at once, as a thread that was busy for a minute fires them late.
		vi.advanceTimersByTime(60_000);
		vi.useRealTimers();

		expect(await read).toEqual({ description: "Count words.", args: {}, placement: "here", exit: {} });
	});

	it("stops a meta that computes without end", async () => {
		await writeFile(join(root, "x.js"), "export const meta = { description: (() => { for (;;) {} })() }\nreturn 1");
		const run = await workflows(["x.js"], { cwd: root });

		expect([run.code, run.stderr]).toEqual([
			1,
			["workflows: x: meta: Execution exceeded its interrupt budget of 1000"],
		]);
	});
});
