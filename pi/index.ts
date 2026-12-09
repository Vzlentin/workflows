/**
 * The Pi extension: the `workflow` tool and the `/workflows` command. Each run is a child process of the `workflows`
 * command of `@vzlentin/workflows`, the dependency of this package, so a run started in Pi is a normal run that
 * `workflows resume` also continues. The `.bin` folder that holds its `workflows` command goes last on `PATH`. The
 * session is the caller of the runs that it starts in its host, so the result of a background run comes through the
 * deliveries of the harness host: the extension posts nothing.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	RegisteredCommand,
	Theme,
	ThemeColor,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TUI } from "@earendil-works/pi-tui";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { Output, Saved, Steps, WorkflowCall, WorkflowOutcome } from "../src/tool.ts";

const WORKFLOWS_PACKAGE = "@vzlentin/workflows";

/** The tool module of the workflows package, `dist/tool.js`, or `src/tool.ts` in the tests. */
type ToolModule = typeof import("../src/tool.ts");

/** What the extension uses of the hosts module of harness: the host of a directory, as harness resolves it. */
type Hosts = Pick<typeof import("@vzlentin/harness/hosts"), "resolveHost">;

/** The arguments of a call while it streams, which Pi has not checked yet, so any field can be missing. */
type PartialCall = Omit<WorkflowCall, "save"> & { save?: Partial<NonNullable<WorkflowCall["save"]>> };

/**
 * The `details` of each update and of the result, so the steps draw the same after a reload. `steps` are the progress
 * lines that the command drew last, then any other stderr line, such as a warning.
 */
function detailsOf(tool: ToolModule) {
	return Type.Object({ steps: Type.Array(Type.String()), outcome: Type.Optional(tool.OUTCOME) });
}

type WorkflowDetails = Static<ReturnType<typeof detailsOf>>;

/** The part of the details that a result of an older session must have to draw its steps. */
const STEPS = Type.Object({ steps: Type.Array(Type.String()) });

/** The entry that a background call records, so a later start of the session watches the run again. */
const STARTED_ENTRY = Type.Object({
	type: Type.Literal("custom"),
	customType: Type.Literal("workflow-background"),
	/** Without `workflow`, the widget shows `?` for the run; without `repository`, it shows no repository. */
	data: Type.Object({
		runId: Type.String(),
		cwd: Type.String(),
		workflow: Type.Optional(Type.String()),
		repository: Type.Optional(Type.String()),
	}),
});

/**
 * The entry that the watcher records after a wait gave the end of a background run, or after a call of the tool gave
 * it. `reason` is the last error line of a run that `wait` can never follow, which
 * ended with no outcome.
 */
const ENDED_ENTRY = Type.Object({
	type: Type.Literal("custom"),
	customType: Type.Literal("workflow-background-end"),
	data: Type.Object({ runId: Type.String(), reason: Type.Optional(Type.String()) }),
});

/** The first wait between two waits of a background run that gave no end, and the longest one, in ms. */
const RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

/** The result of a `save` call. */
function savedOf({ text, outcome }: Saved): AgentToolResult<WorkflowDetails> {
	return { content: [{ type: "text", text }], details: { steps: [], outcome }, structuredContent: outcome };
}

function resultOf(tool: ToolModule, outcome: WorkflowOutcome, steps: string[]): AgentToolResult<WorkflowDetails> {
	const result: AgentToolResult<WorkflowDetails> = {
		content: [{ type: "text", text: tool.outcomeText(outcome) }],
		details: { steps, outcome },
		structuredContent: outcome,
	};

	if (!tool.succeeded(outcome)) result.isError = true;

	return result;
}

/**
 * `<name> <slug>`, `<name>`, `script`, `resume <run-id>` or `save <run-id> <name>`. The slug comes from the first
 * string argument. The arguments can be partial while the call streams.
 */
