import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	CustomEntry,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	ExtensionWidgetOptions,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { DefaultPackageManager, loadSkills, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { entriesPath } from "@vzlentin/harness/entries";
import { whichMultiplexer } from "@vzlentin/harness/multiplexer";
import type { TSchema } from "typebox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import extension, { type workflowTool } from "../pi/index.ts";
import workflowsEntry from "../src/entry.ts";
import type { Host } from "../src/run/version.ts";
import * as toolModule from "../src/tool.ts";
import { hostModel, restoreEnvironment, sandbox, startHost } from "./support.ts";

const run = promisify(execFile);

type WidgetFactory = (tui: TUI, theme: Theme) => Component;

type Tool = ReturnType<typeof workflowTool>;

let root: string;
let tool: Tool;

/** A fake `workflows` command: its behavior comes from its arguments, which it appends to `args.log`. */
const FAKE = `#!/bin/sh
echo "$@" >> args.log
echo "\${PI_SESSION_ID-none} \${HARNESS_HOST-none}" >> env.log
P=false; [ -n "$PI_SESSION_ID" ] && [ -n "$HARNESS_HOST" ] && P=true
case "$1 $3" in "resume --background") echo "run $2"; echo '{"runId":"'"$2"'","state":"running","follow":"started","workflow":"campaign","repository":"/repos/orda","posts":'"$P"'}'; exit 0 ;; esac
case "$1 $2" in "gated --background") echo "run 20261115T000000-cc000001"; echo '{"runId":"20261115T000000-cc000001","state":"running","follow":"started","workflow":"gated","repository":"/repos/harness","posts":'"$P"'}'; exit 0 ;; esac
case "$1 $2" in "cutbg --background"|"early --background")
	[ "$1" = cutbg ] && echo "run 20261116T000000-dd000001"
	trap 'exit 130' INT
	echo "started" >&2
	while :; do sleep 0.02; done ;;
esac
case " $* " in *" --background "*) echo "run rb"; echo '{"runId":"rb","state":"running","follow":"started","workflow":"ship","repository":"/repos/workflows","posts":'"$P"'}'; exit 0 ;; esac
case "$1" in
ok)
	echo "run r1"; echo '{"progress":["◉ item 1/2: one"]}' >&2
	echo '{"progress":["◉ item 1/2: one","  ◉ plan"]}' >&2; echo "warning: slow disk" >&2
	echo '{"progress":["◉ item 1/2: one","  ✓ plan","  judge failed","◉ item 2/2: two"]}' >&2
	echo '{"progress":["✓ item 1/2: one","  ✓ plan","  judge failed","✓ item 2/2: two"]}' >&2
	echo '{"runId":"r1","state":"done","result":{"code":0},"value":{"answer":42},"report":["{\\"answer\\":42}"]}' ;;
-)
	echo "run r2"; cat > stdin.js
	echo '{"runId":"r2","state":"done","result":{"code":0},"value":"from stdin","report":["from stdin"]}' ;;
long) echo "run r14"; x=$(printf '%2100s' '' | tr ' ' x); y=$(printf '%4100s' '' | tr ' ' x); echo '{"runId":"r14","state":"done","result":{"code":0},"value":"'"$x"'","report":["one","'"$y"'"]}' ;;
keys) echo "run r12"; echo '{"status":"s","progress":["◉ one"]}' >&2; echo '{"runId":"r12","state":"done","result":{"code":0},"value":1,"report":["one"]}' ;;
many|cutmany)
	echo "run r13"; i=1; while [ $i -le 150 ]; do echo "warning: $i" >&2; i=$((i + 1)); done
	[ "$1" = cutmany ] && exit 1
	echo '{"runId":"r13","state":"done","result":{"code":0},"value":1,"report":["one"]}' ;;
bad) echo "run r3"; echo '{"progress":["✗ one"]}' >&2; echo '{"runId":"r3","state":"failed","error":"boom"}'; exit 1 ;;
longbad) echo "run r15"; x=$(printf '%2100s' '' | tr ' ' x); echo '{"runId":"r15","state":"failed","error":"'"$x"'"}'; exit 1 ;;
slow)
	echo "run r4"
	trap 'echo '"'"'{"runId":"r4","state":"running","follow":"detached"}'"'"'; exit 130' INT
	echo "started" >&2
	while :; do sleep 0.02; done ;;
resume) echo "run $2"; touch fg-done; echo '{"runId":"'"$2"'","state":"done","result":{"code":0},"value":2,"report":["two"]}' ;;
aborted) echo "run r8"; echo '{"runId":"r8","state":"aborted"}'; exit 130 ;;
host) echo "run r9"; echo '{"runId":"r9","state":"running","follow":"host-stopped"}'; exit 1 ;;
cut) echo "run r11"; echo "workflows: lost the host" >&2; exit 1 ;;
invalid) echo "run r10"; echo '{"runId":"r10","state":"lost"}' ;;
usage) echo "workflows: unknown flag" >&2; exit 2 ;;
save)
	if [ "$3" = taken ]; then echo "workflows: a workflow taken exists; replace it with --force" >&2; exit 1; fi
	echo "$PWD/.workflows/scripts/$3.js" ;;
ship)
	echo "run r5"
	echo '{"runId":"r5","state":"done","result":{"status":"shipped","code":0},"value":{"status":"shipped","rounds":1,"head":"abc"},"report":["shipped Fix the README typo in 1 rounds, judge failed, abc"]}' ;;
campaign)
	echo "run r6"
	echo '{"runId":"r6","state":"done","result":{"status":"done","code":0},"value":{"status":"done","items":[]},"report":["done Fix the docs in 2 items, abc"]}' ;;
optimize)
	echo "run r7"
	echo '{"runId":"r7","state":"done","result":{"code":0},"value":{"wins":3,"items":4,"promoted":true,"overlay":{},"diff":"overlay.diff"},"report":["optimized ship: 3/4 wins, promoted, overlay.diff"]}' ;;
wait)
	echo "run $2"
	case "$2" in
	rb) echo '{"progress":["✓ plan"]}' >&2; echo '{"runId":"rb","state":"done","result":{"code":0},"value":1,"report":["one"]}' ;;
	failed) echo '{"progress":["✗ plan"]}' >&2; echo '{"runId":"failed","state":"failed","error":"boom"}'; exit 1 ;;
	longbad) x=$(printf '%2100s' '' | tr ' ' x); echo '{"runId":"longbad","state":"failed","error":"'"$x"'"}'; exit 1 ;;
	aborted) echo '{"runId":"aborted","state":"aborted"}'; exit 130 ;;
	gone) echo "workflows: no run gone" >&2; exit 4 ;;
	old) echo "warning: slow disk" >&2; echo "workflows: run old was saved by an earlier version of x and cannot be waited for" >&2; exit 4 ;;
	lost) echo "workflows: lost the host" >&2; exit 1 ;;
	recover)
		if [ -e recover-once ]; then
			echo '{"progress":["◉ plan"]}' >&2
			until [ -e end-recover ]; do sleep 0.02; done
			echo '{"runId":"recover","state":"done","result":{"code":0},"value":1,"report":["one"]}'
		else touch recover-once; echo "workflows: lost the host" >&2; exit 1; fi ;;
	sleepy) echo '{"runId":"sleepy","state":"running","follow":"host-stopped"}'; exit 1 ;;
	flaky)
		if [ -e flaky-once ]; then echo '{"runId":"flaky","state":"done","result":{"code":0},"value":1,"report":["one"]}'
		else touch flaky-once; echo '{"runId":"flaky","state":"running","follow":"host-stopped"}'; exit 1; fi ;;
	fg)
		until [ -e fg-done ]; do sleep 0.02; done
		echo '{"runId":"fg","state":"done","result":{"code":0},"value":2,"report":["two"]}' ;;
	long)
		trap 'touch detached; echo '"'"'{"runId":"long","state":"running","follow":"detached"}'"'"'; exit 130' INT
		touch waiting
		while :; do sleep 0.02; done ;;
	*-*)
		until [ -e "go-$2" ]; do sleep 0.02; done
		echo "warning: slow disk" >&2; echo '{"progress":["◉ item 2/5: x","  ◉ round 1: review"]}' >&2
		until [ -e "end-$2" ] || [ -e "status-$2" ]; do sleep 0.02; done
		[ -e "status-$2" ] && echo '{"progress":["◉ item 2/5: x","  ◉ round 1: review"],"status":"item 2/5 › round 1/3: review"}' >&2
		until [ -e "end-$2" ]; do sleep 0.02; done
		echo '{"runId":"'"$2"'","state":"done","result":{"code":0},"value":1,"report":["one"]}' ;;
	esac ;;
list)
	if [ -e list.fails ]; then echo "workflows: no harness host" >&2; exit 1; fi
	if [ -e runs.json ]; then cat runs.json; else echo '[]'; fi ;;
show) if [ -e show.json ]; then cat show.json; else echo "workflows: no run $2" >&2; exit 1; fi ;;
attach) case "$2" in *-bad) echo "workflows: run $2 has no session" >&2; exit 1 ;; esac ;;
*) exit 9 ;;
esac
`;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "workflows-extension-test-"));
	await writeFile(join(root, "workflows"), FAKE);
	tool = fakePi().registered;
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** The arguments of a call of the tool, which Pi checks against the tool's parameters. */
type Params = Parameters<Tool["execute"]>[1];

