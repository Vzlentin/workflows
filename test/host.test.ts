import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	copyFile,
	cp,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Cursor, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AnswerListener } from "@vzlentin/harness/answers";
import { type Client, request } from "@vzlentin/harness/client";
import { addHost } from "@vzlentin/harness/hosts";
import type { Delivery, TaskInfo } from "@vzlentin/harness/protocol";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { LISTED } from "../src/cli/commands/list.ts";
import { SHOWN, SHOWN_AGENTS } from "../src/cli/commands/show.ts";
import { CtrlC } from "../src/cli/follow.ts";
import { checkVersion, Refused } from "../src/cli/host.ts";
import { programStatus } from "../src/cli/terminal/redraw.ts";
import { CLI_COMMAND } from "../src/command.ts";
import { newRunId } from "../src/launch/input.ts";
import { SessionsDoc } from "../src/run/sessions.ts";
import { TASK } from "../src/run/version.ts";
import { OUTCOME, OUTPUT_BYTES } from "../src/tool.ts";
import { failEnd } from "./failing-end-entry.ts";
import {
	conversationOf,
	detached,
	escAgent,
	FakeModel,
	hostModel,
	inputsOf,
	nextResult,
	PASSING_JUDGE,
	piSettings,
	postedResults,
	repository,
	rootTasks,
	runsOf,
	sandbox,
	saveAs,
	setEntries,
	startHost,
	storeOf,
	tellAgent,
	untimed,
	workflows,
	logLine,
	mainSocket,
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
	await writeFile(join(root, "gated.js"), 'await sh("./gate.sh g")\nreturn "done"');
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** Waits until the gate `name` in the sandbox is reached. */
async function reached(name: string): Promise<void> {
	while (!existsSync(join(root, `${name}.reached`))) await new Promise((resolve) => setTimeout(resolve, 10));
}

/** A copy of the store of the `main` host, made while no host runs, as a command read it at this time. */
async function copyStore(): Promise<string> {
	const copy = join(root, "before.sqlite");

	for (const suffix of ["", "-wal", "-shm"]) {
		if (existsSync(storeOf() + suffix)) await copyFile(storeOf() + suffix, copy + suffix);
	}

	return copy;
}

/**
 * `command`, whose first read-only open of the store of the `main` host opens `copy`: the command reads the store
 * as it was earlier, and its later reads see the store as it is.
 */
async function readingFrom<T>(copy: string, command: () => Promise<T>): Promise<T> {
	const sqlite = process.getBuiltinModule("node:sqlite");
	const original = sqlite.DatabaseSync;
	let redirected = false;

	sqlite.DatabaseSync = class extends original {
		constructor(path: string, options?: ConstructorParameters<typeof original>[1]) {
			const earlier = !redirected && path === storeOf() && options?.readOnly === true;

			if (earlier) redirected = true;
			super(earlier ? copy : path, options);
		}
	};

	try {
		return await command();
	} finally {
		sqlite.DatabaseSync = original;
	}
}

/**
 * Starts `script`, and detaches once its gate `g` is reached. The host keeps running the run. `progress` is what the
 * run prints on stderr before it detaches.
 */
async function detachedRun(script = "gated.js", progress: string[] = []) {
	const interrupt = new AbortController();
	const pending = workflows([script], { cwd: root, interrupt, keepHost: true });
	await reached("g");
	interrupt.abort();
	const run = await pending;
	expect([run.code, run.stderr]).toEqual([130, [...progress, detached(run.id)]]);

	if (run.host === undefined) throw new Error("no host");

	return { id: run.id ?? "", host: run.host };
}

const CHILD = Type.Object({
	key: Type.String(),
	closed: Type.Boolean(),
	root: Type.String(),
	parent: Type.Union([Type.String(), Type.Null()]),
	depth: Type.Number(),
});

/** The library state of each child conversation in the `main` store, by key: whether it is closed. */
async function children(): Promise<Record<string, boolean>> {
	return Object.fromEntries(Object.entries(await childDocs()).map(([key, { closed }]) => [key, closed]));
}

/** The library state of each child conversation in the `main` store, by key: its tree, its depth, and whether it is closed. */
async function childDocs(): Promise<Record<string, Static<typeof CHILD>>> {
	const storage = await openNodeSqliteStorage(storeOf());

	try {
		const found: Record<string, Static<typeof CHILD>> = {};
		let cursor: Cursor | undefined;

		do {
			const page = await storage.scanConversations({}, 256, cursor, BACKGROUND_CONTEXT);

			for (const { id } of page.items) {
				const scope = { kind: "conversation" as const, conversationId: id };
				const record = await storage.findDocument({ kind: "pi-subagent.child", scope }, "current", BACKGROUND_CONTEXT);
				const stored = record && (await storage.document(record.id, "current", BACKGROUND_CONTEXT));
				const value = stored?.value;

				if (Value.Check(CHILD, value) && value.key !== "") found[value.key] = value;
			}

			cursor = page.next;
		} while (cursor !== undefined);

		return found;
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

const SESSIONS = Type.Object({ sessions: Type.Array(Type.Object({ label: Type.Optional(Type.String()) })) });

/** The records of the `workflows.sessions` document of the root run `id` in the `main` store. */
async function sessions(id: string): Promise<Static<typeof SESSIONS>["sessions"]> {
	const storage = await openNodeSqliteStorage(storeOf());

	try {
		const address = { kind: SessionsDoc.definition.kind, scope: { kind: "session" as const }, key: id };
		const record = await storage.findDocument(address, "current", BACKGROUND_CONTEXT);
		const stored = record && (await storage.document(record.id, "current", BACKGROUND_CONTEXT));
		const value = stored?.value;

		if (!Value.Check(SESSIONS, value)) throw new Error(`no sessions document for ${id}`);

		return value.sessions;
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

/** Removes the `label` of each session record of the root run `id`, as a record that an earlier version saved. */
async function unlabelSessions(id: string): Promise<void> {
	const models = new FakeModel({ interrupt: new AbortController() }).models;
	const storage = await openNodeSqliteStorage(storeOf());
	const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);

	try {
		const conversation = await harness.root(BACKGROUND_CONTEXT);
		await conversation.commit(async (tx) => {
			for (const record of (await tx.doc(SessionsDoc, id, null)).sessions) delete record.label;
		}, BACKGROUND_CONTEXT);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

/**
 * The path of an entry that gives the task `workflows.run` at `version`, as an older workflows. Its phase creates the
 * file `old-ran` and waits until the task is aborted.
 */
async function oldWorkflows(version: number): Promise<string> {
	const pkg = join(root, "old-workflows");
	await mkdir(pkg, { recursive: true });
	await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "old-workflows", type: "module" }));
	await writeFile(
		join(pkg, "index.ts"),
		`import { writeFileSync } from "node:fs";
export default function ({ durable }) {
	const task = durable.defineTask({
		name: "workflows.run",
		version: ${version},
		initial: () => ({ phase: "run" }),
		phases: {
			run: (_task, runtime, context) => {
				writeFileSync(${JSON.stringify(join(root, "old-ran"))}, "");
				return runtime.sleepUntil(runtime.now() + 3600000, { phase: "run" }, context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
	return { extensions: [], tasks: [task], close: async () => {} };
}
`,
	);

	return join(pkg, "index.ts");
}

/**
 * Starts the run `x` in a host of the earlier version of the workflows task, which runs it, and gives its run ID and
 * that host. The entry of this workflows is set again. The key number of the task is not the count of the run's tasks.
 */
async function oldRun() {
	await setEntries({ workflows: await oldWorkflows(TASK.version - 1) });
	const id = newRunId();
	await mkdir(join(runsOf(root), id), { recursive: true });
	await writeFile(join(runsOf(root), id, "project"), "main\n");
	const host = await startHost();

	try {
		const input = { runId: id, name: "x", args: {}, meta: { args: {}, exit: {} } };
		await request({ type: "start", kind: TASK.name, input, key: `wf:${id}#2` }, { start: false });
	} catch (error) {
		await host.close();
		throw error;
	} finally {
		await setEntries();
	}

	return { id, host };
}

/** Starts the run `x` as `oldRun` does, and closes its host, which leaves its task pending, and gives its run ID. */
async function pendingOldRun(): Promise<string> {
	const { id, host } = await oldRun();
	await host.close();

	return id;
}

const REPO = fileURLToPath(new URL("..", import.meta.url));

// The evidence of the scripted lesson: the script writes the ID of the run that made it.
const EVIDENCE = /^run:\d{8}T\d{6}-[0-9a-f]{8} #1$/;

/**
 * The path of the entry of a copy of this workflows whose harness has pi-durable 0.0.1. The copy of `src/` is not a
 * symlink, so its imports resolve from the copy, and the other packages come from the repo's `node_modules`.
 */
async function otherDurableEntry(): Promise<string> {
	const fake = join(root, "fake");
	const harness = join(fake, "node_modules", "@vzlentin", "harness");
	const durable = join(harness, "node_modules", "@earendil-works", "pi-durable");
	await cp(join(REPO, "src"), join(fake, "src"), { recursive: true });
	await copyFile(join(REPO, "package.json"), join(fake, "package.json"));
	await symlink(join(REPO, "workflows"), join(fake, "workflows"));
	await mkdir(durable, { recursive: true });
	await copyFile(join(REPO, "node_modules/@vzlentin/harness/package.json"), join(harness, "package.json"));
	await symlink(join(REPO, "node_modules/@vzlentin/harness/dist"), join(harness, "dist"));
	await writeFile(
		join(durable, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-durable", version: "0.0.1" }),
	);
	await symlink(join(REPO, "node_modules"), join(root, "node_modules"));

	return join(fake, "src", "entry.ts");
}

/** The line of a command that a host of the version `version` of the workflows task refused. */
const refused = (version: number) =>
	`workflows: This host has version ${version} of workflows.run, not ${TASK.version} (the harness host at ${mainSocket()}, pid ${process.pid})`;

/** The words of a skew procedure, which no refusal gives. */
const SKEW_PROCEDURE = /kill|stop the host|stop it/;

describe("runs in the harness host", () => {
	it("goes on in the host after Ctrl+C, and resume follows the same task from the start of its execution", async () => {
		await writeFile(join(root, "phased.js"), 'phase("gate")\nlog("waits")\nawait sh("./gate.sh g")\nreturn "done"');
		const interrupt = new AbortController();
		const pending = workflows(["phased.js"], { cwd: root, interrupt, keepHost: true });
		await reached("g");
		interrupt.abort();
		const first = await pending;
		const { host } = first;

		if (host === undefined) throw new Error("no host");
		const id = first.id ?? "";
		expect([first.code, first.stderr]).toEqual([130, ["gate", "  waits", detached(id)]]);
		expect(first.status).toEqual([programStatus("working", "gate"), programStatus("idle", detached(id))]);

		try {
			const resumed = workflows(["resume", id], { cwd: root, host });
			await new Promise((resolve) => setTimeout(resolve, 100));
			await writeFile(join(root, "g.open"), "");
			const outcome = await resumed;
			expect([outcome.code, outcome.stdout, outcome.stderr]).toEqual([0, [`run ${id}`, "done"], ["gate", "  waits"]]);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "completed" }]);
	});

	it("aborts the run on a second Ctrl+C in the window, and a resume continues it", async () => {
		const ctrlC = new CtrlC(() => {});
		const pending = workflows(["gated.js", "--json"], { cwd: root, ctrlC, stopWindowMs: 5000 });
		await reached("g");
		ctrlC.press();
		setTimeout(() => ctrlC.press(), 50);
		const run = await pending;
		expect([run.code, run.stdout.at(-1)]).toEqual([130, JSON.stringify({ runId: run.id, state: "aborted" })]);
		expect(Value.Check(OUTCOME, JSON.parse(run.stdout.at(-1) ?? "null"))).toBe(true);
		expect(run.status).toEqual([]);
		const id = run.id ?? "";
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);

		await writeFile(join(root, "g.open"), "");
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, "done"]]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "aborted" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("aborts the run on a second Ctrl+C that comes before the command waits for it", async () => {
		const ctrlC = new CtrlC(() => {});
		const pending = workflows(["gated.js"], { cwd: root, ctrlC });
		await reached("g");
		ctrlC.press();
		ctrlC.press();
		const run = await pending;
		expect([run.code, run.stderr]).toEqual([
			130,
			[detached(run.id), `aborted gated; continue with: workflows resume ${run.id}`],
		]);
		expect(run.status).toEqual([
			programStatus("idle", detached(run.id)),
			programStatus("error", `aborted gated; continue with: workflows resume ${run.id}`),
		]);
		expect([run.exits, await rootTasks(run.id ?? "")]).toEqual([0, [{ status: "terminal", outcome: "aborted" }]]);
	});

	it("reports a run that ends while it waits for a second Ctrl+C", async () => {
		const interrupt = new AbortController();
		const pending = workflows(["gated.js"], { cwd: root, interrupt, stopWindowMs: 5000 });
		await reached("g");
		interrupt.abort();
		await writeFile(join(root, "g.open"), "");
		const run = await pending;
		expect([run.code, run.stdout, run.stderr]).toEqual([0, [`run ${run.id}`, "done"], [detached(run.id)]]);
		expect(run.status).toEqual([programStatus("idle", detached(run.id)), programStatus("done", "done")]);
	});

	it("starts a run in the background, and wait follows it to its outcome", async () => {
		// A Pi session ID is not a conversation of the host, so the run posts nothing.
		process.env.PI_SESSION_ID = randomUUID();
		const started = await workflows(["gated.js", "--background", "--json"], { cwd: root, keepHost: true });
		const { host } = started;

		if (host === undefined) throw new Error("no host");
		const id = started.id ?? "";

		try {
			const line = JSON.stringify({
				runId: id,
				state: "running",
				follow: "started",
				workflow: "gated",
				repository: root,
				posts: false,
			});

			expect([started.code, started.stdout]).toEqual([0, [`run ${id}`, line]]);
			expect(Value.Check(OUTCOME, JSON.parse(line))).toBe(true);
			expect(await rootTasks(id)).toEqual([{ status: expect.stringMatching(/^(pending|running)$/) }]);
			const resumed = await workflows(["resume", id, "--background", "--json"], { cwd: root, host });
			expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, line]]);
			expect(await rootTasks(id)).toHaveLength(1);
			await reached("g");
			await writeFile(join(root, "g.open"), "");
			const waited = await workflows(["wait", id], { cwd: root, host });
			expect([waited.code, waited.stdout]).toEqual([0, [`run ${id}`, "done"]]);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "completed" }]);
		expect(await postedResults()).toEqual([]);
	});

	it("waits for an ended run from the store, without a host and without a new task", async () => {
		await writeFile(join(root, "x.js"), 'await sh("test -f ok")\nreturn "done"');
		const failed = await workflows(["x.js"], { cwd: root });
		const id = failed.id ?? "";
		const lines = [`failed x: sh exited with 1: test -f ok`, `continue with: workflows resume ${id}`];
		const waited = await workflows(["wait", id], { cwd: root, keepHost: true });
		expect([waited.code, waited.stdout, waited.stderr, waited.host]).toEqual([1, [`run ${id}`], lines, undefined]);
		const json = await workflows(["wait", id, "--json"], { cwd: root });
		expect(json.stdout.at(-1)).toEqual(
			JSON.stringify({ runId: id, state: "failed", error: "sh exited with 1: test -f ok" }),
		);
		expect(Value.Check(OUTCOME, JSON.parse(json.stdout.at(-1) ?? "null"))).toBe(true);
		expect(await rootTasks(id)).toHaveLength(1);
		await writeFile(join(root, "ok"), "");
		expect((await workflows(["resume", id], { cwd: root })).code).toBe(0);
		const done = await workflows(["wait", id], { cwd: root, keepHost: true });
		expect([done.code, done.stdout, done.host]).toEqual([0, [`run ${id}`, "done"], undefined]);
		expect(await rootTasks(id)).toHaveLength(2);
	});

	it("detaches a wait on Ctrl+C, and never stops the run", async () => {
		const { id, host } = await detachedRun();

		try {
			let exits = 0;

			const ctrlC = new CtrlC(() => {
				exits++;
			});

			const pending = workflows(["wait", id], { cwd: root, host, ctrlC });
			await new Promise((resolve) => setTimeout(resolve, 100));
			ctrlC.press();
			ctrlC.press();
			const waited = await pending;
			expect([waited.code, waited.stderr, exits]).toEqual([130, [detached(id)], 1]);
			expect(await rootTasks(id)).toEqual([{ status: expect.stringMatching(/^(pending|running)$/) }]);
			await writeFile(join(root, "g.open"), "");
			const done = await workflows(["wait", id], { cwd: root, host });
			expect([done.code, done.stdout]).toEqual([0, [`run ${id}`, "done"]]);
		} finally {
			await host.close();
		}
	});

	it("gives the repository of the worktree of a run that it starts in the background, not the worktree", async () => {
		await repository(join(root, "repo"));
		const repo = await realpath(join(root, "repo"));
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "w.js"), "export const meta = { worktree: true }\nreturn cwd");
		const started = await workflows(["w", "--background", "--json"], { cwd: repo, keepHost: true });
		const { host } = started;

		if (host === undefined) throw new Error("no host");

		try {
			const id = started.id ?? "";
			const outcome: unknown = JSON.parse(started.stdout.at(-1) ?? "null");
			expect(outcome).toEqual({
				runId: id,
				state: "running",
				follow: "started",
				workflow: "w",
				repository: repo,
				posts: false,
			});
			const waited = await workflows(["wait", id], { cwd: repo, host });
			expect(waited.stdout.at(-1)).not.toBe(repo);
		} finally {
			await host.close();
		}
	});

	it("starts no run after a bad usage with --background", async () => {
		const run = await workflows(["gated.js", "--background", "extra"], { cwd: root });
		expect(run.code).toBe(2);
		expect(existsSync(runsOf(root)) ? await readdir(runsOf(root)) : []).toEqual([]);
	});

	it("starts no run after a Ctrl+C before the run starts", async () => {
		const interrupt = new AbortController();
		interrupt.abort();
		const run = await workflows(["gated.js"], { cwd: root, interrupt });
		expect([run.code, run.stdout, run.stderr]).toEqual([130, [], ["workflows: interrupted before the run started"]]);
		expect(existsSync(runsOf(root)) ? await readdir(runsOf(root)) : []).toEqual([]);
		expect(existsSync(join(root, "g.reached"))).toBe(false);
	});

	it("aborts a run with workflows stop, and refuses a run that does not run", async () => {
		const { id, host } = await detachedRun();

		try {
			const stopped = await workflows(["stop", id], { cwd: root, host });
			expect([stopped.code, stopped.stdout, stopped.stderr]).toEqual([
				0,
				[`aborted gated; continue with: workflows resume ${id}`],
				[],
			]);
			const again = await workflows(["stop", id, "--json"], { cwd: root, host });
			expect([again.code, again.stderr]).toEqual([1, [`workflows: run ${id} is not running`]]);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toEqual([`${id} gated aborted gated`]);
		const listedJson = await workflows(["list", "--json"], { cwd: root });
		const rows = JSON.parse(listedJson.stdout[0] ?? "");
		expect(rows).toEqual([
			{
				runId: id,
				workflow: "gated",
				title: "gated",
				state: "aborted",
				startedAt: expect.any(String),
				labels: [],
				repository: null,
				steps: [],
			},
		]);
		expect(Value.Check(Type.Array(LISTED), rows)).toBe(true);
		const shownJson = await workflows(["show", id, "--json"], { cwd: root });
		const shownRun = JSON.parse(shownJson.stdout[0] ?? "");
		expect([shownRun.state, "result" in shownRun]).toEqual(["aborted", false]);
		expect(Value.Check(SHOWN, shownRun)).toBe(true);
		const shown = await workflows(["show", id], { cwd: root });
		expect(shown.stdout).toEqual([
			`run ${id} gated aborted gated`,
			"  ✗ sh ./gate.sh g  cut",
			`aborted gated; continue with: workflows resume ${id}`,
		]);
		const usage = await workflows(["stop"], { cwd: root });
		expect([usage.code, usage.stderr.at(-1)]).toEqual([2, "usage: workflows stop <run-id> [--json]"]);
	});

	it("lists a run whose script result is stopped as done, with the result stopped", async () => {
		await writeFile(join(root, "x.js"), 'return { status: "stopped", report: ["r"] }');
		const run = await workflows(["x.js"], { cwd: root });
		const id = run.id ?? "";
		// The script declares no `meta.exit`, so the status exits 1.
		expect(run.code).toBe(1);
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toEqual([`${id} x done, result stopped exit 1 x`]);
		const listedJson = await workflows(["list", "--json"], { cwd: root });
		const rows = JSON.parse(listedJson.stdout[0] ?? "");
		expect(rows).toEqual([
			{
				runId: id,
				workflow: "x",
				title: "x",
				state: "done",
				result: { status: "stopped", code: 1 },
				startedAt: expect.any(String),
				labels: [],
				repository: null,
				steps: [],
			},
		]);
		expect(Value.Check(Type.Array(LISTED), rows)).toBe(true);
		const shown = await workflows(["show", id], { cwd: root });
		expect(shown.stdout[0]).toBe(`run ${id} x done, result stopped exit 1 x`);
	});

	it("kills a running sh and closes the subagents of the sessions when a run stops", async () => {
		await writeFile(
			join(root, "x.js"),
			'await session().ask("Script spawn: child")\nawait sh("./gate.sh g; touch late")\nreturn "done"',
		);
		const interrupt = new AbortController();
		const pending = workflows(["x.js"], { cwd: root, interrupt, keepHost: true });
		await reached("g");
		interrupt.abort();
		const run = await pending;
		const { host } = run;

		if (host === undefined) throw new Error("no host");

		try {
			const stopped = await workflows(["stop", run.id ?? ""], { cwd: root, host });
			expect(stopped.code).toBe(0);
			expect(Object.values(await children())).toEqual([false, true]);
		} finally {
			await host.close();
		}

		await writeFile(join(root, "g.open"), "");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(existsSync(join(root, "late"))).toBe(false);
	});

	it("cancels the calls of a script that ends before them", async () => {
		await writeFile(join(root, "x.js"), 'sh("./gate.sh g; touch late")\nawait sh("sleep 0.2; exit 3")');
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stderr.at(-2)]).toEqual([1, "failed x: sh exited with 3: sleep 0.2; exit 3"]);
		await writeFile(join(root, "g.open"), "");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(existsSync(join(root, "late"))).toBe(false);
		const shown = await workflows(["show", run.id ?? ""], { cwd: root });
		expect(shown.stdout.slice(0, 3)).toEqual([
			`run ${run.id} x failed x`,
			"  ✗ sh ./gate.sh g; touch late  cancelled",
			expect.stringMatching(/^ {2}✗ sh sleep 0\.2; exit 3 {2}\d+s$/),
		]);
		const json = await workflows(["show", run.id ?? "", "--json"], { cwd: root });
		const { calls } = JSON.parse(json.stdout[0] ?? "");
		expect(calls[0]).toMatchObject({ state: "cancelled", end: { kind: "cancelled", at: expect.any(String) } });
	});

	it("leaves the run pending when its host stops while the command follows it", async () => {
		const host = await startHost();
		const pending = workflows(["gated.js"], { cwd: root, host });
		await reached("g");
		await host.close();
		const run = await pending;
		const id = run.id ?? "";
		expect([run.code, run.stderr]).toEqual([
			1,
			[`the host stopped; the run continues when it starts again: workflows resume ${id}`],
		]);
		// The store still has the task as it was when the host stopped; the next host continues it.
		expect(await rootTasks(id)).toEqual([{ status: expect.stringMatching(/^(pending|running)$/) }]);
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toEqual([`${id} gated running gated`]);

		await writeFile(join(root, "g.open"), "");
		const resumed = await workflows(["resume", id, "--json"], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "completed" }]);
	});

	it("does not start a host whose harness has another pi-durable than workflows", async () => {
		const pkg = join(REPO, "node_modules/@earendil-works/pi-durable/package.json");
		const { version } = JSON.parse(await readFile(pkg, "utf8"));
		await setEntries({ workflows: await otherDurableEntry() });

		try {
			await expect(startHost()).rejects.toThrow(
				`workflows uses @earendil-works/pi-durable ${version}, but its harness uses 0.0.1; install equal versions of the @earendil-works packages for harness and workflows`,
			);
		} finally {
			await setEntries();
		}
	});

	it("refuses a task that the host ran with another version, and names the host by its socket and pid", () => {
		// SAFETY: `checkVersion` reads only `pid` of the client and `version` of the task info.
		const check = () => checkVersion({ pid: 4242 } as Client, "main", { version: TASK.version - 1 } as TaskInfo);

		expect(check).toThrow(Refused);
		expect(check).toThrow(
			`The harness host at ${mainSocket()}, pid 4242, ran version ${TASK.version - 1} of workflows.run, and this command has version ${TASK.version}`,
		);
		expect(check).not.toThrow(SKEW_PROCEDURE);
	});

	it("refuses a host that runs another version of workflows, which starts no task", async () => {
		await writeFile(join(root, "x.js"), 'await sh("test -f ok")\nreturn "done"');
		const failed = await workflows(["x.js"], { cwd: root });
		expect(failed.code).toBe(1);
		const id = failed.id ?? "";

		// The host started before the command set the entry of this workflows.
		await setEntries({ workflows: await oldWorkflows(TASK.version - 1) });
		const host = await startHost();

		try {
			const fresh = await workflows(["x.js"], { cwd: root, host });
			expect([fresh.code, fresh.stdout, fresh.stderr]).toEqual([1, [], [refused(TASK.version - 1)]]);
			expect(await readdir(runsOf(root))).toEqual([id]);
			const resumed = await workflows(["resume", id], { cwd: root, host });
			expect([resumed.code, resumed.stdout, resumed.stderr]).toEqual([1, [], [refused(TASK.version - 1)]]);
			expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "failed" }]);
			expect(existsSync(join(root, "old-ran"))).toBe(false);
		} finally {
			await host.close();
		}

		await writeFile(join(root, "ok"), "");
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toEqual([`${id} x failed x`]);
		const again = await workflows(["resume", id], { cwd: root });
		expect([again.code, again.stdout]).toEqual([0, [`run ${id}`, "done"]]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("sends the start again when its connection closed before the host got it, and follows the run", async () => {
		await writeFile(join(root, "x.js"), 'phase("one")\nreturn "done"');
		const run = await workflows(["x.js"], { cwd: root, lateStart: true });
		const id = run.id ?? "";
		expect([run.code, run.stdout, run.stderr]).toEqual([0, [`run ${id}`, "done"], ["one"]]);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "completed" }]);
		expect(existsSync(join(runsOf(root), id, "project"))).toBe(true);
	});

	it("lists a run directory that has no task as unstarted, and sweeps it once it is an hour old", async () => {
		const id = newRunId();
		const directory = join(runsOf(root), id);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "project"), "main\n");
		const listed = await workflows(["list"], { cwd: root });
		expect(listed.stdout).toEqual([`${id} - unstarted -`]);
		const listedJson = await workflows(["list", "--json"], { cwd: root });
		const rows = JSON.parse(listedJson.stdout[0] ?? "");
		expect(rows).toEqual([{ runId: id, state: "unstarted", repository: null }]);
		expect(Value.Check(Type.Array(LISTED), rows)).toBe(true);

		// A command on a run with no task, or with no run directory, exits 4: the run is gone.
		const waited = await workflows(["wait", id], { cwd: root });
		expect([waited.code, waited.stderr]).toEqual([4, [`workflows: run ${id} has no workflow`]]);
		const stopped = await workflows(["stop", id], { cwd: root });
		expect([stopped.code, stopped.stderr]).toEqual([4, [`workflows: run ${id} has no workflow`]]);

		// sweep needs the host store, which a run makes.
		await writeFile(join(root, "x.js"), 'return "done"');
		expect((await workflows(["x.js"], { cwd: root })).code).toBe(0);
		const young = await workflows(["sweep", "--yes"], { cwd: root });
		expect([young.code, young.stdout, existsSync(directory)]).toEqual([0, [], true]);
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await utimes(join(directory, "project"), old, old);
		const shown = await workflows(["sweep", "--json"], { cwd: root });
		expect(JSON.parse(shown.stdout[0] ?? "")).toEqual([{ runId: id, directory }]);
		const swept = await workflows(["sweep", "--yes"], { cwd: root });
		expect([swept.code, swept.stdout, existsSync(directory)]).toEqual([0, [`${id} unstarted ${directory}`], false]);
	});

	it("reports a run as aborted when the host closes the connection after it took the stop", async () => {
		await writeFile(join(root, "x.js"), 'phase("gate")\nawait sh("./gate.sh g")\nreturn "done"');
		const ctrlC = new CtrlC(() => {});
		const pending = workflows(["x.js"], { cwd: root, ctrlC, dropAfterAbort: true });
		await reached("g");
		ctrlC.press();
		ctrlC.press();
		const run = await pending;
		const id = run.id ?? "";
		expect([run.code, run.stderr.at(-1)]).toEqual([130, `aborted x; continue with: workflows resume ${id}`]);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);
		const shown = await workflows(["show", id], { cwd: root });
		expect(shown.stdout.slice(0, 2).map(untimed)).toEqual([`run ${id} x aborted x`, "· gate"]);
	});

	it("reports a stop as done when the host closes the connection after it took the stop", async () => {
		const { id, host } = await detachedRun();

		try {
			const stopped = await workflows(["stop", id], { cwd: root, host, dropAfterAbort: true });
			expect([stopped.code, stopped.stdout]).toEqual([0, [`aborted gated; continue with: workflows resume ${id}`]]);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);
	});

	it("warns once when the reads of the progress fail, and catches up after them", async () => {
		await writeFile(join(root, "talk.js"), 'phase("talk")\nawait sh("./gate.sh g")\nreturn "done"');
		const pending = workflows(["talk.js"], { cwd: root });
		await reached("g");
		const database = new DatabaseSync(storeOf());

		const move = database.prepare(
			`UPDATE document_revisions SET document_id = -document_id WHERE abs(document_id) IN (SELECT id FROM documents WHERE kind = 'workflows.progress')`,
		);

		try {
			move.run();
			await new Promise((resolve) => setTimeout(resolve, 1200));
			move.run();
		} finally {
			database.close();
		}

		await writeFile(join(root, "g.open"), "");
		const run = await pending;

		expect([run.code, run.stdout]).toEqual([0, [`run ${run.id}`, "done"]]);
		expect(run.stderr.filter((line) => line.startsWith("warning:"))).toEqual([
			expect.stringMatching(
				new RegExp(`^warning: cannot read the progress of run ${run.id}: Document \\S+ is missing a required base$`),
			),
		]);
		expect(run.stderr).toContain("talk");
	});

	it("shows a call of a task that runs as running, and one of a task that does not as cut", async () => {
		const { id, host } = await detachedRun();

		try {
			const running = await workflows(["show", id, "--json"], { cwd: root, host });
			expect(JSON.parse(running.stdout[0] ?? "").calls).toMatchObject([{ kind: "sh", state: "running", mark: "◉" }]);
		} finally {
			await host.close();
		}

		const database = new DatabaseSync(storeOf());
		database
			.prepare(
				`UPDATE document_revisions SET content = json_set(content, '$.task', 999999) WHERE kind = 'base' AND content LIKE '{"kind":"sh"%gate.sh g%'`,
			)
			.run();
		database.close();
		const shown = await workflows(["show", id], { cwd: root });
		expect(shown.stdout.slice(0, 2)).toEqual([`run ${id} gated running gated`, "  ✗ sh ./gate.sh g  cut"]);
	});

	it("follows a run with log --follow, and ends when its task ends", async () => {
		const { id, host } = await detachedRun();

		try {
			let ended = false;

			const pending = workflows(["log", id, "--follow"], { cwd: root, host }).finally(() => {
				ended = true;
			});

			await new Promise((resolve) => setTimeout(resolve, 1000));
			expect(ended).toBe(false);
			await writeFile(join(root, "g.open"), "");
			const followed = await pending;
			expect([followed.code, followed.stderr]).toEqual([0, []]);
			expect(followed.stdout).toEqual([
				logLine("\\[gated\\] start"),
				logLine("\\[gated\\] sh \\./gate\\.sh g  running  [0-9a-f]{16}\\.1"),
				logLine("\\[gated\\] done  \\d+s"),
			]);
		} finally {
			await host.close();
		}
	});

	it("follows a run with log --follow, and prints a step again when it ends", async () => {
		await writeFile(join(root, "phased.js"), 'phase("wait")\nawait sh("./gate.sh g")\nphase("after")\nreturn "done"');
		const { id, host } = await detachedRun("phased.js", ["wait"]);

		try {
			const pending = workflows(["log", id, "--follow"], { cwd: root, host });
			await new Promise((resolve) => setTimeout(resolve, 1000));
			await writeFile(join(root, "g.open"), "");
			const followed = await pending;
			expect([followed.code, followed.stderr]).toEqual([0, []]);
			expect(followed.stdout).toEqual([
				logLine("\\[phased\\] start"),
				logLine("\\[phased\\] wait  running  1 call  0 B  s1"),
				logLine("\\[phased\\] sh \\./gate\\.sh g  running  [0-9a-f]{16}\\.1"),
				logLine("\\[phased\\] wait  \\d+s  1 call  0 B  s1"),
				logLine("\\[phased\\] after  \\d+s  0 calls  0 B  s2"),
				logLine("\\[phased\\] done  \\d+s"),
			]);
		} finally {
			await host.close();
		}
	});

	it("logs the calls of a run that another version saved, which show leaves out", async () => {
		const { id, host } = await detachedRun();
		await host.close();
		saveAs(TASK.version - 1);
		const shown = await workflows(["show", id], { cwd: root });
		expect([shown.code, shown.stdout[0], shown.stdout.length]).toEqual([0, `run ${id} gated earlier-version gated`, 2]);
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stdout]).toEqual([
			0,
			[logLine("\\[gated\\] start  earlier-version"), logLine("\\[gated\\] sh \\./gate\\.sh g  cut  [0-9a-f]{16}\\.1")],
		]);
	});

	it("logs a call whose record has no task", async () => {
		const { id, host } = await detachedRun();
		await host.close();
		const database = new DatabaseSync(storeOf());
		database
			.prepare(
				`UPDATE document_revisions SET content = json_remove(content, '$.task') WHERE kind = 'base' AND content LIKE '{"kind":"sh"%gate.sh g%'`,
			)
			.run();
		database.close();
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stdout]).toEqual([
			0,
			[logLine("\\[gated\\] start"), logLine("\\[gated\\] sh \\./gate\\.sh g  running  [0-9a-f]{16}\\.1")],
		]);
	});

	it("gives the script's result when the end of its sessions fails, and reports the failure", async () => {
		await setEntries({ workflows: fileURLToPath(new URL("sessions-entry.ts", import.meta.url)) });
		await writeFile(join(root, "x.js"), 'await session().ask("Script: one")\nreturn "done"');
		const host = await startHost("main", hostModel().models);
		const write = process.stderr.write.bind(process.stderr);
		const warnings: string[] = [];

		process.stderr.write = (chunk: string | Uint8Array, ...rest: never[]) => {
			warnings.push(String(chunk));

			return write(chunk, ...rest);
		};

		try {
			const run = await workflows(["x.js"], { cwd: root, host });
			expect([run.code, run.stdout]).toEqual([0, [`run ${run.id}`, "done"]]);
			expect(warnings).toContain("warning: the library failed to find the session\n");
		} finally {
			process.stderr.write = write;
			await host.close();
		}
	});

	it("follows a run whose start request failed after the host created its task", async () => {
		await writeFile(join(root, "x.js"), 'phase("one")\nreturn "done"');
		const run = await workflows(["x.js"], { cwd: root, dropStart: true });
		expect([run.code, run.stdout, run.stderr]).toEqual([0, [`run ${run.id}`, "done"], ["one"]]);
		expect(await rootTasks(run.id ?? "")).toEqual([{ status: "terminal", outcome: "completed" }]);
	});

	it("says to start the host once when the store needs a schema update", async () => {
		const id = newRunId();
		await mkdir(join(runsOf(root), id), { recursive: true });
		await writeFile(join(runsOf(root), id, "project"), "main\n");
		await mkdir(join(root, "state", "harness", "main"), { recursive: true });
		new DatabaseSync(storeOf()).close();
		const shown = await workflows(["show", id], { cwd: root });
		expect([shown.code, shown.stderr]).toEqual([
			1,
			[
				`workflows: ${storeOf()} needs a schema update that only its harness host makes: start the host once, such as with harness --host main host, and run the command again`,
			],
		]);
	});

	it("stops a pending run of an earlier version, which ends as orphaned", async () => {
		const id = await pendingOldRun();
		expect((await workflows(["list"], { cwd: root })).stdout).toEqual([`${id} x earlier-version x`]);
		const resumed = await workflows(["resume", id], { cwd: root });
		expect(resumed.stderr).toEqual([`workflows: run ${id} was saved by an earlier version of x and cannot resume`]);
		const waited = await workflows(["wait", id], { cwd: root });
		expect([waited.code, waited.stderr]).toEqual([
			4,
			[`workflows: run ${id} was saved by an earlier version of x and cannot be waited for`],
		]);
		const stopped = await workflows(["stop", id], { cwd: root });
		expect([stopped.code, stopped.stdout]).toEqual([
			0,
			["orphaned x, which an earlier version saved; it cannot resume"],
		]);
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "orphaned" }]);
		expect((await workflows(["list"], { cwd: root })).stdout).toEqual([`${id} x earlier-version x`]);
		const again = await workflows(["stop", id], { cwd: root });
		expect(again.stderr).toEqual([`workflows: run ${id} is not running`]);
	});

	it("stops a run of an earlier version in the host of that version, which aborts it, and tells no resume", async () => {
		const { id, host } = await oldRun();

		try {
			const stopped = await workflows(["stop", id], { cwd: root, host });
			expect([stopped.code, stopped.stdout]).toEqual([0, ["aborted x, which an earlier version saved"]]);
			expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);
		} finally {
			await host.close();
		}

		const waited = await workflows(["wait", id], { cwd: root });
		expect(waited.code).toBe(4);
	});

	it("logs end orphaned for a pending run of an earlier version that workflows stop orphaned", async () => {
		const id = await pendingOldRun();
		const stopped = await workflows(["stop", id, "--json"], { cwd: root });
		const outcome = JSON.parse(stopped.stdout.at(-1) ?? "null");
		expect([stopped.code, outcome]).toEqual([0, { runId: id, state: "orphaned", error: expect.any(String) }]);
		expect(Value.Check(OUTCOME, outcome)).toBe(true);
		const shown = await workflows(["show", id, "--json"], { cwd: root });
		expect([shown.code, JSON.parse(shown.stdout[0] ?? "null")]).toEqual([
			0,
			expect.not.objectContaining({ error: expect.anything() }),
		]);
		expect(JSON.parse(shown.stdout[0] ?? "null")).toMatchObject({ state: "earlier-version" });
		expect(outcome.error).not.toContain("\n");
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.code, logged.stdout[0], logged.stdout.at(-2), logged.stdout.at(-1)]).toEqual([
			0,
			logLine("\\[x\\] start"),
			logLine("\\[x\\] orphaned  \\d+s"),
			logLine(`\\[x\\] \\| ${outcome.error.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
		]);
	});

	it("lists the step lines of an ended run as show --json gives them", async () => {
		await writeFile(
			join(root, "two.js"),
			'phase("one")\nawait sh("true")\nphase("two")\nawait sh("true")\nreturn "done"',
		);
		const id = (await workflows(["two.js"], { cwd: root })).id ?? "";
		const rows = JSON.parse((await workflows(["list", "--json"], { cwd: root })).stdout[0] ?? "");
		const shown = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(rows[0].steps).toEqual(shown.steps);
		expect(rows[0].steps.map(untimed)).toEqual(["✓ one", "✓ two"]);
	});

	it("lists a run that was orphaned after another version saved it with no steps, as show --json gives it", async () => {
		await writeFile(join(root, "phased.js"), 'phase("wait")\nawait sh("./gate.sh g")\nphase("after")\nreturn "done"');
		const { id, host } = await detachedRun("phased.js", ["wait"]);
		await host.close();
		saveAs(TASK.version - 1);
		const stopped = await workflows(["stop", id], { cwd: root });
		expect(stopped.code).toBe(0);
		const rows = JSON.parse((await workflows(["list", "--json"], { cwd: root })).stdout[0] ?? "");
		const shown = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		expect([rows[0].state, rows[0].steps, shown.steps]).toEqual(["earlier-version", [], []]);
		const logged = await workflows(["log", id], { cwd: root });
		expect(logged.stdout.at(-2)).toEqual(logLine("\\[phased\\] orphaned  \\d+s"));
	});

	it("lists the step that runs of a running run", async () => {
		await writeFile(join(root, "phased.js"), 'phase("wait")\nawait sh("./gate.sh g")\nphase("after")\nreturn "done"');
		const { host } = await detachedRun("phased.js", ["wait"]);

		try {
			const rows = JSON.parse((await workflows(["list", "--json"], { cwd: root, host })).stdout[0] ?? "");
			expect([rows[0].state, rows[0].steps]).toEqual(["running", ["◉ wait"]]);
		} finally {
			await host.close();
		}
	});

	it("gives in show --json the agents of show --agents --json", async () => {
		await writeFile(join(root, "asked.js"), 'await session().ask("Script: one")\nreturn "done"');
		const id = (await workflows(["asked.js"], { cwd: root })).id ?? "";
		const shown = JSON.parse((await workflows(["show", id, "--json"], { cwd: root })).stdout[0] ?? "");
		const agents = JSON.parse((await workflows(["show", id, "--agents", "--json"], { cwd: root })).stdout[0] ?? "");
		expect(shown.agents).toEqual(agents.agents);
		expect(shown.agents).not.toEqual([]);
		expect([Value.Check(SHOWN, shown), Value.Check(SHOWN_AGENTS, agents)]).toEqual([true, true]);
	});

	it("gives the outcome aborted and logs end aborted for a run that workflows stop aborts", async () => {
		const { id, host } = await detachedRun();

		try {
			const stopped = await workflows(["stop", id, "--json"], { cwd: root, host });
			expect([stopped.code, stopped.stdout]).toEqual([0, [JSON.stringify({ runId: id, state: "aborted" })]]);
			expect(Value.Check(OUTCOME, JSON.parse(stopped.stdout[0] ?? "null"))).toBe(true);
		} finally {
			await host.close();
		}

		const waited = await workflows(["wait", id, "--json"], { cwd: root });
		expect([waited.code, waited.stdout.at(-1)]).toEqual([130, JSON.stringify({ runId: id, state: "aborted" })]);
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.stdout[0], logged.stdout.at(-1)]).toEqual([
			logLine("\\[gated\\] start"),
			logLine("\\[gated\\] aborted  \\d+s"),
		]);
	});

	it("gives the outcome aborted and logs end aborted for a run that a second Ctrl+C aborts", async () => {
		const ctrlC = new CtrlC(() => {});
		const pending = workflows(["gated.js", "--json"], { cwd: root, ctrlC });
		await reached("g");
		ctrlC.press();
		ctrlC.press();
		const run = await pending;
		const id = run.id ?? "";
		expect([run.code, run.stdout.at(-1)]).toEqual([130, JSON.stringify({ runId: id, state: "aborted" })]);
		expect(Value.Check(OUTCOME, JSON.parse(run.stdout.at(-1) ?? "null"))).toBe(true);
		const logged = await workflows(["log", id], { cwd: root });
		expect([logged.stdout[0], logged.stdout.at(-1)]).toEqual([
			logLine("\\[gated\\] start"),
			logLine("\\[gated\\] aborted  \\d+s"),
		]);
	});

	it("lists and shows a script result failed as done with that result, and a thrown script as failed without one", async () => {
		await writeFile(join(root, "result.js"), 'return { status: "failed", report: ["r"] }');
		await writeFile(join(root, "thrown.js"), 'throw new Error("no")');
		const result = await workflows(["result.js"], { cwd: root });
		const thrown = await workflows(["thrown.js"], { cwd: root });
		expect([result.code, thrown.code]).toEqual([1, 1]);
		const resultId = result.id ?? "";
		const thrownId = thrown.id ?? "";

		const listed = JSON.parse((await workflows(["list", "--json"], { cwd: root })).stdout[0] ?? "");
		expect(Value.Check(Type.Array(LISTED), listed)).toBe(true);
		// Both run IDs can have the same second, so the order of the rows is not known.
		expect(listed).toHaveLength(2);
		expect(listed).toEqual(
			expect.arrayContaining([
				{
					runId: thrownId,
					workflow: "thrown",
					title: "thrown",
					state: "failed",
					startedAt: expect.any(String),
					labels: [],
					repository: null,
					steps: [],
				},
				{
					runId: resultId,
					workflow: "result",
					title: "result",
					state: "done",
					result: { status: "failed", code: 1 },
					startedAt: expect.any(String),
					labels: [],
					repository: null,
					steps: [],
				},
			]),
		);

		const shownResult = JSON.parse((await workflows(["show", resultId, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(Value.Check(SHOWN, shownResult)).toBe(true);
		expect(shownResult).toMatchObject({ state: "done", result: { status: "failed", code: 1 }, report: ["r"] });
		const shownThrown = JSON.parse((await workflows(["show", thrownId, "--json"], { cwd: root })).stdout[0] ?? "");
		expect(Value.Check(SHOWN, shownThrown)).toBe(true);
		expect(shownThrown).toMatchObject({ state: "failed", error: "no" });
		expect("result" in shownThrown).toBe(false);
		const shownAgents = await workflows(["show", thrownId, "--agents", "--json"], { cwd: root });
		const agents = JSON.parse(shownAgents.stdout[0] ?? "");
		expect(Value.Check(SHOWN_AGENTS, agents)).toBe(true);
		expect([agents.state, "result" in agents, agents.ended]).toEqual(["failed", false, true]);
	});

	it("resumes a run in a new task at the key after its highest key, also after a gap", async () => {
		await writeFile(join(root, "x.js"), 'await sh("test -f ok")\nreturn "done"');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(1);
		const [input] = await inputsOf(id);

		if (input === undefined) throw new Error("no input");
		const host = await startHost();

		try {
			// A second task at #3 leaves the key #2 free, so the count of tasks gives a key that harness already has.
			const key = `wf:${id}#3`;
			await request({ type: "start", kind: TASK.name, version: TASK.version, input, key }, { start: false });
			await request({ type: "wait-task", key }, { start: false });
		} finally {
			await host.close();
		}

		await writeFile(join(root, "ok"), "");
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, "done"]]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("gives one answer to the run when two resumes answer it at once", async () => {
		await writeFile(join(root, "x.js"), 'return await input("A?")');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(3);
		const host = await startHost();

		try {
			const both = await Promise.all(
				["a", "b"].map((answer) => workflows(["resume", id, "--answer", answer], { cwd: root, host })),
			);

			const [done, other] = both
				.map(({ code, stdout, stderr }) => [code, stdout.at(-1), stderr.at(-1)])
				.toSorted(([a], [b]) => Number(a) - Number(b));

			// A resume that reads the ask after the other one answered it refuses its answer; else both follow the
			// one task of the run, which reads one answer.
			expect(done).toEqual([0, expect.stringMatching(/^[ab]$/), undefined]);
			expect([
				[0, done?.[1], undefined],
				[1, undefined, `workflows: run ${id}: ask 1 is answered; continue with: workflows resume ${id}`],
			]).toContainEqual(other);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "completed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("follows the task of another resume of an ended run that read the store before that task started", async () => {
		await writeFile(join(root, "x.js"), 'await sh("test -f ok")\nawait sh("./gate.sh g")\nreturn "done"');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(1);
		const before = await copyStore();
		await writeFile(join(root, "ok"), "");
		const host = await startHost();

		try {
			const a = workflows(["resume", id], { cwd: root, host });
			await reached("g");
			const b = readingFrom(before, () => workflows(["resume", id], { cwd: root, host }));
			await writeFile(join(root, "g.open"), "");
			const both = await Promise.all([a, b]);
			expect(both.map(({ code, stdout }) => [code, stdout])).toEqual([
				[0, [`run ${id}`, "done"]],
				[0, [`run ${id}`, "done"]],
			]);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("refuses a resume with another answer that read the store before another resume answered the ask", async () => {
		await writeFile(join(root, "x.js"), 'return await input("A?")');
		const first = await workflows(["x.js"], { cwd: root });
		const id = first.id ?? "";
		expect(first.code).toBe(3);
		const before = await copyStore();
		const a = await workflows(["resume", id, "--answer", "a"], { cwd: root });
		expect([a.code, a.stdout.at(-1)]).toEqual([0, "a"]);
		const b = await readingFrom(before, () => workflows(["resume", id, "--answer", "b"], { cwd: root }));
		expect([b.code, b.stderr.at(-1)]).toEqual([
			1,
			`workflows: run ${id}: ask 1 is answered; continue with: workflows resume ${id}`,
		]);
		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "completed" },
			{ status: "terminal", outcome: "completed" },
		]);
	});

	it("lists and shows a run whose task faulted as failed", async () => {
		await writeFile(join(root, "x.js"), 'throw new Error("no")');
		const run = await workflows(["x.js"], { cwd: root });
		const id = run.id ?? "";
		const database = new DatabaseSync(storeOf());
		database
			.prepare(
				`UPDATE tasks SET record = json_set(record, '$.state.outcome.status', 'faulted') WHERE record ->> '$.kind' = 'workflows.run'`,
			)
			.run();
		database.close();
		expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "faulted" }]);
		expect((await workflows(["list"], { cwd: root })).stdout).toEqual([`${id} x failed x`]);
		const shown = await workflows(["show", id], { cwd: root });
		expect([shown.stdout[0], shown.stdout.at(-2)]).toEqual([`run ${id} x failed x`, "failed x: no"]);
	});

	it("starts no turn in a session of an earlier task after a failed run ended its sessions", async () => {
		await writeFile(
			join(root, "x.js"),
			`const s = session()
await s.ask("Script: one")
await sh("test -f ok")
const asks = Array.from({ length: 10 }, (_, n) => s.ask("Script: hang"))
await Promise.all([...asks, Promise.reject(new Error("no"))])`,
		);
		const first = await workflows(["x.js"], { cwd: root });
		expect(first.code).toBe(1);
		await writeFile(join(root, "ok"), "");

		// The second task asks in the session of the first task, and the model does not answer.
		const run = await workflows(["resume", first.id ?? ""], {
			cwd: root,
			keepHost: true,
			script: { hang: "Script: hang" },
		});

		const { host } = run;

		if (host === undefined) throw new Error("no host");

		try {
			expect([run.code, run.stderr.at(-2)]).toEqual([1, "failed x: no"]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			// Every turn that the asks started was aborted when the run ended, and none started after.
			expect(run.model.waiting).toEqual(["Script: hang"]);
			expect(run.model.aborted).toEqual(["Script: hang"]);
		} finally {
			await host.close();
		}
	});

	it("closes the sessions and their subagents when a run completes", async () => {
		await writeFile(join(root, "x.js"), 'const s = session()\nawait s.ask("Script spawn: child")\nreturn "ok"');
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "ok"]);
		const states = await children();
		expect(Object.keys(states)).toEqual([expect.stringMatching(/^wf:\S+\/\S+$/), expect.stringMatching(/^sub:/)]);
		expect(Object.values(states)).toEqual([true, true]);
		// A run without PI_SESSION_ID has its own tree.
		expect((await lineages())[0]).toEqual({ root: `workflows:${run.id}`, parent: null, depth: 1 });
	});

	it("closes only the subagents of the sessions when a run fails, and keeps the sessions for a resume", async () => {
		await writeFile(
			join(root, "x.js"),
			'const s = session()\nawait s.ask("Script spawn: child")\nawait sh("test -f ok")\nreturn await s.ask("Script: two")',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		expect(Object.values(await children())).toEqual([false, true]);

		await writeFile(join(root, "ok"), "");
		const resumed = await workflows(["resume", run.id ?? ""], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to two"]);
		expect(Object.values(await children())).toEqual([true, true]);
	});

	it("keeps the sessions of a caller open when its child run completes and the caller fails", async () => {
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(root, ".workflows", "scripts", "child.js"), 'return await session().ask("Script: child")');
		await writeFile(
			join(root, "parent.js"),
			'const s = session()\nawait s.ask("Script: one")\nawait run("child")\nawait sh("test -f ok")\nreturn await s.ask("Script: two")',
		);
		const run = await workflows(["parent.js"], { cwd: root });
		expect(run.code).toBe(1);
		const id = run.id ?? "";
		const states = Object.entries(await children());
		expect(states).toHaveLength(2);
		// The completed child run closes its own session, and not the session of its caller.
		expect(states.find(([key]) => key.startsWith(`wf:${id}/`))?.[1]).toBe(false);
		expect(states.find(([key]) => !key.startsWith(`wf:${id}/`))?.[1]).toBe(true);

		await writeFile(join(root, "ok"), "");
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to two"]);
		expect(await conversationOf(/Script: two/)).toBe(await conversationOf(/Script: one/));
	});

	it("keeps the sessions of a run open while it waits for an answer", async () => {
		await writeFile(
			join(root, "x.js"),
			'const s = session()\nawait s.ask("Script: one")\nconst a = await input("A?")\nreturn await s.ask("Script: " + a)',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(3);
		const id = run.id ?? "";
		expect(Object.values(await children())).toEqual([false]);

		const resumed = await workflows(["resume", id, "--answer", "two"], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to two"]);
		expect(await conversationOf(/Script: two/)).toBe(await conversationOf(/Script: one/));
	});

	it("labels each session of a run with the name of its agent profile", async () => {
		await writeFile(
			join(root, "x.js"),
			'await agent("Script: one", { as: "planner" })\nreturn await session({ as: "reviewer" }).ask("Script: two")',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "Reply to two"]);
		expect((await sessions(run.id ?? "")).map(({ label }) => label)).toEqual(["planner", "reviewer"]);
	});

	it("resumes and closes the sessions of session records that have no label", async () => {
		await writeFile(
			join(root, "x.js"),
			'const s = session()\nawait s.ask("Script spawn: child")\nawait sh("test -f ok")\nreturn await s.ask("Script: two")',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		const id = run.id ?? "";
		await unlabelSessions(id);
		expect(await sessions(id)).toEqual([expect.not.objectContaining({ label: expect.anything() })]);

		await writeFile(join(root, "ok"), "");
		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout.at(-1)]).toEqual([0, "Reply to two"]);
		expect(Object.values(await children())).toEqual([true, true]);
	});

	it("closes the sessions of a failed child run that the script caught when the run completes", async () => {
		await mkdir(join(root, ".workflows", "scripts"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "scripts", "child.js"),
			'await session().ask("Script spawn: child")\nthrow new Error("no")',
		);
		await writeFile(join(root, "parent.js"), 'try { await run("child") } catch { return "caught" }');
		const run = await workflows(["parent.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "caught"]);
		expect(Object.values(await children())).toEqual([true, true]);
	});

	it("aborts the turn of a session that an earlier task of the run opened when the run stops", async () => {
		await writeFile(
			join(root, "x.js"),
			'const s = session()\nawait s.ask("Script: one")\nawait sh("test -f ok")\nreturn await s.ask("Script: two")',
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect(run.code).toBe(1);
		const id = run.id ?? "";
		await writeFile(join(root, "ok"), "");

		// The second task asks in the session of the first task, and the model does not answer.
		const resumed = await workflows(["resume", id], {
			cwd: root,
			keepHost: true,
			script: { interruptAt: { kind: "script", nth: 1 } },
		});

		const { host } = resumed;

		if (host === undefined) throw new Error("no host");

		try {
			expect(resumed.code).toBe(130);
			const stopped = await workflows(["stop", id], { cwd: root, host });
			expect(stopped.code).toBe(0);
			expect(resumed.model.aborted).toEqual(["Script: two"]);
		} finally {
			await host.close();
		}

		expect(await rootTasks(id)).toEqual([
			{ status: "terminal", outcome: "failed" },
			{ status: "terminal", outcome: "aborted" },
		]);
	});

	it("lists the runs of the host of the current directory, and resumes a run from another directory", async () => {
		const folder = join(root, "project");
		await mkdir(folder);
		const real = addHost("demo", folder);
		await writeFile(join(real, "x.js"), 'return await agent("Script: one")');
		await writeFile(join(root, "y.js"), 'return "main"');

		const own = await workflows(["x.js"], { cwd: real, script: { interruptAt: { kind: "script", nth: 1 } } });
		expect(own.code).toBe(130);
		const id = own.id ?? "";
		expect(await readFile(join(runsOf(root), id, "project"), "utf8")).toBe("demo\n");
		const main = await workflows(["y.js"], { cwd: root });
		expect(main.code).toBe(0);

		const listed = await workflows(["list"], { cwd: real });
		expect(listed.stdout).toEqual([`${id} x running x`]);
		const other = await workflows(["list"], { cwd: root });
		expect(other.stdout).toEqual([`${main.id} y done, exit 0 y`]);

		const resumed = await workflows(["resume", id], { cwd: root });
		expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, "Reply to one"]]);
		expect(await rootTasks(id, "demo")).toEqual([{ status: "terminal", outcome: "completed" }]);
		expect(existsSync(storeOf("demo"))).toBe(true);
		const shown = await workflows(["show", id], { cwd: root });
		expect(shown.stdout[0]).toBe(`run ${id} x done, exit 0 x`);
	});

	it("gives a session the provider, model and thinking of its call, and the host agent's model without one", async () => {
		await piSettings(root, [], { defaultProvider: "anthropic", defaultModel: "claude-haiku-5" });
		await mkdir(join(root, ".workflows"), { recursive: true });
		await writeFile(join(root, ".workflows", "agents.json"), JSON.stringify({ fast: { thinking: "low" } }));
		await writeFile(
			join(root, "x.js"),
			`const one = await agent("Script: one", { model: "claude-haiku-5", thinking: "high" })
const two = await session({ provider: "other", model: "o-1" }).ask("Script: two")
const three = await agent("Script: three", { as: "fast" })
return [one, two, three].join(", ")`,
		);
		const run = await workflows(["x.js"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "Reply to one, Reply to two, Reply to three"]);
		expect(run.model.calls.map((call) => [call.provider, call.model, call.thinking])).toEqual([
			["anthropic", "claude-haiku-5", "high"],
			["other", "o-1", "medium"],
			["anthropic", "claude-haiku-5", "low"],
		]);

		await writeFile(join(root, "bad.js"), 'return await agent("Script: one", { model: "nope" })');
		const bad = await workflows(["bad.js"], { cwd: root });
		expect([bad.code, bad.stderr.at(-2)]).toEqual([1, "failed bad: Unknown model: anthropic/nope"]);
	});

	it("gives each role the first model and thinking of the repo, user and package tables, else the Pi model", async () => {
		await piSettings(root, [], { defaultProvider: "anthropic", defaultModel: "claude-haiku-5" });
		await writeFile(
			join(root, "roles.js"),
			`await agent("Script: one")
await agent("Script: two", { as: "summarizer" })
return "done"`,
		);
		const plain = await workflows(["roles.js"], { cwd: root });
		expect(plain.code).toBe(0);
		expect(plain.model.calls.map((call) => [call.model, call.thinking])).toEqual([
			["claude-haiku-5", "medium"],
			["claude-haiku-5", "low"],
		]);

		await mkdir(join(root, ".workflows"), { recursive: true });
		await mkdir(join(root, "config", "workflows"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "agents.json"),
			JSON.stringify({ a: { thinking: "low" }, "*": { model: "anthropic/claude-opus-5-5" } }),
		);
		await writeFile(
			join(root, "config", "workflows", "agents.json"),
			JSON.stringify({ "*": { thinking: "high" }, b: { model: "other/o-1", thinking: "minimal" } }),
		);
		await writeFile(
			join(root, "layers.js"),
			`await agent("Script: one", { as: "a", thinking: "medium" })
await agent("Script: two", { as: "a" })
await agent("Script: three", { as: "b" })
await session().ask("Script: four")
return "done"`,
		);
		const layered = await workflows(["layers.js"], { cwd: root });
		expect(layered.code).toBe(0);
		expect(layered.model.calls.map((call) => [call.provider, call.model, call.thinking])).toEqual([
			["anthropic", "claude-opus-5-5", "medium"],
			["anthropic", "claude-opus-5-5", "low"],
			["anthropic", "claude-opus-5-5", "minimal"],
			["anthropic", "claude-opus-5-5", "high"],
		]);

		for (const call of [...plain.model.calls, ...layered.model.calls]) {
			expect(call.sections.instructions).toContain("You are a session of a workflows run, not the user's main agent.");
			expect(call.sections.instructions).not.toContain("memory");
		}
	});

	it("fails a run and a check on a bad agents table, with its file and key", async () => {
		await writeFile(join(root, "x.js"), 'return "done"');
		await mkdir(join(root, ".workflows"), { recursive: true });
		const repo = join(root, ".workflows", "agents.json");
		await writeFile(repo, JSON.stringify({ judge: { model: "opus" } }));

		for (const args of [["x.js"], ["check", "x.js"]]) {
			const run = await workflows(args, { cwd: root });
			expect([run.code, run.stderr]).toEqual([1, [`workflows: ${repo}: judge.model must be <provider>/<id>`]]);
		}

		await rm(repo);
		await mkdir(join(root, "config", "workflows"), { recursive: true });
		const user = join(root, "config", "workflows", "agents.json");
		await writeFile(user, '{ "judge": ');

		for (const args of [["x.js"], ["check", "x.js"]]) {
			const run = await workflows(args, { cwd: root });
			expect(run.code).toBe(1);
			expect(run.stderr.join("\n")).toContain(`workflows: ${user}: `);
		}
	});

	it("checks the literal models of a script against the model registry", async () => {
		await mkdir(join(root, ".workflows"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "agents.json"),
			JSON.stringify({ "*": { model: "anthropic/claude-opus-5-5" } }),
		);
		await writeFile(
			join(root, "known.js"),
			`const name = "x"
const repo = { provider: "github" }
// agent("a", { model: "commented" })
await agent("a", { provider: "other", model: "o-1" })
await session({ model: name }).ask("Reply like { model: 'nope' }")
await agent("b", { ...repo, model: "nope" })
await agent("d", { as: "nobody" })
return await agent("c", { as: "planner", model: "claude-haiku-5", schema: { type: "object" } })`,
		);
		await writeFile(
			join(root, "model.js"),
			'return await session({ thinking: "high", model: "nope", schema: { type: "object" } }).ask("a")',
		);
		await writeFile(join(root, "provider.js"), "return await agent('a', { provider: 'gone' })");

		const known = await workflows(["check", "known.js"], { cwd: root });
		expect([known.code, known.stdout]).toEqual([0, ["ok known"]]);
		const model = await workflows(["check", "model.js"], { cwd: root });
		expect([model.code, model.stderr]).toEqual([
			1,
			["workflows: model uses the model anthropic/nope, which Pi's model registry does not have"],
		]);
		await writeFile(join(root, "regex.js"), 'const quote = /"/\nreturn await agent("a", { model: "gone" })');
		const regex = await workflows(["check", "regex.js"], { cwd: root });
		expect(regex.stderr).toEqual([
			"workflows: regex uses the model anthropic/gone, which Pi's model registry does not have",
		]);
		const provider = await workflows(["check", "provider.js"], { cwd: root });
		expect([provider.code, provider.stderr]).toEqual([
			1,
			["workflows: provider uses the model gone/claude-opus-5-5, which Pi's model registry does not have"],
		]);
		await writeFile(
			join(root, ".workflows", "agents.json"),
			JSON.stringify({ "*": { model: "anthropic/claude-opus-5-5" }, old: { model: "anthropic/claude-2" } }),
		);
		const table = await workflows(["check", "known.js"], { cwd: root });
		expect([table.code, table.stderr]).toEqual([
			1,
			["workflows: agents.json gives old the model anthropic/claude-2, which Pi's model registry does not have"],
		]);
	});

	it("lists the runs of the store from the command, with no warning of Node", async () => {
		await writeFile(join(root, "quick.js"), 'return "done"');
		const { id } = await workflows(["quick.js"], { cwd: root });
		const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
		const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "list"], { cwd: root });

		expect([stdout, stderr]).toEqual([`${id} quick done, exit 0 quick\n`, ""]);
	});
});