function callLabel({ name, script, resume, save, args }: PartialCall): string {
	if (resume !== undefined) return `resume ${resume}`;

	if (save !== undefined) return ["save", save.runId, save.name].filter((word) => word !== undefined).join(" ");

	if (script !== undefined) return "script";
	const item = Object.values(args ?? {}).find((value) => Value.Check(Type.String(), value));

	if (item === undefined) return name ?? "";

	if (item.endsWith(".md")) return `${name} ${basename(item, ".md")}`;
	const line = item.split("\n").find((candidate) => candidate.trim() !== "") ?? "";

	return `${name} ${line.replace(/^#+/, "").trim().slice(0, 40)}`;
}

/** The theme color of each mark of a progress line. */
const MARKS = new Map<string, ThemeColor>([
	["✓", "success"],
	["◉", "accent"],
	["✗", "error"],
	["·", "dim"],
]);

/**
 * The progress lines as the command drew them, with themed marks, then the report lines of a run that is `done` or
 * `waiting`, a line for a run that started in the background, or the summary of a run that failed, was aborted or
 * orphaned, or that the command detached from or whose host stopped.
 */
function detailLines(
	tool: ToolModule,
	steps: readonly string[],
	outcome: WorkflowOutcome | undefined,
	theme: Theme,
): string[] {
	const lines = steps.map((step) => {
		const [, indent = "", mark, text = step] = /^(\s*)(?:([✓◉✗·]) )?(.*)$/.exec(step) ?? [];
		const color = MARKS.get(mark ?? "");
		const shown = mark === undefined || color === undefined ? "" : `${theme.fg(color, mark)} `;

		return `${indent}${shown}${theme.fg("muted", text)}`;
	});

	if (outcome === undefined) return lines;

	if (outcome.state === "done" || outcome.state === "waiting") return [...lines, ...outcome.report];

	if (outcome.state === "running" && outcome.follow === "started") {
		return [...lines, `${theme.fg("accent", "◉")} started in the background`];
	}

	return [...lines, theme.fg("error", `✗ ${tool.summary(outcome)}`)];
}

/**
 * The environment of a command of the session of `ctx` in `directory`: Pi's environment, with `PI_SESSION_ID` set to
 * the session ID, so the session is the caller of the runs of the command, and with `HARNESS_HOST` set to the host of
 * the directory of the session when it is also the host of `directory`. Otherwise it has no `HARNESS_HOST`, so a run
 * has no caller and its result comes in no message.
 */
function sessionEnv(hosts: Hosts, ctx: ExtensionContext, directory: string): NodeJS.ProcessEnv {
	const { HARNESS_HOST: _host, ...env } = process.env;
	const host = hosts.resolveHost(process.env, ctx.cwd);
	const session = { ...env, PI_SESSION_ID: ctx.sessionManager.getSessionId() };

	return hosts.resolveHost(process.env, directory) === host ? { ...session, HARNESS_HOST: host } : session;
}

/**
 * The `workflow` tool, which runs `command` with the environment of `sessionEnv`, and gives `watcher` each run that it
 * started in the background.
 */
export function workflowTool(command: readonly string[], watcher: Watcher, tool: ToolModule, hosts: Hosts) {
	return {
		name: tool.TOOL_NAME,
		label: "Workflow",
		description: tool.DESCRIPTION,
		promptGuidelines: tool.GUIDELINES,
		parameters: tool.PARAMETERS,
		outputSchema: tool.OUTCOME,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { args, cwd: directory } = await tool.commandOf(params, ctx.cwd);

			if (params.save !== undefined) {
				const output = await tool.runCli(command, args, directory, { signal });

				return savedOf(tool.savedOutcome(output, params.save.runId));
			}

			const steps = new tool.Steps();

			const call: Promise<WorkflowOutcome> = tool
				.runCli(command, args, directory, {
					env: sessionEnv(hosts, ctx, directory),
					stdin: params.script,
					signal,
					// The follow of a background run starts at its run line, so a call that is cut after it still shows its step.
					// Readline gives the lines after this statement, so `call` is set when this runs.
					run:
						params.background === true
							? (runId) => {
									watcher.started(runId, { cwd: ctx.cwd, workflow: params.name });
									watcher.foreground(runId, call);
								}
							: undefined,
					steps,
					stderr: (text) => {
						onUpdate?.({ content: [{ type: "text", text }], details: { steps: steps.lines } });
					},
				})
				.then((output) => tool.outcomeOf(output));

			if (params.resume !== undefined) watcher.foreground(params.resume, call);
			const outcome = await call;

			// The CLI finds a run by its ID from any directory, so the wait runs in the session's, also for a call with `cwd`.
			// The watcher follows the run since the run line, so the outcome only fills its workflow and repository.
			if (outcome.state === "running" && outcome.follow === "started") {
				const { runId, workflow, repository } = outcome;
				watcher.described(runId, { workflow, repository });
			}

			return resultOf(tool, outcome, steps.lines);
		},
		renderCall(args: PartialCall, theme: Theme) {
			return new Text(theme.fg("toolTitle", theme.bold("workflow ")) + theme.fg("accent", callLabel(args)), 0, 0);
		},
		renderResult(result, _options, theme) {
			// A result of an older session, or of a call that failed before a run existed, has no details.
			const { details } = result;

			if (!Value.Check(STEPS, details)) {
				const [first] = result.content;

				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}

			const outcome = Value.Check(tool.OUTCOME, details.outcome) ? details.outcome : undefined;

			return new Text(detailLines(tool, details.steps, outcome, theme).join("\n"), 0, 0);
		},
	} satisfies ToolDefinition<ToolModule["PARAMETERS"], WorkflowDetails>;
}