/** A result or an update of a call of the tool. */
type Result = Awaited<ReturnType<Tool["execute"]>>;

/** The arguments of a call while it streams, so any field can be missing. */
type PartialParams = {
	readonly name?: string;
	readonly script?: string;
	readonly resume?: string;
	readonly save?: { readonly runId?: string; readonly name?: string; readonly force?: boolean };
	readonly args?: { readonly [key: string]: JsonValue };
};

/** The session ID of the context of a tool call. */
const SESSION = "01a2-session";

/** The context of a tool call in `cwd`, in the session `SESSION`. */
const contextOf = (cwd: string) => {
	// SAFETY: `execute` of the workflow tool reads only `ctx.cwd` and `ctx.sessionManager.getSessionId()` of its context.
	return { cwd, sessionManager: { getSessionId: () => SESSION } } as Parameters<Tool["execute"]>[4];
};

/** The folder in the test directory whose host is `elsewhere`; every other directory is in the host `main`. */
const ELSEWHERE = "elsewhere";

/** The hosts of the tests: a directory under a folder `ELSEWHERE` is in the host `elsewhere`, any other in `main`. */
const hosts = {
	resolveHost: (_env: NodeJS.ProcessEnv, cwd: string) => (cwd.split("/").includes(ELSEWHERE) ? ELSEWHERE : "main"),
};

/** The `PI_SESSION_ID` and the `HARNESS_HOST` of each run of the fake command in `cwd`, or `none`. */
const envs = async (cwd: string) => (await readFile(join(cwd, "env.log"), "utf8")).trim().split("\n");

async function call(params: Params, signal?: AbortSignal) {
	const updates: string[] = [];
	const partials: Result[] = [];

	const onUpdate = (partial: Result) => {
		const [first] = partial.content;
		updates.push(first?.type === "text" ? first.text : "");
		partials.push(partial);
	};

	const result = await tool.execute("call-1", params, signal, onUpdate, contextOf(root));

	return { result, updates, partials };
}

// SAFETY: the renderers of the workflow tool call only `fg` and `bold` of the theme.
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;

/** The lines that the renderers draw for the call row and, when given, for `result`. */
function draw(args: PartialParams, result?: Result, isPartial = false): string[] {
	const components = [tool.renderCall(args, theme)];

	if (result !== undefined) components.push(tool.renderResult(result, { expanded: false, isPartial }, theme));

	return components.flatMap((component) => component.render(200).map((line) => line.trimEnd()));
}

type Api = Parameters<typeof extension>[0];

/** The Pi API of the fakes, which also records `sendMessage`, so a test can show that the extension posts nothing. */
type FakeApi = Api & Pick<ExtensionAPI, "sendMessage">;

type Message = Parameters<FakeApi["sendMessage"]>[0];

type MessageOptions = Parameters<FakeApi["sendMessage"]>[1];

type Command = Parameters<Api["registerCommand"]>[1];

/** The part of a context that the handlers of the extension read. */
type Context = Pick<ExtensionContext, "cwd" | "hasUI"> & {
	readonly ui: ExtensionUIContext | undefined;
	readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getEntries">;
};

type Handler = (event: { readonly type: string }, ctx: Context) => void | Promise<void>;

/** Whether `registered` is the tool of `workflowTool`, by its name, which is the only tool the extension registers. */
function isWorkflowTool<P extends TSchema, D, S>(
	registered: ToolDefinition<P, D, S>,
): registered is ToolDefinition<P, D, S> & Tool {
	return registered.name === "workflow";
}

/** A fake Pi API that records the calls of the extension, with the entries that `appendEntry` adds to the session. */
function fakePi(entries: CustomEntry[] = [], command = ["/bin/sh", join(root, "workflows")]) {
	const tools: Tool[] = [];
	const names: string[] = [];
	const commands = new Map<string, Command>();
	const handlers = new Map<string, Handler[]>();
	const messages: { message: Message; options: MessageOptions }[] = [];
	let id = entries.length;

	const on = (event: string, handler: Handler) => {
		handlers.set(event, [...(handlers.get(event) ?? []), handler]);
	};

	const pi: FakeApi = {
		registerTool: (registered) => {
			names.push(registered.name);

			if (isWorkflowTool(registered)) tools.push(registered);
		},
		registerCommand: (name, command) => commands.set(name, command),
		// SAFETY: `on` has one overload for each event, and the fake keeps every handler by its event name. The handlers
		// of the extension read only `ctx.cwd`, `ctx.hasUI`, `ctx.ui` and `ctx.sessionManager.getEntries()`, which `fire`
		// gives.
		on: on as Api["on"],
		sendMessage: (message, options) => messages.push({ message, options }),
		appendEntry: (customType, data) => {
			id += 1;
			entries.push({ type: "custom", customType, data, id: `e${id}`, parentId: null, timestamp: "" });
		},
	};

	void extension(pi, { command, tool: toolModule, hosts, whichMultiplexer });

	/** Fires `event` with a context in `root` whose session has `entries`, with `ui` when given. */
	const fire = async (event: string, ui?: ExtensionUIContext, hasUI = ui !== undefined) => {
		const ctx: Context = { cwd: root, hasUI, ui, sessionManager: { getEntries: () => entries } };

		for (const handler of handlers.get(event) ?? []) await handler({ type: event }, ctx);
	};

	/** Runs the command `name` with a context in `root` that has `ui`. */
	const runCommand = async (name: string, ui: ExtensionUIContext) => {
		// SAFETY: the `/workflows` command reads only `ctx.cwd` and `ctx.ui` of its context.
		const ctx = { cwd: root, hasUI: true, ui } as ExtensionCommandContext;
		await commands.get(name)?.handler("", ctx);
	};

	const [registered] = tools;

	if (registered === undefined) throw new Error("the extension registered no tool");

	return { names, registered, messages, entries, fire, runCommand };
}

/** A start entry of a background run, with `workflow` when it is given. */
const startEntry = (runId: string, cwd: string, workflow?: string): CustomEntry => ({
	type: "custom",
	customType: "workflow-background",
	data: workflow === undefined ? { runId, cwd } : { runId, cwd, workflow },
	id: `s-${runId}`,
	parentId: null,
	timestamp: "",
});

const endEntry = (runId: string): CustomEntry => ({
	type: "custom",
	customType: "workflow-background-end",
	data: { runId },
	id: `x-${runId}`,
	parentId: null,
	timestamp: "",
});

/**
 * A fake UI that records each `setWidget`, `select` and `notify` call and each read of its theme. `setWidget` calls a
 * factory with a fake TUI that counts `requestRender`, and keeps its component. Each `select` gives the line at the next
 * index that `choose` queued, or undefined when the index is undefined or the queue is empty.
 */