/** The tree and the depth of each child conversation in the `main` store. */
async function lineages() {
	return Object.values(await childDocs()).map(({ root, parent, depth }) => ({ root, parent, depth }));
}

/** Polls `check` until it is true. */
async function until(check: () => Promise<boolean>): Promise<void> {
	while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** How long a test waits after the turn of the host agent for an input that must not come. */
const QUIET_MS = 500;

/** The prompts of the turns that the inputs with the result of a run started, in order. */
const resultPrompts = (model: FakeModel) =>
	model.calls.filter(({ kind }) => kind === "result").map(({ prompt }) => prompt);

/**
 * Starts the gated script in the background with the `workflow` tool of the host agent, and gives its run ID once
 * the run reached its gate.
 */
async function gatedInBackground(): Promise<string> {
	const script = `await sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "done"`;
	await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
	const id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
	await reached("g");

	return id;
}

/**
 * Runs `command` with the `bash` tool of the host agent, in one turn, and gives its output, after the `count` earlier
 * results of `bash`.
 */
async function inShell(command: string, count = 0): Promise<string> {
	await tellAgent(`Script bash: ${command}`);

	return (await nextResult(count, "main", "bash")).text;
}

/** The command that opens the gate and waits for the end of the run `id` as no caller, so it takes nothing back. */
const endRun = (id: string) => `touch ${root}/g.open && env -u PI_SESSION_ID ${CLI_COMMAND} wait ${id} >/dev/null`;

/** An `AnswerListener` of the Pi session `caller` that collects the deliveries of each reply in `deliveries` and acks them. */
function listen(caller: string, deliveries: Delivery[]): AnswerListener {
	return new AnswerListener(
		caller,
		async (got) => {
			deliveries.push(...got);

			return true;
		},
		{ start: false, onError: () => {} },
	);
}

describe("the workflow tool of the harness host", () => {
	beforeEach(() => piSettings(root, [], { defaultProvider: "anthropic", defaultModel: "claude-haiku-5" }));

	it("runs a script for the host agent, with its sessions under the agent and without the tool", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const script = `phase("check")
log("lists")
await sh("true")
const answer = await agent('Script respond: {"ok":true}', { schema: { type: "object" } })
return { report: ["ran", JSON.stringify(answer)] }`;

			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			const result = await nextResult(0);
			expect(result).toEqual({
				text: expect.stringMatching(/^run \S+ done, exit 0: \{.*\}\nran\n\{"ok":true\}$/),
				details: { steps: [expect.stringMatching(/^✓ check {2}\d+s$/), "  lists"] },
				isError: false,
			});
			// The host agent is the root conversation 1, and its PI_SESSION_ID puts the session under it.
			expect(await lineages()).toEqual([{ root: "1", parent: "1", depth: 1 }]);
			const [agent, session] = model.calls;
			expect(agent?.tools).toContain("workflow");
			expect(session?.prompt).toBe('Script respond: {"ok":true}');
			expect(session?.tools).toContain("respond");
			expect(session?.tools).not.toContain("workflow");
			expect(await postedResults()).toEqual([]);
			const id = /^run (\S+) /.exec(result.text)?.[1] ?? "";
			const save = { runId: id, name: "kept" };
			await tellAgent(`Script workflow: ${JSON.stringify({ save, background: true })}`);
			expect(await nextResult(1)).toEqual({
				text: expect.stringContaining("background works only with name, script or resume"),
				details: undefined,
				isError: true,
			});
			await tellAgent(`Script workflow: ${JSON.stringify({ name: "x", answer: "y" })}`);
			expect(await nextResult(2)).toEqual({
				text: expect.stringContaining("answer works only with resume"),
				details: undefined,
				isError: true,
			});
			expect(await readdir(runsOf(root))).toEqual([id]);
		} finally {
			await host.close();
		}
	});

	it("starts a run without serves, and gives no labels in its JSON", async () => {
		const host = await startHost("main", hostModel().models);
		let id = "";

		try {
			await tellAgent(`Script workflow: ${JSON.stringify({ script: 'return "x"' })}`);
			const result = await nextResult(0);
			expect(result).toMatchObject({ text: expect.stringMatching(/^run \S+ done, exit 0: "x"\nx$/), isError: false });
			id = /^run (\S+) /.exec(result.text)?.[1] ?? "";
		} finally {
			await host.close();
		}

		const listed = await workflows(["list", "--json"], { cwd: root });
		const rows = JSON.parse(listed.stdout[0] ?? "");
		expect(Value.Check(Type.Array(LISTED), rows)).toBe(true);
		expect(rows).toEqual([expect.objectContaining({ runId: id, state: "done" })]);
		expect(rows[0].labels).toEqual([]);
		const shown = await workflows(["show", id, "--json"], { cwd: root });
		const run = JSON.parse(shown.stdout[0] ?? "");
		expect([Value.Check(SHOWN, run), run.state]).toEqual([true, "done"]);
		expect(run.labels).toEqual([]);
	});

	it("starts a run in the cwd of the call, and refuses a cwd that is not an absolute directory", async () => {
		const other = join(root, "other");
		await mkdir(join(other, ".workflows", "scripts"), { recursive: true });
		await writeFile(
			join(other, ".workflows", "scripts", "hello.js"),
			'export const meta = { description: "Says hello" }\nreturn { report: ["hello"] }\n',
		);
		const host = await startHost("main", hostModel().models);

		try {
			await tellAgent(`Script workflow: ${JSON.stringify({ name: "hello", cwd: other })}`);
			const result = await nextResult(0);
			expect(result).toMatchObject({
				text: expect.stringMatching(/^run \S+ done, exit 0: .*\nhello$/),
				isError: false,
			});
			const id = /^run (\S+) /.exec(result.text)?.[1] ?? "";

			const refused = [
				[{ name: "hello", cwd: join(root, "missing") }, `cwd is not a directory: ${join(root, "missing")}`],
				[{ name: "hello", cwd: "other" }, "cwd must be an absolute path: other"],
				[{ resume: id, cwd: other }, "cwd works only with name or script"],
			] as const;

			for (const [index, [call, line]] of refused.entries()) {
				await tellAgent(`Script workflow: ${JSON.stringify(call)}`);
				expect(await nextResult(index + 1)).toEqual({
					text: expect.stringContaining(line),
					details: undefined,
					isError: true,
				});
			}

			expect(await readdir(runsOf(root))).toEqual([id]);
		} finally {
			await host.close();
		}
	});

	it("finds a run of another host by its ID, from the directory of any host", async () => {
		await mkdir(join(root, "project"));
		const folder = addHost("demo", join(root, "project"));
		await mkdir(join(folder, ".workflows", "scripts"), { recursive: true });
		await writeFile(join(folder, ".workflows", "scripts", "ask.js"), 'return await input("which?")\n');
		const asked = await workflows(["ask", "--json"], { cwd: folder });
		const id = asked.id ?? "";
		expect([asked.code, await rootTasks(id, "demo")]).toEqual([3, [{ status: "terminal", outcome: "completed" }]]);

		const waited = await workflows(["wait", id, "--json"], { cwd: root });
		expect([waited.code, waited.stdout.at(-1)]).toEqual([3, asked.stdout.at(-1)]);
		expect(asked.stdout.at(-1)).toContain(`"runId":"${id}"`);
		const answered = await workflows(["resume", id, "--answer", "this", "--json"], { cwd: root });
		expect([answered.code, answered.stdout.at(-1)]).toEqual([
			0,
			JSON.stringify({ runId: id, state: "done", result: { code: 0 }, value: "this", report: ["this"] }),
		]);
		expect(Value.Check(OUTCOME, JSON.parse(asked.stdout.at(-1) ?? "null"))).toBe(true);
		expect(Value.Check(OUTCOME, JSON.parse(answered.stdout.at(-1) ?? "null"))).toBe(true);
		expect(await rootTasks(id, "demo")).toHaveLength(2);
	});

	it("gives the roles of the agents arg of the CLI and of the tool, above the tables and below the call", async () => {
		await mkdir(join(root, ".workflows"), { recursive: true });
		await writeFile(
			join(root, ".workflows", "agents.json"),
			JSON.stringify({ b: { model: "other/o-1", thinking: "low" }, c: { model: "other/o-1" } }),
		);

		const script = `await agent("Script: one", { as: "a" })
await agent("Script: two", { as: "b" })
await agent("Script: three", { as: "b", thinking: "low" })
await agent("Script: four", { as: "c", provider: "other", model: "o-1" })
await agent("Script: five", { as: "c" })
return "done"`;

		await writeFile(join(root, "x.js"), script);
		const agents = "*=anthropic/claude-opus-5-5:high, b=:minimal";

		const expected = [
			["anthropic", "claude-opus-5-5", "high"],
			["anthropic", "claude-opus-5-5", "minimal"],
			["anthropic", "claude-opus-5-5", "low"],
			["other", "o-1", "high"],
			["anthropic", "claude-opus-5-5", "high"],
		];

		const run = await workflows(["x.js", "--agents", agents], { cwd: root });
		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => [call.provider, call.model, call.thinking])).toEqual(expected);

		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			await tellAgent(`Script workflow: ${JSON.stringify({ script, args: { agents } })}`);
			expect((await nextResult(0)).isError).toBe(false);
			const calls = model.calls.filter((call) => call.prompt.startsWith("Script: "));
			expect(calls.map((call) => [call.provider, call.model, call.thinking])).toEqual(expected);
		} finally {
			await host.close();
		}
	});

	it("refuses a bad part of the agents arg before a run exists", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			await tellAgent(
				`Script workflow: ${JSON.stringify({ script: 'return "x"', args: { agents: "*=:high,b=opus" } })}`,
			);
			const result = await nextResult(0);
			expect(result.isError).toBe(true);
			expect(result.text).toContain("--agents 'b=opus' has a model that is not <provider>/<id>");
			expect(existsSync(runsOf(root)) ? await readdir(runsOf(root)) : []).toEqual([]);
		} finally {
			await host.close();
		}
	});

	it("gives the question of a waiting run, and continues the run with the answer", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			const script = 'const a = await input("Q?")\nreturn a';
			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			const waiting = await nextResult(0);
			const id = /^run (\S+) /.exec(waiting.text)?.[1] ?? "";
			expect([waiting.text, waiting.isError]).toEqual([
				`run ${id} waits for an answer: Q?; answer it with resume: "${id}" and answer: "<your answer>"`,
				false,
			]);
			await tellAgent(`Script workflow: ${JSON.stringify({ resume: id, answer: "yes" })}`);
			const answered = await nextResult(1);
			expect([answered.text, answered.isError]).toEqual([`run ${id} done, exit 0: "yes"\nyes`, false]);
		} finally {
			await host.close();
		}
	});

	it("cuts a finished text longer than 2000 bytes at a character, names the command that prints it, and keeps the report lines", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			// Its JSON has fewer than 2000 characters, but more than 2000 bytes.
			const script = 'return { text: "é".repeat(1100), report: ["first", "second"] }';
			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			const result = await nextResult(0);
			const id = /^run (\S+) /.exec(result.text)?.[1] ?? "";
			const lines = result.text.split("\n");
			const start = `run ${id} done, exit 0: {"text":"`;
			// The first line keeps 500 bytes at most, and a 2-byte é is never split.
			expect(lines[0]).toBe(start + "é".repeat(Math.floor((500 - start.length) / 2)));
			expect(lines[1]).toMatch(
				new RegExp(`^\\[… \\d+ bytes cut; the command workflows wait ${id} --json prints the whole result\\]$`),
			);
			// The value leaves its report key out: the report lines follow the summary.
			expect(lines[2]).toMatch(/^é+"\}$/);
			expect(lines.slice(3)).toEqual(["first", "second"]);
			expect(Buffer.byteLength(lines.slice(0, 3).join("\n"))).toBeLessThanOrEqual(2000);
			expect(result.isError).toBe(false);
		} finally {
			await host.close();
		}
	});

	it("keeps the first line and the end of a failed text of 100 KB, with the commands that show the rest, in the result and in the posted message", async () => {
		const host = await startHost("main", hostModel().models);
		const command = "head -c 100000 /dev/zero | tr '\\0' 'x' | fold -w 99 >&2; echo last >&2; exit 1";
		const script = `await sh(${JSON.stringify(["sh", "-c", command])})`;
		const x = "x".repeat(99);

		try {
			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			await until(async () => (await postedResults()).length === 1);
			const [posted] = await postedResults();
			const texts = [(await nextResult(0)).text, posted?.text ?? ""];

			for (const text of texts) {
				const id = /^run (\S+) /.exec(text)?.[1] ?? "";
				const lines = text.split("\n");
				expect(lines[0]).toMatch(
					new RegExp(
						`^run ${id} failed: sh -c failed: \\[… \\d+ bytes cut; workflows log ${id} ${id}/\\S+ shows the call\\]$`,
					),
				);
				expect(lines[1]).toMatch(
					new RegExp(
						`^\\[… \\d+ bytes cut; the command workflows log ${id} shows the run and its calls, and workflows log ${id} <call> prints the whole output of a call\\]$`,
					),
				);
				// The end starts at a line start: every line before the last one is whole.
				expect(new Set(lines.slice(2, -1))).toEqual(new Set([x]));
				// fold ends its last line of 100000 % 99 characters without a newline.
				expect(lines.at(-1)).toBe(`${x.slice(0, 100000 % 99)}last; continue it with resume: "${id}"`);
				expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2000);
				expect(Buffer.byteLength(text)).toBeGreaterThan(1900);
			}
		} finally {
			await host.close();
		}
	});

	it("cuts the error of a parent run that a child run with a long error failed, and names the root run in the cut line", async () => {
		await mkdir(join(root, "project"));
		const folder = addHost("demo", join(root, "project"));
		const scripts = join(folder, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		const command = "head -c 100000 /dev/zero | tr '\\0' 'x' | fold -w 99 >&2; echo last >&2; exit 1";
		await writeFile(join(scripts, "child.js"), `await sh(${JSON.stringify(["sh", "-c", command])})`);
		const host = await startHost("demo", hostModel().models);

		try {
			await tellAgent(`Script workflow: ${JSON.stringify({ script: 'await run("child")' })}`, "demo");
			const result = await nextResult(0, "demo");
			const id = /^run (\S+) /.exec(result.text)?.[1] ?? "";
			const lines = result.text.split("\n");

			// The cut note of the sh call names the root run and the call key of the child run.
			const note = new RegExp(
				`^run ${id} failed: .*sh -c failed: \\[… \\d+ bytes cut; workflows log ${id} (\\S+)/\\S+ shows the call\\]$`,
			).exec(lines[0] ?? "");

			expect(note?.[1]).toMatch(/^\d{8}T\d{6}-[0-9a-f]{8}$/);
			expect(note?.[1]).not.toBe(id);
			expect(lines[1]).toMatch(
				new RegExp(`^\\[… \\d+ bytes cut; the command workflows log ${id} shows the run and its calls, `),
			);
			expect(lines.at(-1)).toMatch(new RegExp(`^x+last; continue it with resume: "${id}"$`));
			expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(2000);
			expect(result.isError).toBe(true);
		} finally {
			await host.close();
		}
	});

	it("keeps a waiting question of 5000 bytes whole", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			const script = 'return await input("q".repeat(5000))';
			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			const waiting = await nextResult(0);
			const id = /^run (\S+) /.exec(waiting.text)?.[1] ?? "";
			expect(waiting.text).toBe(
				`run ${id} waits for an answer: ${"q".repeat(5000)}; answer it with resume: "${id}" and answer: "<your answer>"`,
			);
		} finally {
			await host.close();
		}
	});

	it("cuts a waiting question longer than 16000 bytes, and names the wait and log commands", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			const script = 'return await input("q".repeat(20000))';
			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			const waiting = await nextResult(0);
			const id = /^run (\S+) /.exec(waiting.text)?.[1] ?? "";
			const start = `run ${id} waits for an answer: `;
			const [head, cut, end, ...rest] = waiting.text.split("\n");
			expect(head).toBe(start + "q".repeat(500 - start.length));
			expect(cut).toMatch(
				new RegExp(
					`^\\[… \\d+ bytes cut; the command workflows wait ${id} --json prints the whole question, and workflows log ${id} <call> prints the whole output of a call\\]$`,
				),
			);
			expect(end).toMatch(new RegExp(`^q+; answer it with resume: "${id}" and answer: "<your answer>"$`));
			expect(rest).toEqual([]);
			expect(Buffer.byteLength(waiting.text)).toBeLessThanOrEqual(16000);
			expect(Buffer.byteLength(waiting.text)).toBeGreaterThan(15900);
		} finally {
			await host.close();
		}
	});

	it("bounds the long error of a failed sh in the --json outcome", async () => {
		const command = "head -c 100000 /dev/zero | tr '\\0' 'x' | fold -w 99 >&2; echo last >&2; exit 1";
		await writeFile(join(root, "x.js"), `await sh(${JSON.stringify(["sh", "-c", command])})`);
		const run = await workflows(["x.js", "--json"], { cwd: root });
		expect(run.code).toBe(1);
		const outcome = JSON.parse(run.stdout.at(-1) ?? "null");
		expect(outcome).toEqual({ runId: run.id, state: "failed", error: expect.stringMatching(/^sh -c failed: /) });
		expect(Value.Check(OUTCOME, outcome)).toBe(true);
		const head = "sh -c failed: ";
		expect(outcome.error).toMatch(
			new RegExp(`^${head}\\[… \\d+ bytes cut; workflows log ${run.id} ${run.id}/\\S+ shows the call\\]\n`),
		);
		expect(Buffer.byteLength(outcome.error)).toBeLessThanOrEqual(Buffer.byteLength(head) + OUTPUT_BYTES);
		expect(outcome.error.replaceAll("\n", "")).toMatch(/xlast$/);
	});

	it("gives no workflow tool to a subagent of a session at the depth limit, and starts no run", async () => {
		const call = JSON.stringify({ script: 'return "nested"' });
		await writeFile(
			join(root, "x.js"),
			`await session().ask(${JSON.stringify(`Script spawn: workflow: ${call}`)})\nawait sh("./gate.sh g")\nreturn "ok"`,
		);
		const pending = workflows(["x.js"], { cwd: root });
		const refusal = await nextResult(0);
		await writeFile(join(root, "g.open"), "");
		const run = await pending;
		expect([run.code, run.stdout.at(-1)]).toEqual([0, "ok"]);
		expect(refusal).toEqual({
			text: expect.stringContaining("Tool workflow is not available"),
			details: undefined,
			isError: true,
		});
		expect(await readdir(runsOf(root))).toEqual([run.id]);
	});

	it("names the run in the result of an Esc, and the run goes on in the host", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const script = `phase("a")\nawait sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nphase("b")\nlog("after")\nreturn "done"`;
			await tellAgent(`Script workflow: ${JSON.stringify({ script })}`);
			await reached("g");
			// The tool's running output reaches the store at most 100 ms after it is written, and the Esc result keeps it.
			await new Promise((resolve) => setTimeout(resolve, 300));
			await escAgent();
			// The run ends inside the stop window, so the CLI still writes stderr lines after the abort.
			await new Promise((resolve) => setTimeout(resolve, 100));
			await writeFile(join(root, "g.open"), "");
			const result = await nextResult(0);
			const id = /^run (\S+):/.exec(result.text)?.[1] ?? "";
			expect(result.text).toContain(
				`the run is detached and goes on in the harness host; follow it with resume: "${id}"`,
			);
			expect(result.isError).toBe(true);
			await until(async () => (await rootTasks(id))[0]?.status === "terminal");
			expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "completed" }]);
		} finally {
			await host.close();
		}
	});

	it("starts a run in the background, and posts its outcome once to the conversation when it ends", async () => {
		// The host agent of a host runs in its folder, so the inline script finds the `child` workflow of that folder.
		await mkdir(join(root, "project"));
		const folder = addHost("demo", join(root, "project"));
		const scripts = join(folder, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(
			join(scripts, "child.js"),
			`await sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "child"`,
		);
		const model = hostModel();
		const host = await startHost("demo", model.models);

		try {
			const script = 'const child = await run("child")\nreturn { report: ["ran", child] }';
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`, "demo");
			const started = await nextResult(0, "demo");
			const id = /^run (\S+) /.exec(started.text)?.[1] ?? "";
			expect([started.text, started.isError]).toEqual([
				`run ${id} started in the background; its result comes as a message in this conversation when it ends; follow it with resume: "${id}", or stop it with the command workflows stop ${id}`,
				false,
			]);
			await reached("g");
			expect(await postedResults("demo")).toEqual([]);
			const calls = model.calls.length;
			await writeFile(join(root, "g.open"), "");
			await until(async () => (await rootTasks(id, "demo"))[0]?.status === "terminal");
			await until(async () => model.count("result") === 1);
			expect(await postedResults("demo")).toEqual([
				{
					text: `run ${id} done, exit 0: {}\nran\nchild`,
					conversation: 1,
				},
			]);
			expect(model.calls.length).toBe(calls + 1);
		} finally {
			await host.close();
		}
	});

	it("gives the judge divergence of a ship in the text of the workflow tool", async () => {
		await repository(join(root, "project"));
		addHost("demo", join(root, "project"));
		const divergence = "The commit also fixes the README title.";
		const model = hostModel({ edits: ["# Demo\n\nHello world\n"], judge: { ...PASSING_JUDGE, divergence } });
		const host = await startHost("demo", model.models);

		try {
			const call = { name: "ship", args: { item: "Fix the README typo" } };
			await tellAgent(`Script workflow: ${JSON.stringify(call)}`, "demo");
			const { text, isError } = await nextResult(0, "demo");
			expect(isError).toBe(false);
			expect(text).toContain(`"status":"shipped"`);
			expect(text).toContain(`"divergence":${JSON.stringify(divergence)}`);
			expect(text).toContain(`"lessons":[]`);
		} finally {
			await host.close();
		}
	});

	it("gives the lessons of a ship and their report lines in the text of the workflow tool", async () => {
		await repository(join(root, "project"));
		addHost("demo", join(root, "project"));
		const lesson = { cue: "When a typo fix", lesson: "grep the repository, not one file.", evidence: "run:x #1" };
		const model = hostModel({ edits: ["# Demo\n\nHello world\n"], lessons: [lesson] });
		const host = await startHost("demo", model.models);

		try {
			const call = { name: "ship", args: { item: "Fix the README typo" } };
			await tellAgent(`Script workflow: ${JSON.stringify(call)}`, "demo");
			const { text, isError } = await nextResult(0, "demo");
			expect(isError).toBe(false);
			const lessons = JSON.parse(/"lessons":(\[[^\]]*\])/.exec(text)?.[1] ?? "null");
			expect(lessons).toEqual([{ ...lesson, evidence: expect.stringMatching(EVIDENCE) }]);
			expect(text.split("\n")).toContain(
				`  lesson When a typo fix: grep the repository, not one file. (${lessons[0].evidence})`,
			);
		} finally {
			await host.close();
		}
	});

	it("gives the lessons of a root rpi and their report lines in the text of the workflow tool", async () => {
		await repository(join(root, "project"));
		addHost("demo", join(root, "project"));
		const lesson = { cue: "When a typo fix", lesson: "grep the repository, not one file.", evidence: "run:x #1" };
		const model = hostModel({ edits: ["# Demo\n\nHello world\n"], lessons: [lesson] });
		const host = await startHost("demo", model.models);

		try {
			const call = { name: "rpi", args: { item: "Fix the README typo" } };
			await tellAgent(`Script workflow: ${JSON.stringify(call)}`, "demo");
			const { text, isError } = await nextResult(0, "demo");
			expect(isError).toBe(false);
			const lessons = JSON.parse(/"lessons":(\[[^\]]*\])/.exec(text)?.[1] ?? "null");
			expect(lessons).toEqual([{ ...lesson, evidence: expect.stringMatching(EVIDENCE) }]);
			expect(text.split("\n")).toContain(
				`  lesson When a typo fix: grep the repository, not one file. (${lessons[0].evidence})`,
			);
		} finally {
			await host.close();
		}
	});

	it("gives the lessons of a campaign and their report lines in the text of the workflow tool", async () => {
		await repository(join(root, "project"));
		addHost("demo", join(root, "project"));
		const lesson = { cue: "When a typo fix", lesson: "grep the repository, not one file.", evidence: "run:x #1" };
		const item = "# Fix the README typo\n\nThe README says wrold.";
		const model = hostModel({ items: [[item]], edits: ["# Demo\n\nHello world\n"], lessons: [lesson] });
		const host = await startHost("demo", model.models);

		try {
			const call = { name: "campaign", args: { goal: "# Fix the README\n\nFix the typo." } };
			await tellAgent(`Script workflow: ${JSON.stringify(call)}`, "demo");
			const { text, isError } = await nextResult(0, "demo");
			expect(isError).toBe(false);
			expect(text).toContain(`"status":"done"`);
			const lessons = JSON.parse(/"lessons":(\[[^\]]*\])/.exec(text)?.[1] ?? "null");
			expect(lessons).toEqual([{ ...lesson, evidence: expect.stringMatching(EVIDENCE) }]);
			expect(text.split("\n")).toContain(
				`  lesson When a typo fix: grep the repository, not one file. (${lessons[0].evidence})`,
			);
		} finally {
			await host.close();
		}
	});

	it("posts each end of a background run, also of a background resume that is aborted", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const script = `await sh(${JSON.stringify(`test -f ${root}/ok`)})\nawait sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "done"`;
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			const id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
			await until(async () => (await postedResults()).length === 1);
			await writeFile(join(root, "ok"), "");
			await tellAgent(`Script workflow: ${JSON.stringify({ resume: id, background: true })}`);
			expect((await nextResult(1)).text).toMatch(new RegExp(`^run ${id} started in the background`));
			await reached("g");
			const stopped = await workflows(["stop", id], { cwd: root, host });
			expect(stopped.code).toBe(0);
			await until(async () => (await postedResults()).length === 2);
			expect(await postedResults()).toEqual([
				{
					text: `run ${id} failed: sh exited with 1: test -f ${root}/ok; continue it with resume: "${id}"`,
					conversation: 1,
				},
				{
					text: `run ${id} aborted; continue it with resume: "${id}"`,
					conversation: 1,
				},
			]);
			expect(await rootTasks(id)).toEqual([
				{ status: "terminal", outcome: "failed" },
				{ status: "terminal", outcome: "aborted" },
			]);
		} finally {
			await host.close();
		}
	});

	it("posts nothing for a background resume from a terminal, which does not drive the run", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			const script = `await sh(${JSON.stringify(`test -f ${root}/ok`)})\nreturn "done"`;
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			const id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
			await until(async () => (await postedResults()).length === 1);
			await writeFile(join(root, "ok"), "");
			const resumed = await workflows(["resume", id, "--background", "--json"], { cwd: root, host });

			const line = JSON.stringify({
				runId: id,
				state: "running",
				follow: "started",
				workflow: "stdin",
				repository: await realpath(join(root, "home")),
				posts: false,
			});

			expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, line]]);
			await until(async () => (await rootTasks(id))[1]?.status === "terminal");
			expect(await rootTasks(id)).toEqual([
				{ status: "terminal", outcome: "failed" },
				{ status: "terminal", outcome: "completed" },
			]);
			expect((await postedResults()).map(({ text }) => text)).toEqual([
				`run ${id} failed: sh exited with 1: test -f ${root}/ok; continue it with resume: "${id}"`,
			]);
			expect((await inputsOf(id)).map(({ driver, notify }) => ({ driver, notify }))).toEqual([
				{ driver: "1", notify: "1" },
				{ driver: undefined, notify: undefined },
			]);
		} finally {
			await host.close();
		}
	});

	it("posts the end of a terminal background run once a conversation resumes it in the background", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			await writeFile(
				join(root, "flaky.js"),
				`await sh(${JSON.stringify(`test -f ${root}/ok`)})\nawait agent('Script respond: {"ok":true}', { schema: { type: "object" } })\nreturn "done"`,
			);
			const started = await workflows(["flaky.js", "--background", "--json"], { cwd: root, host });
			const id = started.id ?? "";

			const line = JSON.stringify({
				runId: id,
				state: "running",
				follow: "started",
				workflow: "flaky",
				repository: root,
				posts: false,
			});

			expect([started.code, started.stdout]).toEqual([0, [`run ${id}`, line]]);
			await until(async () => (await rootTasks(id))[0]?.status === "terminal");
			expect(await postedResults()).toEqual([]);
			await writeFile(join(root, "ok"), "");
			await tellAgent(`Script workflow: ${JSON.stringify({ resume: id, background: true })}`);
			expect((await nextResult(0)).text).toBe(
				`run ${id} started in the background; its result comes as a message in this conversation when it ends; follow it with resume: "${id}", or stop it with the command workflows stop ${id}`,
			);
			await until(async () => (await rootTasks(id))[1]?.status === "terminal");
			expect(await postedResults()).toEqual([{ text: `run ${id} done, exit 0: "done"\ndone`, conversation: 1 }]);
			// The sessions of the second task go under the conversation that drives it.
			expect(await lineages()).toEqual([{ root: "1", parent: "1", depth: 1 }]);
		} finally {
			await host.close();
		}
	});

	it("gives posts only to the conversation that drives a running task, at a background resume", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			const script = `await sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "done"`;
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			const id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
			await reached("g");
			process.env.HARNESS_HOST = "main";

			const postsOf = async (conversation: string) => {
				process.env.PI_SESSION_ID = conversation;
				const resumed = await workflows(["resume", id, "--background", "--json"], { cwd: root, host });
				const outcome: unknown = JSON.parse(resumed.stdout.at(-1) ?? "null");

				return [resumed.code, outcome];
			};

			expect(await postsOf("2")).toEqual([0, expect.objectContaining({ follow: "started", posts: false })]);
			expect(await postsOf("1")).toEqual([0, expect.objectContaining({ follow: "started", posts: true })]);
			await writeFile(join(root, "g.open"), "");
			await until(async () => (await postedResults()).length === 1);
			expect((await postedResults()).map(({ conversation }) => conversation)).toEqual([1]);
			expect((await inputsOf(id)).map(({ driver }) => driver)).toEqual(["1"]);
		} finally {
			await host.close();
		}
	});

	it("gives no driver to a resume from a conversation of another host", async () => {
		const host = await startHost("main", hostModel().models);

		try {
			await writeFile(join(root, "flaky.js"), `await sh(${JSON.stringify(`test -f ${root}/ok`)})\nreturn "done"`);
			const started = await workflows(["flaky.js"], { cwd: root, host });
			const id = started.id ?? "";
			expect(started.code).not.toBe(0);
			await writeFile(join(root, "ok"), "");
			process.env.HARNESS_HOST = "other";
			process.env.PI_SESSION_ID = "1";
			const resumed = await workflows(["resume", id, "--background", "--json"], { cwd: root, host });

			const line = JSON.stringify({
				runId: id,
				state: "running",
				follow: "started",
				workflow: "flaky",
				repository: root,
				posts: false,
			});

			expect([resumed.code, resumed.stdout]).toEqual([0, [`run ${id}`, line]]);
			await until(async () => (await rootTasks(id))[1]?.status === "terminal");
			expect(await postedResults()).toEqual([]);
			expect((await inputsOf(id)).map(({ driver }) => driver)).toEqual([undefined, undefined]);
		} finally {
			await host.close();
		}
	});

	it("posts nothing when the host stops, and posts once after the host starts again", async () => {
		const host = await startHost("main", hostModel().models);
		let id = "";

		try {
			const script = `await sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "done"`;
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
			await reached("g");
		} finally {
			await host.close();
		}

		expect(await postedResults()).toEqual([]);
		const model = hostModel();
		const again = await startHost("main", model.models);

		try {
			await writeFile(join(root, "g.open"), "");
			await until(async () => (await rootTasks(id))[0]?.status === "terminal");
			await until(async () => model.count("result") === 1);
			expect(await postedResults()).toEqual([{ text: `run ${id} done, exit 0: "done"\ndone`, conversation: 1 }]);
			expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "completed" }]);
		} finally {
			await again.close();
		}
	});

	it("gives no message to the conversation that stops its own background run", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const id = await gatedInBackground();
			const output = await inShell(`${CLI_COMMAND} stop ${id}`);
			expect(output).toContain(`aborted stdin; continue with: workflows resume ${id}`);
			expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "aborted" }]);
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			expect(resultPrompts(model)).toEqual([]);
			expect(await postedResults()).toEqual([]);
		} finally {
			await host.close();
		}
	});

	it("gives no message to the conversation that follows its background run to the end with a resume", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const id = await gatedInBackground();
			await tellAgent(`Script workflow: ${JSON.stringify({ resume: id })}`);
			await writeFile(join(root, "g.open"), "");
			expect((await nextResult(1)).text).toBe(`run ${id} done, exit 0: "done"\ndone`);
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			expect(resultPrompts(model)).toEqual([]);
			expect(await postedResults()).toEqual([]);
		} finally {
			await host.close();
		}
	});

	it("delivers the outcome of a background run of a Pi session in the reply of its answers request", async () => {
		const host = await startHost("main", hostModel().models);
		const deliveries: Delivery[] = [];
		process.env.HARNESS_HOST = "main";
		process.env.PI_SESSION_ID = "pi-session";
		const listener = listen("pi-session", deliveries);

		try {
			await writeFile(join(root, "quick.js"), 'return "done"');
			const started = await workflows(["quick.js", "--background", "--json"], { cwd: root, host });
			const id = started.id ?? "";
			expect(JSON.parse(started.stdout.at(-1) ?? "null")).toEqual(expect.objectContaining({ posts: true }));
			await until(async () => deliveries.length === 1);
			expect(deliveries).toEqual([
				{
					source: "entry",
					key: expect.stringMatching(new RegExp(`^${id}/\\d+$`)),
					text: `run ${id} done, exit 0: "done"\ndone`,
				},
			]);
			expect((await inputsOf(id)).map(({ driver, notify }) => ({ driver, notify }))).toEqual([
				{ driver: undefined, notify: "pi-session" },
			]);
		} finally {
			listener.close();
			await host.close();
		}
	});

	it("keeps the outcome for a Pi session that closed until it opens its answers request again", async () => {
		let host = await startHost("main", hostModel().models);
		const deliveries: Delivery[] = [];
		process.env.HARNESS_HOST = "main";
		process.env.PI_SESSION_ID = "pi-session";
		let id = "";

		try {
			const before = listen("pi-session", deliveries);
			const script = `await sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "done"`;
			await writeFile(join(root, "later.js"), script);
			id = (await workflows(["later.js", "--background", "--json"], { cwd: root, host })).id ?? "";
			await reached("g");
			before.close();
			await writeFile(join(root, "g.open"), "");
			await until(async () => (await rootTasks(id))[0]?.status === "terminal");
		} finally {
			await host.close();
		}

		expect(deliveries).toEqual([]);
		host = await startHost("main", hostModel().models);
		const after = listen("pi-session", deliveries);

		try {
			await until(async () => deliveries.length === 1);
			expect(deliveries.map(({ text }) => text)).toEqual([`run ${id} done, exit 0: "done"\ndone`]);
		} finally {
			after.close();
			await host.close();
		}
	});

	it("gives no message to the conversation that reads the end of its run with workflows show", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const id = await gatedInBackground();
			const output = await inShell(`${endRun(id)}; ${CLI_COMMAND} show ${id}`);
			expect(output).toContain(`\ndone\nrun ${id} done, exit 0: "done"\ndone`);
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			expect(resultPrompts(model)).toEqual([]);
			expect(await postedResults()).toEqual([]);
		} finally {
			await host.close();
		}
	});

	it("gives the outcome text in the field message of show --json, for the caller of the run only", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const id = await gatedInBackground();
			const show = `${CLI_COMMAND} show ${id} --json`;
			const output = await inShell(`${endRun(id)}; PI_SESSION_ID=2 ${show}; ${show}`);
			const shown = output.split("\n").flatMap((line) => (line.startsWith("{") ? [JSON.parse(line)] : []));
			expect(shown.map(({ message }) => message)).toEqual([undefined, `run ${id} done, exit 0: "done"\ndone`]);
			expect(shown.every((one) => Value.Check(SHOWN, one))).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			expect(resultPrompts(model)).toEqual([]);
		} finally {
			await host.close();
		}
	});

	it("prints no outcome text with show when the message of the run already came", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const script = 'return "done"';
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			const id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
			await until(async () => resultPrompts(model).length === 1);
			const output = await inShell(`${CLI_COMMAND} show ${id}; ${CLI_COMMAND} show ${id} --json`);
			const [shown, ...rest] = output.split("\n").flatMap((line) => (line.startsWith("{") ? [JSON.parse(line)] : []));
			expect([shown?.message, rest]).toEqual([undefined, []]);
			expect(output).not.toContain(`run ${id} done, exit 0`);
			expect(resultPrompts(model)).toEqual([`run ${id} done, exit 0: "done"\ndone`]);
		} finally {
			await host.close();
		}
	});

	it("keeps the message when another caller reads the run with show, or when the run still works", async () => {
		const model = hostModel();
		const host = await startHost("main", model.models);

		try {
			const id = await gatedInBackground();
			await inShell(`${CLI_COMMAND} show ${id}; ${endRun(id)}; PI_SESSION_ID=2 ${CLI_COMMAND} show ${id}`);
			await until(async () => resultPrompts(model).length === 1);
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			expect(resultPrompts(model)).toEqual([`run ${id} done, exit 0: "done"\ndone`]);
		} finally {
			await host.close();
		}
	});

	it("a failed end commit posts nothing, and the outcome that commits is the one posted", async () => {
		await setEntries({ workflows: fileURLToPath(new URL("failing-end-entry.ts", import.meta.url)) });
		const host = await startHost("main", hostModel().models);

		try {
			const script = `await sh(${JSON.stringify(`cd ${root} && ./gate.sh g`)})\nreturn "done"`;
			await tellAgent(`Script workflow: ${JSON.stringify({ script, background: true })}`);
			const id = /^run (\S+) /.exec((await nextResult(0)).text)?.[1] ?? "";
			await reached("g");
			failEnd.armed = true;
			await writeFile(join(root, "g.open"), "");
			await until(async () => (await rootTasks(id))[0]?.status === "terminal");
			expect(failEnd.armed).toBe(false);
			expect(await postedResults()).toEqual([
				{
					text: `run ${id} failed: the end did not commit; continue it with resume: "${id}"`,
					conversation: 1,
				},
			]);
			expect(await rootTasks(id)).toEqual([{ status: "terminal", outcome: "failed" }]);
		} finally {
			failEnd.armed = false;
			await host.close();
		}
	});
});