/** The multiplexer that a process with the environment `env` runs in, as `whichMultiplexer` of harness tells. */
type WhichMultiplexer = (typeof import("@vzlentin/harness/multiplexer"))["whichMultiplexer"];

/**
 * The stdout of `workflows list --json`, as far as the `/workflows` command reads it: started runs, and runs that never
 * started, with no workflow.
 */
const LISTED = Type.Array(
	Type.Union([
		Type.Object({
			runId: Type.String(),
			workflow: Type.String(),
			state: Type.String(),
			result: Type.Optional(Type.Object({ status: Type.Optional(Type.String()), code: Type.Integer() })),
			title: Type.String(),
		}),
		Type.Object({ runId: Type.String(), state: Type.Literal("unstarted"), repository: Type.Null() }),
	]),
);

/** The value of the JSON stdout of `workflows <subcommand>`, checked against `schema`, or the error to show. */
function jsonOf<T extends TSchema>(output: Output, subcommand: string, schema: T): Static<T> | string {
	if (output.code !== 0) return output.stderr.join("\n") || `workflows ${subcommand} exited with ${output.code}`;
	const invalid = `workflows ${subcommand} did not print the expected JSON`;

	try {
		const value: unknown = JSON.parse(output.stdout.join("\n"));

		return Value.Check(schema, value) ? value : invalid;
	} catch {
		return invalid;
	}
}

/**
 * The stdout of `workflows show <run-id> --agents --json`, as far as the `/workflows` command reads it: the agents, and
 * the phase lines and child runs between them.
 */
export const AGENT_ROWS = Type.Object({
	agents: Type.Array(
		Type.Union([
			Type.Object({
				kind: Type.Literal("agent"),
				depth: Type.Number(),
				mark: Type.String(),
				text: Type.String(),
				model: Type.Optional(Type.Object({ model: Type.String() })),
				conversation: Type.Number(),
			}),
			Type.Object({ kind: Type.Union([Type.Literal("phase"), Type.Literal("run")]) }),
		]),
	),
});

/** An agent row of `workflows show --agents --json`. */
type AgentRow = Extract<Static<typeof AGENT_ROWS>["agents"][number], { kind: "agent" }>;

/**
 * The lines of the agents for the `Open an agent` list, each with its conversation: `<indent><mark> <text>  <model>`,
 * with two spaces of indent for each depth of child runs, `<model>` the model ID, and no `  <model>` for an agent
 * without a model. A line that is the same as a line above it ends with `  #<conversation>`, so each line is distinct.
 */
function agentLines(agents: readonly AgentRow[]): Map<string, number> {
	const lines = new Map<string, number>();

	for (const { depth, mark, text, model, conversation } of agents) {
		const line = `${"  ".repeat(depth)}${mark} ${text}${model === undefined ? "" : `  ${model.model}`}`;
		lines.set(lines.has(line) ? `${line}  #${conversation}` : line, conversation);
	}

	return lines;
}