function fakeUi() {
	const widgets: [string, WidgetFactory, ExtensionWidgetOptions][] = [];
	let widget: Component | undefined;
	let renders = 0;
	const selects: [string, string[]][] = [];
	const notes: [string, string | undefined][] = [];
	const chosen: (number | undefined)[] = [];
	let reads = 0;

	const fake = {
		setWidget: (key: string, factory: WidgetFactory, options: ExtensionWidgetOptions) => {
			widgets.push([key, factory, options]);
			// SAFETY: the widget calls only `requestRender` of the TUI.
			const tui = { requestRender: () => (renders += 1) } as never;
			widget = factory(tui, theme);
		},
		select: async (title: string, lines: string[]) => {
			selects.push([title, lines]);

			const index = chosen.shift();

			return index === undefined ? undefined : lines[index];
		},
		notify: (message: string, type?: string) => {
			notes.push([message, type]);
		},
		get theme() {
			reads += 1;

			return theme;
		},
	};

	// SAFETY: the watcher calls `setWidget` only with a factory and its options, and its widget reads only the theme that
	// the factory gets. The `/workflows` command
	// calls only `select` with a title and lines, and `notify` with a message and a type.
	return {
		ui: fake as ExtensionUIContext,
		widgets,
		/** The lines of the widget at a width of 80, with the end of each line trimmed, as `Text` pads to the width. */
		lines: () => widget?.render(80).map((line) => line.trimEnd()),
		renders: () => renders,
		selects,
		notes,
		reads: () => reads,
		choose: (...indices: (number | undefined)[]) => {
			chosen.push(...indices);
		},
	};
}

const waits = async () =>
	(await readFile(join(root, "args.log"), "utf8").catch(() => ""))
		.split("\n")
		.filter((line) => line.startsWith("wait"));