/** Lets the user pick one of the lines of `options` under `title`, and gives its value, or nothing on Escape. */
async function pick<T>(ui: ExtensionUIContext, title: string, options: Map<string, T>): Promise<T | undefined> {
	const chosen = await ui.select(title, [...options.keys()]);

	return chosen === undefined ? undefined : options.get(chosen);
}

/**
 * The `/workflows` command: it lists the runs of the host with `workflows list --json`, lets the user pick a run,
 * then one of its agents from `workflows show --agents --json`, and opens that agent with `workflows attach
 * --conversation --side` in a pane of the multiplexer when `whichMultiplexer` says that Pi runs in one, or says how to
 * attach from another terminal.
 */
export function workflowsCommand(command: readonly string[], whichMultiplexer: WhichMultiplexer, tool: ToolModule) {
	return {
		description:
			"Pick a workflow run of this host, then one of its agents, and attach to it in a pane of the multiplexer",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const runs = jsonOf(await tool.runCli(command, ["list", "--json"], ctx.cwd), "list", LISTED);

			if (Value.Check(Type.String(), runs)) {
				ctx.ui.notify(runs, "error");

				return;
			}

			if (runs.length === 0) {
				ctx.ui.notify("No workflow runs in this host", "info");

				return;
			}

			const run = await pick(
				ctx.ui,
				"Show workflow run",
				new Map(
					runs.map((row) => [
						"workflow" in row
							? `${row.runId}  ${row.workflow}  ${tool.stateText(row.state, row.result)}  ${row.title}`
							: `${row.runId}  unstarted`,
						row,
					]),
				),
			);

			if (run === undefined) return;
			const { runId } = run;

			if (!("workflow" in run)) {
				ctx.ui.notify(`Run ${runId} never started: it has no agents`, "info");

				return;
			}

			const shown = jsonOf(
				await tool.runCli(command, ["show", runId, "--agents", "--json"], ctx.cwd),
				"show",
				AGENT_ROWS,
			);

			if (Value.Check(Type.String(), shown)) {
				ctx.ui.notify(shown, "error");

				return;
			}

			const agents = shown.agents.flatMap((row) => (row.kind === "agent" ? [row] : []));

			if (agents.length === 0) {
				ctx.ui.notify(`Run ${runId} has no agent`, "info");

				return;
			}

			const conversation = await pick(ctx.ui, "Open an agent", agentLines(agents));

			if (conversation === undefined) return;
			const attach = ["attach", runId, "--conversation", String(conversation)];
			const hint = `Run in another terminal: workflows ${attach.join(" ")}`;

			// `workflows attach --side` opens a pane only in a multiplexer, and else fails.
			if (whichMultiplexer(process.env) === undefined) {
				ctx.ui.notify(hint, "info");

				return;
			}

			const output = await tool.runCli(command, [...attach, "--side"], ctx.cwd);

			if (output.code !== 0) ctx.ui.notify(`${output.stderr.join("\n")}. ${hint}`, "error");
		},
	} satisfies Omit<RegisteredCommand, "name" | "sourceInfo">;
}

type Api = Pick<ExtensionAPI, "registerTool" | "registerCommand" | "on" | "appendEntry">;

/**
 * What the start entry of a background run gives: the directory of the session, and the workflow name and the
 * repository of the run, when known.
 */
type Background = {
	readonly cwd: string;
	readonly workflow?: string | undefined;
	readonly repository?: string | undefined;
};

/**
 * A run that the watcher follows: its ID, its directory, its workflow name, or `?` when unknown, its repository when
 * known, its steps, the controller that is aborted when its end entry is recorded, and the foreground call of the tool
 * that resumes it.
 */
type Followed = {
	readonly runId: string;
	readonly cwd: string;
	workflow: string;
	repository?: string | undefined;
	readonly steps: Steps;
	readonly done: AbortController;
	foreground?: Promise<void>;
	/** The last line of the error of the last wait, until a progress line comes. */
	error?: string | undefined;
};

/**
 * What one `workflows wait` gave: its exit code when the command ran, and its outcome, or the error of the command or of
 * its output.
 */
type Waited = { readonly code?: number | null; readonly outcome?: WorkflowOutcome; readonly error?: string };

/** Whether `outcome` is the end of a run. */
function ended(outcome: WorkflowOutcome | undefined): outcome is WorkflowOutcome {
	return outcome !== undefined && outcome.state !== "running";
}

/**
 * Follows the background runs of a session with `workflows wait`, for the widget, and posts nothing: the result of a
 * run comes through the deliveries of the harness host. When a wait gives the end of a run, the watcher records the
 * end entry of the run and stops to follow it. A wait that gives no end, such as a detached run or a host that
 * stopped, runs again after 1 s, then twice as long each time, up to 60 s, and the widget shows the last line of its
 * error until a progress line comes. A run that `wait` can never follow, which it gives with the exit code
 * `UNFOLLOWABLE_EXIT`, such as a gone run or a run of another version, gets an end entry with the last line of the
 * error as its reason. A call of the tool that resumes a followed run in the foreground, or a background call that
 * follows its run since the run line, records the end entry itself when it gives the end. Shutdown sends SIGINT to the
 * waits, which detach, and ends the retries. With a UI from `session_start`, the widget `workflows` below the editor
 * shows a dim `workflows` header and the step of each followed run, and draws no line when no run is followed.
 */
class Watcher {
	readonly #pi: Api;
	readonly #command: readonly string[];
	readonly #tool: ToolModule;
	readonly #controller = new AbortController();
	/** The runs that a wait of this instance follows, by run ID, in the order they started to be followed. */
	readonly #watched = new Map<string, Followed>();
	#tui: TUI | undefined;

	constructor(pi: Api, command: readonly string[], tool: ToolModule) {
		this.#pi = pi;
		this.#command = command;
		this.#tool = tool;
	}

	/**
	 * Records the run that a call started in the background, and follows it. For a run that is followed already, it
	 * records nothing and starts no wait.
	 */
	started(runId: string, background: Omit<Background, "repository">): void {
		if (this.#watched.has(runId)) return;
		const { cwd, workflow } = background;
		const entry: Static<typeof STARTED_ENTRY>["data"] = { runId, cwd };

		if (workflow !== undefined) entry.workflow = workflow;
		this.#pi.appendEntry("workflow-background", entry);
		this.#watch(runId, background);
	}

	/** Sets the workflow and the repository that `described` gives on the run `runId` when it is followed, and draws. */
	described(runId: string, described: Omit<Background, "cwd">): void {
		const run = this.#watched.get(runId);

		if (run === undefined) return;

		if (described.workflow !== undefined) run.workflow = described.workflow;

		if (described.repository !== undefined) run.repository = described.repository;
		this.#draw();
	}

	/**
	 * Sets the widget in the UI of the session when it has one, and follows each run of the session that has a start
	 * entry after its last end entry.
	 */
	resume(ctx: ExtensionContext): void {
		// A reload or a session switch clears every widget, so each `session_start` sets it again. `pi/package.json` lists
		// `./index.ts` before pi-agents, Pi runs the `session_start` handlers in extension order, and the subagents widget
		// sets its lines later, after an async read. So this widget sits above the subagents widget below the editor: keep
		// that manifest order.
		if (ctx.hasUI) {
			ctx.ui.setWidget(
				"workflows",
				(tui, theme) => {
					this.#tui = tui;

					return this.#widget(theme);
				},
				{ placement: "belowEditor" },
			);
		}

		const pending = new Map<string, Background>();

		for (const entry of ctx.sessionManager.getEntries()) {
			if (Value.Check(STARTED_ENTRY, entry)) {
				const { runId, cwd, workflow, repository } = entry.data;
				pending.set(runId, { cwd, workflow, repository });
			} else if (Value.Check(ENDED_ENTRY, entry)) pending.delete(entry.data.runId);
		}

		for (const [runId, background] of pending) this.#watch(runId, background);
		this.#draw();
	}

	/**
	 * Takes the call `call` of the tool that resumes the run `runId`, or that started it in the background. When the run
	 * is followed and the call gives its end, the call ends the run here: it records the end entry.
	 */
	foreground(runId: string, call: Promise<WorkflowOutcome>): void {
		const run = this.#watched.get(runId);

		if (run === undefined) return;

		run.foreground = call.then(
			(outcome) => {
				if (ended(outcome)) this.#end(run);
			},
			() => {},
		);
	}

	stop(): void {
		this.#controller.abort();
		this.#tui = undefined;
	}

	#watch(runId: string, background: Background): void {
		if (this.#watched.has(runId)) return;
		const { cwd, workflow = "?", repository } = background;

		const run: Followed = {
			runId,
			cwd,
			workflow,
			repository,
			steps: new this.#tool.Steps(),
			done: new AbortController(),
		};

		this.#watched.set(runId, run);
		this.#draw();
		this.#follow(run)
			.catch(() => {})
			.finally(() => {
				this.#watched.delete(runId);
				this.#draw();
			});
	}

	/** Asks the TUI to render the widget again. */
	#draw(): void {
		this.#tui?.requestRender();
	}