describe("the workflow tool", () => {
	it("is the tool that the extension registers", () => {
		const pi = fakePi();
		expect(pi.names).toEqual(["workflow"]);
	});

	it("returns the structured result of a done run, with each stderr line as an update", async () => {
		const args = { path: "src", depth: 2, all: true, dry: false, tags: ["a"] };
		const { result, updates } = await call({ name: "ok", args });
		expect(result.structuredContent).toEqual({
			runId: "r1",
			state: "done",
			result: { code: 0 },
			value: { answer: 42 },
			report: ['{"answer":42}'],
		});
		expect(result.isError).toBeUndefined();
		expect(updates).toEqual(["◉ item 1/2: one", "◉ plan", "warning: slow disk", "◉ item 2/2: two", "✓ item 2/2: two"]);
		expect(await readFile(join(root, "args.log"), "utf8")).toBe('ok --path=src --depth=2 --all --tags=["a"] --json\n');
	});

	it("runs the command in the cwd of the call", async () => {
		const other = join(root, "other");
		await mkdir(other);
		const { result } = await call({ name: "ok", cwd: other });
		expect(result.structuredContent).toMatchObject({ runId: "r1", state: "done" });
		expect(await readFile(join(other, "args.log"), "utf8")).toBe("ok --json\n");
		expect(existsSync(join(root, "args.log"))).toBe(false);
	});

	it("refuses a cwd that is not an absolute directory, or with resume or save, and runs no command", async () => {
		const missing = join(root, "missing");
		await expect(call({ name: "ok", cwd: missing })).rejects.toThrow(`cwd is not a directory: ${missing}`);
		await writeFile(join(root, "file"), "");
		await expect(call({ name: "ok", cwd: join(root, "file") })).rejects.toThrow("cwd is not a directory");
		await expect(call({ name: "ok", cwd: "other" })).rejects.toThrow("cwd must be an absolute path: other");
		await expect(call({ resume: "r1", cwd: root })).rejects.toThrow("cwd works only with name or script");
		await expect(call({ save: { runId: "r2", name: "fix" }, cwd: root })).rejects.toThrow(
			"cwd works only with name or script",
		);
		expect(existsSync(join(root, "args.log"))).toBe(false);
	});

	it("refuses a command name, or a name that starts with -, and runs no command", async () => {
		await expect(call({ name: "sweep" })).rejects.toThrow("sweep is a command, not a workflow");
		await expect(call({ name: "-x" })).rejects.toThrow("-x is not a workflow name");
		expect(existsSync(join(root, "args.log"))).toBe(false);
	});

	it("sends a script on stdin, passes every argument as a flag", async () => {
		const script = await call({ script: "return 'hi'", args: { word: "a", all: true } });
		expect(script.result.structuredContent).toEqual({
			runId: "r2",
			state: "done",
			result: { code: 0 },
			value: "from stdin",
			report: ["from stdin"],
		});
		expect(await readFile(join(root, "stdin.js"), "utf8")).toBe("return 'hi'");

		const ship = await call({ name: "ship", serves: "item:12", args: { item: "Fix the README typo", rounds: 2 } });
		expect(ship.result.structuredContent).toEqual({
			runId: "r5",
			state: "done",
			result: { status: "shipped", code: 0 },
			value: { status: "shipped", rounds: 1, head: "abc" },
			report: ["shipped Fix the README typo in 1 rounds, judge failed, abc"],
		});

		const campaign = await call({
			name: "campaign",
			serves: "parley:docs-goal",
			args: { base: "develop", goal: "goal.md" },
		});

		expect(campaign.result.structuredContent).toEqual({
			runId: "r6",
			state: "done",
			result: { status: "done", code: 0 },
			value: { status: "done", items: [] },
			report: ["done Fix the docs in 2 items, abc"],
		});
		const optimize = await call({ name: "optimize", args: { workflow: "ship", limit: 4 } });
		expect(optimize.result.structuredContent).toEqual({
			runId: "r7",
			state: "done",
			result: { code: 0 },
			value: { wins: 3, items: 4, promoted: true, overlay: {}, diff: "overlay.diff" },
			report: ["optimized ship: 3/4 wins, promoted, overlay.diff"],
		});
		expect((await readFile(join(root, "args.log"), "utf8")).split("\n")).toEqual([
			"- --word=a --all --json",
			"ship --item=Fix the README typo --rounds=2 --serves=item:12 --json",
			"campaign --base=develop --goal=goal.md --serves=parley:docs-goal --json",
			"optimize --workflow=ship --limit=4 --json",
			"",
		]);
	});

	it("returns a failed run as an error result that keeps its data", async () => {
		const { result } = await call({ name: "bad" });
		expect(result.structuredContent).toEqual({ runId: "r3", state: "failed", error: "boom" });
		expect(result.isError).toBe(true);
	});

	it("detaches from the run with SIGINT on Esc, and says how to follow or stop it", async () => {
		const esc = new AbortController();
		const updates: string[] = [];

		const result = await tool.execute(
			"call-1",
			{ name: "slow" },
			esc.signal,
			(partial) => {
				const [first] = partial.content;
				const line = first?.type === "text" ? first.text : "";
				updates.push(line);

				if (line === "started") esc.abort();
			},
			contextOf(root),
		);

		expect(result.structuredContent).toEqual({ runId: "r4", state: "running", follow: "detached" });
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([
			{
				type: "text",
				text: 'run r4 detached and goes on in the harness host; follow it with resume: "r4", or stop it with the command workflows stop r4',
			},
		]);
		expect(updates).toEqual(["started"]);
	});

	it("returns an aborted run as an error result with the run ID to resume", async () => {
		const { result } = await call({ name: "aborted" });
		expect(result.structuredContent).toEqual({ runId: "r8", state: "aborted" });
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: 'run r8 aborted; continue it with resume: "r8"' }]);
	});

	it("returns a run whose host stopped as an error result that says how to follow it", async () => {
		const { result } = await call({ name: "host" });
		expect(result.structuredContent).toEqual({ runId: "r9", state: "running", follow: "host-stopped" });
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([
			{
				type: "text",
				text: 'the harness host of run r9 stopped; the run continues when the host starts again, so follow it with resume: "r9"',
			},
		]);
	});

	it("throws an outcome line that is not valid", async () => {
		await expect(call({ name: "invalid" })).rejects.toThrow(
			'workflows printed an outcome that is not valid: {"runId":"r10","state":"lost"}',
		);
	});

	it("draws the call line of each kind of call", () => {
		expect(draw({ name: "ship", args: { item: "# Fix the README typo\n\nMore text" } })).toEqual([
			"workflow ship Fix the README typo",
		]);
		expect(draw({ name: "ship", args: { item: "notes/fix-readme.md" } })).toEqual(["workflow ship fix-readme"]);
		expect(draw({ name: "campaign", args: { goal: "## Fix the docs\n\nAll of them" } })).toEqual([
			"workflow campaign Fix the docs",
		]);
		expect(draw({ name: "campaign", args: { goal: "goals/docs.md" } })).toEqual(["workflow campaign docs"]);
		expect(draw({ name: "campaign" })).toEqual(["workflow campaign"]);
		expect(draw({ name: "optimize", args: { workflow: "ship", items: "items" } })).toEqual(["workflow optimize ship"]);
		expect(draw({ name: "ok" })).toEqual(["workflow ok"]);
		expect(draw({ name: "fix", args: { depth: 2, path: "src/lib" } })).toEqual(["workflow fix src/lib"]);
		expect(draw({ name: "toString" })).toEqual(["workflow toString"]);
		expect(draw({ script: "return 1" })).toEqual(["workflow script"]);
		expect(draw({ resume: "r4" })).toEqual(["workflow resume r4"]);
		expect(draw({ save: { runId: "r2", name: "fix" } })).toEqual(["workflow save r2 fix"]);
		expect(draw({ save: { runId: "r2" } })).toEqual(["workflow save r2"]);
	});

	it("draws the last progress lines of the command, then the other stderr lines", async () => {
		const { partials } = await call({ name: "ok" });
		expect(draw({ name: "ok" }, partials[2], true)).toEqual([
			"workflow ok",
			"◉ item 1/2: one",
			"  ◉ plan",
			"warning: slow disk",
		]);
	});

	it("cuts a done text longer than 2000 bytes and a report line longer than 4000 bytes, and keeps both whole in the structured output", async () => {
		const { result } = await call({ name: "long" });
		// The text is `run r14 done, exit 0: "<2100 x>"`, 2124 bytes on one line: its first 500 bytes, the cut line, its end.
		const start = 'run r14 done, exit 0: "';
		const [content] = result.content;
		const text = content?.type === "text" ? content.text : "";
		const [head, cut, end, ...report] = text.split("\n");
		expect(head).toBe(`${start}${"x".repeat(500 - start.length)}`);

		const count = Number(
			/^\[… (\d+) bytes cut; the command workflows wait r14 --json prints the whole result\]$/.exec(cut ?? "")?.[1],
		);

		expect(end).toMatch(/^x+"$/);
		expect(500 + count + (end ?? "").length).toBe(2124);
		expect(Buffer.byteLength([head, cut, end].join("\n"))).toBeLessThanOrEqual(2000);
		expect(Buffer.byteLength([head, cut, end].join("\n"))).toBeGreaterThan(1990);
		expect(report).toEqual(["one", `${"x".repeat(3997)}…`]);
		expect(result.structuredContent).toEqual({
			runId: "r14",
			state: "done",
			result: { code: 0 },
			value: "x".repeat(2100),
			report: ["one", "x".repeat(4100)],
		});
	});

	it("cuts a failed text longer than 2000 bytes, names the log command, and keeps the whole error in the structured output", async () => {
		const { result } = await call({ name: "longbad" });
		const [content] = result.content;
		const text = content?.type === "text" ? content.text : "";
		const [head, cut, end, ...rest] = text.split("\n");
		const start = "run r15 failed: ";
		expect(head).toBe(`${start}${"x".repeat(500 - start.length)}`);
		expect(cut).toMatch(
			/^\[… \d+ bytes cut; the command workflows log r15 shows the run and its calls, and workflows log r15 <call> prints the whole output of a call\]$/,
		);
		expect(end).toMatch(/^x+; continue it with resume: "r15"$/);
		expect(rest).toEqual([]);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2000);
		expect(result.structuredContent).toEqual({ runId: "r15", state: "failed", error: "x".repeat(2100) });
		expect(result.isError).toBe(true);
	});

	it("takes a JSON line with progress as a progress line, whatever the order of its keys", async () => {
		const { result, updates } = await call({ name: "keys" });
		expect(updates).toEqual(["◉ one"]);
		expect(draw({ name: "keys" }, result)).toEqual(["workflow keys", "◉ one", "one"]);
	});

	it("keeps only the last 100 other stderr lines, in the steps and in the error text", async () => {
		const last = Array.from({ length: 100 }, (_, index) => `warning: ${index + 51}`);
		const { result } = await call({ name: "many" });
		expect(draw({ name: "many" }, result)).toEqual(["workflow many", ...last, "one"]);
		await expect(call({ name: "cutmany" })).rejects.toThrow(new Error(`run r13: ${last.join("\n")}`));
	});

	it("draws the report lines after the steps of a done run", async () => {
		const ok = await call({ name: "ok" });
		expect(draw({ name: "ok" }, ok.result)).toEqual([
			"workflow ok",
			"✓ item 1/2: one",
			"  ✓ plan",
			"  judge failed",
			"✓ item 2/2: two",
			"warning: slow disk",
			'{"answer":42}',
		]);

		const ship = await call({ name: "ship", args: { item: "Fix the README typo", rounds: 2 } });
		expect(draw({ name: "ship", args: { item: "Fix the README typo" } }, ship.result)).toEqual([
			"workflow ship Fix the README typo",
			"shipped Fix the README typo in 1 rounds, judge failed, abc",
		]);
	});

	it("draws a failed run with the failed step and the run ID to resume", async () => {
		const { result } = await call({ name: "bad" });
		expect(result.content).toEqual([{ type: "text", text: 'run r3 failed: boom; continue it with resume: "r3"' }]);
		expect(draw({ name: "bad" }, result)).toEqual([
			"workflow bad",
			"✗ one",
			'✗ run r3 failed: boom; continue it with resume: "r3"',
		]);
	});

	it("throws the stderr text when no run starts", async () => {
		await expect(call({ name: "usage" })).rejects.toThrow("workflows: unknown flag");
		const both = "give exactly one of name, script, resume or save";
		await expect(call({ name: "ok", resume: "r1" })).rejects.toThrow(both);
		await expect(call({ script: "return 1", save: { runId: "r2", name: "fix" } })).rejects.toThrow(both);
		await expect(call({ resume: "r1", serves: "item:3" })).rejects.toThrow("serves works only with name or script");
	});

	it("throws the stderr text after the run ID when the run started and the command gave no outcome", async () => {
		await expect(call({ name: "cut" })).rejects.toThrow(/^run r11: workflows: lost the host$/);
	});

	it("gives the question of a waiting run, and continues the run with the answer", async () => {
		const cwd = await sandbox();
		// The command runs as a child process, which finds the host of this process through HARNESS_HOST.
		process.env.HARNESS_HOST = "main";
		const host = await startHost("main", hostModel().models);
		const cli = [process.execPath, join(import.meta.dirname, "..", "src", "cli.ts")];
		const real = fakePi([], cli).registered;

		try {
			const script = 'const a = await input("Q?")\nreturn a';
			const waiting = await real.execute("call-1", { script }, undefined, undefined, contextOf(cwd));
			const [first] = waiting.content;
			const text = first?.type === "text" ? first.text : "";
			const id = /^run (\S+) /.exec(text)?.[1] ?? "";
			expect([text, waiting.isError]).toEqual([
				`run ${id} waits for an answer: Q?; answer it with resume: "${id}" and answer: "<your answer>"`,
				undefined,
			]);

			const answered = await real.execute(
				"call-2",
				{ resume: id, answer: "yes" },
				undefined,
				undefined,
				contextOf(cwd),
			);

			expect(answered.content).toEqual([{ type: "text", text: `run ${id} done, exit 0: "yes"\nyes` }]);
			expect(answered.structuredContent).toEqual({
				runId: id,
				state: "done",
				result: { code: 0 },
				value: "yes",
				report: ["yes"],
			});
		} finally {
			await host.close();
			restoreEnvironment();
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("saves the script of a run and returns the file", async () => {
		const file = join(await realpath(root), ".workflows", "scripts", "fix.js");
		const { result } = await call({ save: { runId: "r2", name: "fix" } });
		expect(result.structuredContent).toEqual({
			runId: "r2",
			state: "done",
			result: { code: 0 },
			value: { file },
			report: [file],
		});
		expect(result.content).toEqual([{ type: "text", text: `saved the script of run r2 as ${file}` }]);
		expect(draw({ save: { runId: "r2", name: "fix" } }, result)).toEqual(["workflow save r2 fix", file]);

		await call({ save: { runId: "r2", name: "fix", force: true } });
		await expect(call({ save: { runId: "r2", name: "taken" } })).rejects.toThrow(
			"workflows: a workflow taken exists; replace it with --force",
		);
		expect((await readFile(join(root, "args.log"), "utf8")).split("\n")).toEqual([
			"save r2 fix",
			"save r2 fix --force",
			"save r2 taken",
			"",
		]);
	});

	it("points to script.d.ts of its package in prompt guidelines of at most 1,000 characters", () => {
		const rules = (tool.promptGuidelines ?? []).map((rule) => `- ${rule}`).join("\n");
		expect(rules).toContain(join(import.meta.dirname, "..", "workflows", "script.d.ts"));
		expect(rules.length).toBeLessThanOrEqual(1000);
	});

	it("has the description, parameters and output schema of the tool of the harness host", () => {
		// SAFETY: the entry reads the host only when a tool call or a task runs, and this test runs neither.
		const [hostTool] = workflowsEntry({} as Host).extensions[0]?.tools ?? [];
		expect(hostTool?.description).toBe(tool.description);
		expect(hostTool?.parameters).toEqual(tool.parameters);
		expect(hostTool?.structuredOutputSchema).toEqual(tool.outputSchema);
	});

	it("tells the model in its description to start a run only when the user asks for it", () => {
		const rule =
			"Start or resume a run only when the user asks for that run in his message: a contract or a goal file is not a go.";

		// SAFETY: the entry reads the host only when a tool call or a task runs, and this test runs neither.
		const [hostTool] = workflowsEntry({} as Host).extensions[0]?.tools ?? [];
		expect(hostTool?.description).toContain(rule);
		expect(tool.description).toContain(rule);
	});
});

describe("a background run of the workflow tool", () => {
	it("returns started with the posts of the command, and ends the run with no message", async () => {
		const pi = fakePi();

		const result = await pi.registered.execute(
			"call-1",
			{ name: "ship", background: true },
			undefined,
			undefined,
			contextOf(root),
		);

		expect(result.structuredContent).toEqual({
			runId: "rb",
			state: "running",
			follow: "started",
			workflow: "ship",
			repository: "/repos/workflows",
			posts: true,
		});
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([
			{
				type: "text",
				text: 'run rb started in the background; its result comes as a message in this conversation when it ends; follow it with resume: "rb", or stop it with the command workflows stop rb',
			},
		]);
		expect(pi.entries.map((entry) => [entry.customType, entry.data])).toEqual([
			["workflow-background", { runId: "rb", cwd: root, workflow: "ship" }],
		]);
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		expect(pi.messages).toEqual([]);
		expect(pi.entries[1]?.customType).toBe("workflow-background-end");
		expect(pi.entries[1]?.data).toEqual({ runId: "rb" });
		expect(await readFile(join(root, "args.log"), "utf8")).toBe("ship --background --json\nwait rb --json\n");
	});

	it("follows a run that started in the cwd of the call from the directory of the session, and ends it", async () => {
		const other = join(root, "other");
		await mkdir(other);
		const id = "20261115T000000-cc000001";
		const pi = fakePi();
		const { ui, lines } = fakeUi();
		await pi.fire("session_start", ui);

		const call = { name: "gated", background: true, cwd: other };
		const result = await pi.registered.execute("call-1", call, undefined, undefined, contextOf(root));
		expect(result.structuredContent).toEqual({
			runId: id,
			state: "running",
			follow: "started",
			workflow: "gated",
			repository: "/repos/harness",
			posts: true,
		});
		expect(await readFile(join(other, "args.log"), "utf8")).toBe("gated --background --json\n");
		expect(pi.entries.map((entry) => [entry.customType, entry.data])).toEqual([
			["workflow-background", { runId: id, cwd: root, workflow: "gated" }],
		]);
		expect(lines()).toEqual([" workflows", " gated: harness cc000001 starting"]);

		// The wait of the fake runs in the directory of the session: it reads its `go-` and `end-` files there.
		await writeFile(join(root, `go-${id}`), "");
		await writeFile(join(root, `end-${id}`), "");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		await vi.waitFor(() => expect(lines()).toEqual([]));
		expect(pi.messages).toEqual([]);
		expect(await waits()).toEqual([`wait ${id} --json`]);
	});

	it("follows a background run from its run line, and ends it when the call is cut after that line", async () => {
		const id = "20261116T000000-dd000001";
		const pi = fakePi();
		const esc = new AbortController();

		const update = (partial: { content: { type: string; text?: string }[] }) => {
			if (partial.content[0]?.text === "started") esc.abort();
		};

		const call = { name: "cutbg", background: true };
		const execution = pi.registered.execute("call-1", call, esc.signal, update, contextOf(root));
		await expect(execution).rejects.toThrow(`run ${id}: started`);
		expect(pi.entries.map((entry) => [entry.customType, entry.data])).toEqual([
			["workflow-background", { runId: id, cwd: root, workflow: "cutbg" }],
		]);
		await vi.waitFor(async () => expect(await waits()).toEqual([`wait ${id} --json`]));

		await writeFile(join(root, `go-${id}`), "");
		await writeFile(join(root, `end-${id}`), "");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		expect(pi.entries[1]?.data).toEqual({ runId: id });
		expect(pi.messages).toEqual([]);
	});

	it("follows nothing when a background call is cut before its run line", async () => {
		const pi = fakePi();
		const esc = new AbortController();

		const update = (partial: { content: { type: string; text?: string }[] }) => {
			if (partial.content[0]?.text === "started") esc.abort();
		};

		const call = { name: "early", background: true };
		await expect(pi.registered.execute("call-1", call, esc.signal, update, contextOf(root))).rejects.toThrow();
		await sleep(100);
		expect(pi.entries).toEqual([]);
		expect(await waits()).toEqual([]);
	});

	it("ends a followed run with no message", async () => {
		for (const runId of ["rb", "failed", "aborted"]) {
			const pi = fakePi([startEntry(runId, root)]);
			await pi.fire("session_start");
			await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
			await sleep(100);
			expect(pi.entries[1]?.data).toEqual({ runId });
			expect(pi.messages).toEqual([]);
		}
	});

	it("watches each run of the session that has no end entry, once", async () => {
		const pi = fakePi([startEntry("rb", root), startEntry("aborted", root), endEntry("aborted")]);
		await pi.fire("session_start");
		await pi.fire("session_start");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(4));
		expect(await waits()).toEqual(["wait rb --json"]);
		expect(pi.entries[3]?.data).toEqual({ runId: "rb" });
	});

	it("ends a gone run with its error line as its reason", async () => {
		const pi = fakePi([startEntry("gone", root)]);
		await pi.fire("session_start");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		expect(pi.entries[1]?.data).toEqual({ runId: "gone", reason: "run gone: workflows: no run gone" });
		expect(pi.messages).toEqual([]);
		expect(await waits()).toEqual(["wait gone --json"]);
	});

	it("ends a run of another version with the last line of its error", async () => {
		const pi = fakePi([startEntry("old", root)]);
		await pi.fire("session_start");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		expect(pi.entries[1]?.data).toEqual({
			runId: "old",
			reason: "workflows: run old was saved by an earlier version of x and cannot be waited for",
		});
		expect(pi.messages).toEqual([]);
		expect(await waits()).toEqual(["wait old --json"]);
	});

	it("waits again after a wait that fails, and shows its error in the widget", async () => {
		const pi = fakePi([startEntry("lost", root)]);
		const { ui, lines } = fakeUi();
		await pi.fire("session_start", ui);
		await vi.waitFor(() =>
			expect(lines()).toEqual([" workflows", " ?: lost starting (run lost: workflows: lost the host)"]),
		);
		await vi.waitFor(async () => expect(await waits()).toEqual(["wait lost --json", "wait lost --json"]), {
			timeout: 3000,
		});
		expect(pi.messages).toEqual([]);
		expect(pi.entries).toHaveLength(1);
		await pi.fire("session_shutdown");
	});

	it("clears the error of a wait in the widget at the next progress line", async () => {
		const pi = fakePi([startEntry("recover", root)]);
		const { ui, lines } = fakeUi();
		await pi.fire("session_start", ui);
		await vi.waitFor(() =>
			expect(lines()).toEqual([" workflows", " ?: recover starting (run recover: workflows: lost the host)"]),
		);
		await vi.waitFor(() => expect(lines()).toEqual([" workflows", " ?: recover ◉ plan"]), { timeout: 3000 });
		await writeFile(join(root, "end-recover"), "");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
	});

	it("waits again after a wait that gives no end, and ends the run at the next outcome", async () => {
		const pi = fakePi([startEntry("flaky", root)]);
		await pi.fire("session_start");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2), { timeout: 3000 });
		expect(await waits()).toEqual(["wait flaky --json", "wait flaky --json"]);
		expect(pi.entries.map((entry) => entry.data)).toEqual([{ runId: "flaky", cwd: root }, { runId: "flaky" }]);
	});

	it("lets a foreground resume of a followed run give the outcome and end the run", async () => {
		const pi = fakePi([startEntry("fg", root)]);
		await pi.fire("session_start");
		await vi.waitFor(async () => expect(await waits()).toEqual(["wait fg --json"]));
		const result = await pi.registered.execute("call-1", { resume: "fg" }, undefined, undefined, contextOf(root));
		expect(result.structuredContent).toEqual({
			runId: "fg",
			state: "done",
			result: { code: 0 },
			value: 2,
			report: ["two"],
		});
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(pi.messages).toEqual([]);
		expect(pi.entries.map((entry) => entry.data)).toEqual([{ runId: "fg", cwd: root }, { runId: "fg" }]);
	});

	it("removes a run that a foreground resume ends while the watcher waits to retry", async () => {
		const pi = fakePi([startEntry("sleepy", root)]);
		const { ui, lines } = fakeUi();
		await pi.fire("session_start", ui);
		await vi.waitFor(async () => expect(await waits()).toEqual(["wait sleepy --json"]));
		expect(lines()).toEqual([" workflows", " ?: sleepy starting"]);
		await pi.registered.execute("call-1", { resume: "sleepy" }, undefined, undefined, contextOf(root));

		// The first retry comes after 1 s; the run leaves the widget before it.
		await vi.waitFor(() => expect(lines()).toEqual([]), { timeout: 500 });
		expect(pi.messages).toEqual([]);
		expect(pi.entries.map((entry) => entry.data)).toEqual([{ runId: "sleepy", cwd: root }, { runId: "sleepy" }]);
	});

	it("detaches the waits at shutdown, and records no end", async () => {
		const pi = fakePi([startEntry("long", root)]);
		await pi.fire("session_start");
		await vi.waitFor(() => readFile(join(root, "waiting")));
		await pi.fire("session_shutdown");
		await vi.waitFor(() => readFile(join(root, "detached")));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(pi.messages).toEqual([]);
		expect(pi.entries).toHaveLength(1);
	});

	it("sets the widget below the editor once, with a header and the step of a followed run, and draws no line after the run ends", async () => {
		const pi = fakePi();
		const { ui, widgets, lines, renders } = fakeUi();
		const id = "20261024T223428-bb814010";
		await pi.fire("session_start", ui);
		expect(widgets).toEqual([["workflows", expect.any(Function), { placement: "belowEditor" }]]);
		expect(lines()).toEqual([]);
		await pi.registered.execute("call-1", { resume: id, background: true }, undefined, undefined, contextOf(root));
		expect(renders()).toBeGreaterThan(0);
		await vi.waitFor(() => expect(lines()).toEqual([" workflows", " campaign: orda bb814010 starting"]));

		await writeFile(join(root, `go-${id}`), "");
		await vi.waitFor(() => expect(lines()).toEqual([" workflows", " campaign: orda bb814010 ◉ round 1: review"]));

		// The status of a progress line takes the place of its last line.
		await writeFile(join(root, `status-${id}`), "");
		await vi.waitFor(() =>
			expect(lines()).toEqual([" workflows", " campaign: orda bb814010 item 2/5 › round 1/3: review"]),
		);

		await writeFile(join(root, `end-${id}`), "");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(2));
		await vi.waitFor(() => expect(lines()).toEqual([]));
		expect(widgets).toHaveLength(1);
		expect(pi.messages).toEqual([]);
		expect(pi.entries[1]?.data).toEqual({ runId: id });
	});

	it("shows each run that a resume at start or a call follows, one line for each run under the header", async () => {
		const first = "20261024T223428-aaaa1111";
		const second = "20261024T223428-bb814010";
		const pi = fakePi([startEntry(first, root, "ship")]);
		const { ui, widgets, lines } = fakeUi();
		await pi.fire("session_start", ui);
		await pi.registered.execute("call-1", { resume: second, background: true }, undefined, undefined, contextOf(root));
		expect(lines()).toEqual([" workflows", " ship: aaaa1111 starting", " campaign: orda bb814010 starting"]);

		await writeFile(join(root, `go-${first}`), "");
		await writeFile(join(root, `end-${first}`), "");
		await vi.waitFor(() => expect(pi.entries).toHaveLength(3));
		await vi.waitFor(() => expect(lines()).toEqual([" workflows", " campaign: orda bb814010 starting"]));

		await writeFile(join(root, `go-${second}`), "");
		await writeFile(join(root, `end-${second}`), "");
		await vi.waitFor(() => expect(lines()).toEqual([]));
		expect(widgets).toHaveLength(1);
	});

	it("draws no widget without a UI", async () => {
		const pi = fakePi([startEntry("rb", root)]);
		const fake = fakeUi();
		await pi.fire("session_start", fake.ui, false);
		await pi.registered.execute("call-1", { name: "ship", background: true }, undefined, undefined, contextOf(root));
		const count = (type: string) => pi.entries.filter((entry) => entry.customType === type).length;
		await vi.waitFor(() => expect(count("workflow-background-end")).toBe(count("workflow-background")));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect([fake.widgets, fake.reads()]).toEqual([[], 0]);
	});

	it("asks for no redraw after shutdown", async () => {
		const pi = fakePi([startEntry("long", root, "ship")]);
		const { ui, lines, renders } = fakeUi();
		await pi.fire("session_start", ui);
		await vi.waitFor(() => readFile(join(root, "waiting")));
		expect(lines()).toEqual([" workflows", " ship: long starting"]);
		const drawn = renders();
		await pi.fire("session_shutdown");
		await vi.waitFor(() => readFile(join(root, "detached")));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(renders()).toBe(drawn);
	});

	it("runs the command with the session ID, and with the host of the session when the directory of the call has the same host", async () => {
		const other = join(root, "other");
		await mkdir(other);
		await call({ name: "ok" });
		await tool.execute("call-1", { name: "ok", cwd: other }, undefined, undefined, contextOf(root));
		expect(await envs(root)).toEqual([`${SESSION} main`]);
		expect(await envs(other)).toEqual([`${SESSION} main`]);
	});

	it("runs the command with no host when the directory of the call has another host, and keeps posts false", async () => {
		const elsewhere = join(root, ELSEWHERE);
		await mkdir(elsewhere);
		const params = { name: "ship", background: true, cwd: elsewhere };
		const result = await tool.execute("call-1", params, undefined, undefined, contextOf(root));
		expect(await envs(elsewhere)).toEqual([`${SESSION} none`]);
		expect(result.structuredContent).toEqual(expect.objectContaining({ runId: "rb", posts: false }));
		expect(result.content).toEqual([
			{
				type: "text",
				text: 'run rb started in the background; no message in this conversation gives its result; follow it with resume: "rb", or stop it with the command workflows stop rb',
			},
		]);
	});

	it("refuses background with save, and answer without resume, and runs no command", async () => {
		await expect(call({ save: { runId: "r2", name: "fix" }, background: true })).rejects.toThrow(
			"background works only with name, script or resume",
		);
		await expect(call({ name: "ok", answer: "y" })).rejects.toThrow("answer works only with resume");
		await expect(readFile(join(root, "args.log"), "utf8")).rejects.toThrow();
	});
});