	/**
	 * The widget: no line when no run is followed, else a dim `workflows` header, then one line for each followed run,
	 * with its workflow name, the name of its repository when known, its short ID and its step, and the last error of
	 * its wait in parentheses.
	 * `Text` pads and wraps the lines as Pi does for a widget of lines.
	 */
	#widget(theme: Theme): Component {
		const text = new Text("", 1, 0);

		return {
			render: (width) => {
				text.setText(this.#lines(theme));

				return text.render(width);
			},
			invalidate: () => text.invalidate(),
		};
	}

	#lines(theme: Theme): string {
		if (this.#watched.size === 0) return "";

		const shown = [...this.#watched.values()].map(({ runId, workflow, repository, steps, error }) => {
			const short = runId.slice(runId.lastIndexOf("-") + 1);
			const words = repository === undefined ? [short] : [basename(repository), short];
			const failed = error === undefined ? "" : ` (${error})`;

			return `${theme.fg("dim", `${workflow}:`)} ${words.join(" ")} ${steps.step}${failed}`;
		});

		return [theme.fg("dim", "workflows"), ...shown].join("\n");
	}

	/**
	 * Records the end entry of `run` once, with `reason` for a run that ended with no outcome, and stops the retry of
	 * the run that waits.
	 */
	#end(run: Followed, reason?: string): void {
		if (run.done.signal.aborted) return;
		run.done.abort();
		this.#pi.appendEntry(
			"workflow-background-end",
			reason === undefined ? { runId: run.runId } : { runId: run.runId, reason },
		);
	}

	/** Waits for `run` until it ends or the watcher stops, and then records its end entry. */
	async #follow(run: Followed): Promise<void> {
		const { signal } = this.#controller;
		const retry = AbortSignal.any([signal, run.done.signal]);

		for (let delay = RETRY_MS; !retry.aborted; delay = Math.min(delay * 2, MAX_RETRY_MS)) {
			const { code, outcome, error } = await this.#wait(run);
			await run.foreground;

			if (retry.aborted) return;

			if (ended(outcome)) {
				this.#end(run);

				return;
			}

			const last = error?.split("\n").findLast((line) => line.trim() !== "");

			if (code === this.#tool.UNFOLLOWABLE_EXIT && last !== undefined) {
				this.#end(run, last);

				return;
			}

			if (last !== undefined) {
				run.error = last;
				this.#draw();
			}

			try {
				await sleep(delay, undefined, { signal: retry });
			} catch {
				return;
			}
		}
	}

	/** What one `workflows wait` of `run` gave. */
	async #wait(run: Followed): Promise<Waited> {
		const { runId, cwd, steps } = run;
		let output: Output;

		try {
			output = await this.#tool.runCli(this.#command, ["wait", runId, "--json"], cwd, {
				signal: this.#controller.signal,
				steps,
				stderr: (_text, progress) => {
					if (progress) run.error = undefined;
					this.#draw();
				},
			});
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}

		try {
			return { code: output.code, outcome: this.#tool.outcomeOf(output) };
		} catch (error) {
			return { code: output.code, error: error instanceof Error ? error.message : String(error) };
		}
	}
}

/**
 * Registers the tool, the command and the watcher that run `local.command` with the tool module `local.tool`, the
 * hosts of `local.hosts` and `local.whichMultiplexer`. Without `local`, they run `dist/cli.js` of the workflows package
 * that this extension resolves, with the Node of Pi, its `dist/tool.js`, and the hosts module and `whichMultiplexer` of
 * its harness, and the harness host loads the entry of that package.
 */
export default async function workflows(
	pi: Api,
	local?: {
		readonly command: readonly string[];
		readonly tool: ToolModule;
		readonly hosts: Hosts;
		readonly whichMultiplexer: WhichMultiplexer;
	},
): Promise<void> {
	if (local !== undefined) {
		register(pi, local.command, local.tool, local.hosts, local.whichMultiplexer);

		return;
	}

	const require = createRequire(import.meta.url);
	const folder = dirname(require.resolve(`${WORKFLOWS_PACKAGE}/package.json`));
	putWorkflowsBinLast(require);
	const tool = await loadTool(folder);
	await setWorkflowsEntry(folder, tool);
	const command = [process.execPath, join(folder, "dist", "cli.js")];
	const { whichMultiplexer } = await harnessModule(folder, "multiplexer");
	register(pi, command, tool, await harnessModule(folder, "hosts"), whichMultiplexer);
}

/**
 * Puts the `.bin` folder next to the workflows package last on `PATH`, so Pi's tools find `workflows`. It goes last
 * because the folder also holds the commands of other dependencies, such as an older `pi`, which must not hide the
 * user's own. It removes the folder first, so each load of the extension leaves it on `PATH` once.
 */
function putWorkflowsBinLast(require: NodeJS.Require): void {
	const modules = require.resolve
		.paths(WORKFLOWS_PACKAGE)
		?.find((dir) => existsSync(join(dir, WORKFLOWS_PACKAGE, "package.json")));

	if (modules === undefined) return;
	const bin = join(modules, ".bin");
	const rest = process.env.PATH ? process.env.PATH.split(delimiter).filter((entry) => entry !== bin) : [];
	process.env.PATH = [...rest, bin].join(delimiter);
}

/**
 * Sets the entry `tool.ENTRY_NAME` in harness's `entries.json` to `dist/entry.js` of the workflows package in
 * `folder`, with the harness that this package imports, so a host that the tool starts loads the entry of the same
 * install.
 */
async function setWorkflowsEntry(folder: string, tool: ToolModule): Promise<void> {
	(await harnessModule(folder, "entries")).setEntry(tool.ENTRY_NAME, join(folder, "dist", "entry.js"));
}

/** The harness modules that the extension loads from the harness of the workflows package. */
type HarnessModules = {
	readonly entries: typeof import("@vzlentin/harness/entries");
	readonly hosts: typeof import("@vzlentin/harness/hosts");
	readonly multiplexer: typeof import("@vzlentin/harness/multiplexer");
};

/**
 * The module `name` of the harness that the workflows package in `folder` imports. Another copy of harness, such as an
 * older one of pi-agents that npm can hoist, may not have the same modules or behave the same.
 */
async function harnessModule<K extends keyof HarnessModules>(folder: string, name: K): Promise<HarnessModules[K]> {
	const resolved = createRequire(join(folder, "package.json")).resolve(`@vzlentin/harness/${name}`);

	return import(pathToFileURL(resolved).href);
}

/** The tool module `dist/tool.js` of the workflows package in `folder`. */
async function loadTool(folder: string): Promise<ToolModule> {
	return import(pathToFileURL(join(folder, "dist", "tool.js")).href);
}

function register(
	pi: Api,
	command: readonly string[],
	tool: ToolModule,
	hosts: Hosts,
	whichMultiplexer: WhichMultiplexer,
): void {
	const watcher = new Watcher(pi, command, tool);
	pi.registerTool(workflowTool(command, watcher, tool, hosts));
	pi.registerCommand("workflows", workflowsCommand(command, whichMultiplexer, tool));
	pi.on("session_start", (_event, ctx) => watcher.resume(ctx));
	pi.on("session_shutdown", () => watcher.stop());
}