describe("the /workflows command", () => {
	const good = "20261024T223428-aaaa1111";
	const bad = "20261024T223428-bad";
	const shipped = "20261023T120000-dddd4444";
	const old = "20261022T120000-eeee5555";

	const runs = [
		{ runId: good, workflow: "ship", title: "Fix the typo", state: "running", repository: null },
		{ runId: bad, workflow: "campaign", title: "Docs", state: "failed", repository: null },
		{
			runId: shipped,
			workflow: "ship",
			title: "Fix the docs",
			state: "done",
			result: { status: "shipped", code: 0 },
			repository: null,
		},
		{
			runId: old,
			workflow: "judge",
			title: "Judge",
			state: "done",
			result: { code: 1 },
			repository: null,
		},
	];

	const listed = [
		`${good}  ship  running  Fix the typo`,
		`${bad}  campaign  failed  Docs`,
		`${shipped}  ship  done, result shipped exit 0  Fix the docs`,
		`${old}  judge  done, exit 1  Judge`,
	];

	const commands = async () => (await readFile(join(root, "args.log"), "utf8")).split("\n").filter(Boolean);

	it("says that the host has no run, and shows no list", async () => {
		await rm(join(root, "runs.json"));
		const pi = fakePi();
		const fake = fakeUi();
		await pi.runCommand("workflows", fake.ui);
		expect([fake.notes, fake.selects]).toEqual([[["No workflow runs in this host", "info"]], []]);
	});

	it("gives the error of a list that fails", async () => {
		await writeFile(join(root, "list.fails"), "");
		const pi = fakePi();
		const fake = fakeUi();
		await pi.runCommand("workflows", fake.ui);
		expect([fake.notes, fake.selects]).toEqual([[["workflows: no harness host", "error"]], []]);
	});

	/** An agent of `show --agents --json` on the model `sonnet`. */
	const agent = (conversation: number, text: string, mark: string, depth = 0) => ({
		kind: "agent",
		depth,
		mark,
		text,
		phase: null,
		model: { provider: "anthropic", model: "sonnet" },
		asks: 1,
		conversation,
		startedAt: "2026-10-24T22:34:28.000Z",
		facts: "sonnet  1 ask  31s",
	});

	/** An agent of `show --agents --json` with no model. */
	const { model: _model, ...unmodelled } = { ...agent(2, 'You coordinate "a".', "✗"), facts: "1 ask  31s" };

	/**
	 * The run `good`: a planner, a coordinator with no model, two coordinators with the same label, the second of which
	 * works, and a child ship run with one agent.
	 */
	const shown = {
		runId: good,
		workflow: "mine",
		title: "Mine",
		state: "running",
		ended: false,
		agents: [
			{ kind: "phase", depth: 0, text: "plan" },
			agent(1, "You plan the fleet.", "✓"),
			{ kind: "phase", depth: 0, text: "work" },
			unmodelled,
			agent(3, 'You coordinate "b".', "◉"),
			agent(5, 'You coordinate "b".', "◉"),
			{ kind: "run", depth: 0, mark: "◉", text: "run ship 20261025T120045-cccc3333" },
			{ kind: "phase", depth: 1, text: "plan" },
			agent(4, "Plan the item.", "✓", 1),
		],
	};

	const labels = [
		"✓ You plan the fleet.  sonnet",
		'✗ You coordinate "a".',
		'◉ You coordinate "b".  sonnet',
		'◉ You coordinate "b".  sonnet  #5',
		"  ✓ Plan the item.  sonnet",
	];

	/** Runs `/workflows` with a fake UI whose selects take `indices`, and gives the fake. */
	const picked = async (...indices: (number | undefined)[]) => {
		const fake = fakeUi();
		fake.choose(...indices);
		await fakePi().runCommand("workflows", fake.ui);

		return fake;
	};

	/** The environment variables that tell the multiplexer that a process runs in. */
	const multiplexers = ["HC_TERMINAL_ID", "REX_BLOCK", "MULTIPLEXER"] as const;

	/** Runs `body` with only the multiplexer variables of `env` set, and restores the variables after. */
	const inTerminal = async (env: Partial<Record<(typeof multiplexers)[number], string>>, body: () => Promise<void>) => {
		const saved = multiplexers.map((variable) => [variable, process.env[variable]] as const);

		try {
			for (const variable of multiplexers) delete process.env[variable];

			Object.assign(process.env, env);
			await body();
		} finally {
			for (const [variable, old] of saved) {
				if (old === undefined) delete process.env[variable];
				else process.env[variable] = old;
			}
		}
	};

	beforeEach(async () => {
		await writeFile(join(root, "runs.json"), JSON.stringify(runs));
		await writeFile(join(root, "show.json"), JSON.stringify(shown));
	});

	it("picks a run, then one of its agents, labelled by depth, mark, text, model and a repeated conversation", async () => {
		const fake = await picked(0, undefined);

		expect(fake.selects).toEqual([
			["Show workflow run", listed],
			["Open an agent", labels],
		]);
		expect([await commands(), fake.notes]).toEqual([["list --json", `show ${good} --agents --json`], []]);
	});

	it("attaches to the picked agent in a pane of the multiplexer, or gives the command", async () => {
		await inTerminal({ HC_TERMINAL_ID: "t3" }, async () => {
			expect((await picked(0, 4)).notes).toEqual([]);
			expect((await picked(0, 3)).notes).toEqual([]);
		});

		await inTerminal({ REX_BLOCK: "b1" }, async () => {
			expect((await picked(0, 2)).notes).toEqual([]);
		});

		await inTerminal({ MULTIPLEXER: "rex" }, async () => {
			expect((await picked(0, 1)).notes).toEqual([]);
		});

		expect((await commands()).filter((line) => line.startsWith("attach"))).toEqual([
			`attach ${good} --conversation 4 --side`,
			`attach ${good} --conversation 5 --side`,
			`attach ${good} --conversation 3 --side`,
			`attach ${good} --conversation 2 --side`,
		]);

		await inTerminal({}, async () => {
			expect((await picked(0, 1)).notes).toEqual([
				[`Run in another terminal: workflows attach ${good} --conversation 2`, "info"],
			]);
			expect((await commands()).filter((line) => line.startsWith("attach"))).toHaveLength(4);
		});
	});

	it("says that a run with only phases and child runs has no agent, and shows no second list", async () => {
		const rows = shown.agents.filter((row) => row.kind !== "agent");
		await writeFile(join(root, "show.json"), JSON.stringify({ ...shown, agents: rows }));
		const fake = await picked(0, 0);
		expect([fake.notes, fake.selects.length]).toEqual([[[`Run ${good} has no agent`, "info"]], 1]);
	});

	it("gives the error of a show that fails or prints other JSON", async () => {
		await rm(join(root, "show.json"));
		const failed = await picked(0, 0);
		expect([failed.notes, failed.selects.length]).toEqual([[[`workflows: no run ${good}`, "error"]], 1]);

		await writeFile(join(root, "show.json"), "{}");
		const other = await picked(0, 0);
		expect(other.notes).toEqual([["workflows show did not print the expected JSON", "error"]]);
	});

	it("lists a run that never started, and opens no agent for it", async () => {
		const unstarted = "20261025T120000-ffff6666";
		await writeFile(
			join(root, "runs.json"),
			JSON.stringify([runs[0], { runId: unstarted, state: "unstarted", repository: null }]),
		);
		const fake = await picked(1);
		expect([fake.notes, fake.selects]).toEqual([
			[[`Run ${unstarted} never started: it has no agents`, "info"]],
			[["Show workflow run", [listed[0], `${unstarted}  unstarted`]]],
		]);
		expect(await commands()).toEqual(["list --json"]);
	});

	it("gives the error of a list that prints other output", async () => {
		await writeFile(join(root, "runs.json"), "not json");
		const fake = await picked();
		expect([fake.notes, fake.selects]).toEqual([[["workflows list did not print the expected JSON", "error"]], []]);
	});

	it("gives the error of an attach that fails", async () => {
		await writeFile(join(root, "runs.json"), JSON.stringify([runs[1]]));
		await writeFile(join(root, "show.json"), JSON.stringify({ ...shown, runId: bad }));

		await inTerminal({ HC_TERMINAL_ID: "t3" }, async () => {
			expect((await picked(0, 2)).notes).toEqual([
				[
					`workflows: run ${bad} has no session. Run in another terminal: workflows attach ${bad} --conversation 3`,
					"error",
				],
			]);
		});
	});
});

/**
 * The `node_modules` folder of a fake install of the Pi package, as npm installs it: `@vzlentin/pi-workflows` from
 * `pi/`, next to its dependency `@vzlentin/workflows` built from this checkout.
 */
let modules: string;
let installed: typeof extension;

/** Loads the installed extension without a command against a fake Pi, and gives the `workflow` tool that it registers. */
async function load(): Promise<Tool> {
	const tools: Tool[] = [];

	const pi: Api = {
		registerTool: (registered) => {
			if (isWorkflowTool(registered)) tools.push(registered);
		},
		registerCommand: () => {},
		on: () => () => {},
		appendEntry: () => {},
	};

	await installed(pi);
	const [registered] = tools;

	if (registered === undefined) throw new Error("the extension registered no tool");

	return registered;
}

describe("the installed extension", () => {
	const repo = join(import.meta.dirname, "..");
	let home: string;

	beforeAll(async () => {
		modules = join(realpathSync(await mkdtemp(join(tmpdir(), "workflows-install-"))), "node_modules");
		const workflows = join(modules, "@vzlentin", "workflows");
		const piWorkflows = join(modules, "@vzlentin", "pi-workflows");
		const vp = join(repo, "node_modules", "vite-plus", "bin", "vp");
		await run(process.execPath, [vp, "pack", "--out-dir", join(workflows, "dist")], { cwd: repo });
		await copyFile(join(repo, "package.json"), join(workflows, "package.json"));
		await symlink(join(repo, "workflows"), join(workflows, "workflows"));
		await symlink(join(repo, "node_modules"), join(workflows, "node_modules"));
		await mkdir(piWorkflows, { recursive: true });

		for (const file of await readdir(join(repo, "pi"))) {
			if (file.endsWith(".ts") || file === "package.json")
				await copyFile(join(repo, "pi", file), join(piWorkflows, file));
		}

		for (const name of ["@earendil-works", "typebox"])
			await symlink(join(repo, "node_modules", name), join(modules, name));
		({ default: installed } = await import(pathToFileURL(join(piWorkflows, "index.ts")).href));
	}, 60_000);

	afterAll(() => rm(dirname(modules), { recursive: true, force: true }));

	beforeEach(async () => {
		home = await sandbox();
	});

	afterEach(async () => {
		restoreEnvironment();
		await rm(home, { recursive: true, force: true });
	});

	it("runs dist/cli.js of its workflows dependency", async () => {
		const registered = await load();

		const called = registered.execute("call-1", { name: "nope" }, undefined, undefined, contextOf(home));

		// Only the CLI, after it read the scripts of the install, knows that no workflow has that name.
		await expect(called).rejects.toThrow("workflows: unknown command nope");
	});

	it("gives the tool of dist/tool.js of its workflows dependency", async () => {
		const registered = await load();
		expect(registered.description).toBe(toolModule.DESCRIPTION);
		expect(registered.parameters).toEqual(toolModule.PARAMETERS);
		expect(registered.promptGuidelines?.join("\n")).toContain(
			join(modules, "@vzlentin", "workflows", "workflows", "script.d.ts"),
		);
	});

	it("puts the .bin folder next to its workflows last on PATH, once for each load", async () => {
		process.env.PATH = ["/usr/bin", "/bin"].join(delimiter);
		await load();
		await load();

		expect((process.env.PATH ?? "").split(delimiter)).toEqual(["/usr/bin", "/bin", join(modules, ".bin")]);
	});

	it("sets the entry of harness to dist/entry.js of its workflows dependency", async () => {
		const entry = async () => JSON.parse(await readFile(entriesPath(), "utf8")).workflows;

		expect(await entry()).toBe(join(repo, "src", "entry.ts"));
		await load();
		expect(await entry()).toBe(join(modules, "@vzlentin", "workflows", "dist", "entry.js"));
	});
});

describe("the Pi package", () => {
	const read = (path: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", path), "utf8"));

	it("has the @earendil-works versions of its harness", () => {
		const earendil = (pkg: { dependencies: Record<string, string> }) =>
			Object.fromEntries(Object.entries(pkg.dependencies).filter(([name]) => name.startsWith("@earendil-works/")));

		expect(earendil(read("package.json"))).toEqual(earendil(read("node_modules/@vzlentin/harness/package.json")));
	});

	it("is @vzlentin/pi-workflows at the version of workflows, and brings workflows and pi-agents", () => {
		const pi = read("pi/package.json");
		const root = read("package.json");

		expect([
			pi.name,
			pi.private,
			pi.dependencies,
			pi.pi?.extensions,
			pi.pi?.skills,
			pi.keywords,
			pi.version,
			pi.repository?.url,
			pi.publishConfig?.access,
		]).toEqual([
			"@vzlentin/pi-workflows",
			undefined,
			{ "@vzlentin/workflows": root.version, "@vzlentin/pi-agents": "^0.7.0" },
			["./index.ts", "../pi-agents/index.ts", "./node_modules/@vzlentin/pi-agents/index.ts"],
			["./skills", "../pi-agents/skills", "./node_modules/@vzlentin/pi-agents/skills"],
			["pi-package"],
			root.version,
			root.repository.url,
			"public",
		]);

		// pi-agents and workflows share one harness: a released harness at the range of pi-agents, or a pinned commit.
		const harness: string = root.dependencies["@vzlentin/harness"];

		if (/^[\^~]?\d+\.\d+\.\d+$/.test(harness)) expect(harness).toBe(pi.dependencies["@vzlentin/pi-agents"]);
		else
			expect(harness).toMatch(/^(?:github:|git\+https:\/\/github\.com\/)Vzlentin\/harness(?:\.git)?#[0-9a-f]{7,40}$/);

		// release-please moves the dependency on workflows with the version.
		expect(read("release-please-config.json").packages["."]["extra-files"]).toContainEqual({
			type: "json",
			path: "pi/package.json",
			jsonpath: "$.dependencies['@vzlentin/workflows']",
		});
	});
});

/** The skills that Pi loads from the Pi packages `packages`, with the diagnostics of their load. */
async function skillsOf(root: string, packages: string[]) {
	const agentDir = join(root, "agent");
	const settingsManager = SettingsManager.inMemory({ packages });
	const resolved = await new DefaultPackageManager({ cwd: root, agentDir, settingsManager }).resolve();
	const skillPaths = resolved.skills.filter((skill) => skill.enabled).map((skill) => skill.path);
	const { skills, diagnostics } = loadSkills({ cwd: root, agentDir, skillPaths, includeDefaults: false });

	return { skillPaths, names: skills.map((skill) => skill.name), diagnostics };
}

describe("the skills of the Pi package", () => {
	const repo = join(import.meta.dirname, "..");
	let home: string;

	beforeEach(async () => {
		// The sandbox's HOME keeps the user's own skills out of Pi's resolve.
		home = realpathSync(await sandbox());
	});

	afterEach(async () => {
		restoreEnvironment();
		await rm(home, { recursive: true, force: true });
	});

	it("bring the workflows skill from a checkout", async () => {
		const { skillPaths, names } = await skillsOf(home, [join(repo, "pi")]);

		expect(skillPaths).toContain(join(repo, "pi", "skills", "workflows", "SKILL.md"));
		expect(names).toEqual(["workflows"]);
	});

	it("bring the skills of pi-agents next to it once, also when Pi's settings list pi-agents too", async () => {
		const scope = join(home, "npm", "node_modules", "@vzlentin");
		const piWorkflows = join(scope, "pi-workflows");
		const piAgents = join(scope, "pi-agents");
		await mkdir(piWorkflows, { recursive: true });
		await copyFile(join(repo, "pi", "package.json"), join(piWorkflows, "package.json"));
		await cp(join(repo, "pi", "skills"), join(piWorkflows, "skills"), { recursive: true });
		await mkdir(join(piAgents, "skills", "subagent"), { recursive: true });
		await writeFile(
			join(piAgents, "package.json"),
			JSON.stringify({ name: "@vzlentin/pi-agents", keywords: ["pi-package"], pi: { skills: ["./skills"] } }),
		);
		await writeFile(
			join(piAgents, "skills", "subagent", "SKILL.md"),
			"---\nname: subagent\ndescription: Spawn subagents.\n---\nSpawn subagents.\n",
		);

		const alone = await skillsOf(home, [piWorkflows]);
		const both = await skillsOf(home, [piWorkflows, piAgents]);

		expect([alone.names.toSorted(), alone.diagnostics]).toEqual([["subagent", "workflows"], []]);
		expect([both.names.toSorted(), both.diagnostics]).toEqual([["subagent", "workflows"], []]);
	});
});
