/** How the command line follows a run to its outcome, and the Ctrl+C presses of the command line. */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Client, hostStopped } from "@vzlentin/harness/client";
import type { TaskInfo } from "@vzlentin/harness/protocol";
import type { ScriptInput } from "../launch/input.ts";
import { endMark } from "../records/steps.ts";
import { openReadOnly, progressEvents } from "../records/store.ts";
import { type EndedOutcome, ending, hasEnded, type RunTask, runOutcome, runStatus, type TaskEnd } from "../run/past.ts";
import type { ProgressEvent } from "../run/progress.ts";
import { title as titleOf } from "../run/result.ts";
import type { WorkflowOutcome } from "../tool.ts";
import { abortRun, storeOf, takeBack } from "./host.ts";
import type { Terminal } from "./main.ts";
import { display, programStatus } from "./terminal/redraw.ts";

/** How often the command reads the progress of a run that it follows. */
const POLL_MS = 500;

/** How long a command that Ctrl+C detached waits for a second Ctrl+C, which stops the run. */
const STOP_WINDOW_MS = 2000;

/**
 * The Ctrl+C presses of a command. The first detaches the command from its run. A second one stops the run while the
 * command follows a run, also before the command waits for it. Any other press calls `exit`.
 */
export class CtrlC {
	readonly #interrupt = new AbortController();
	readonly #stop = new AbortController();
	readonly #exit: () => void;
	#presses = 0;
	#following = false;

	constructor(exit: () => void) {
		this.#exit = exit;
	}

	/** Aborted by the first press. */
	get interrupt(): AbortSignal {
		return this.#interrupt.signal;
	}

	/** Aborted by a second press while the command follows a run. */
	get stop(): AbortSignal {
		return this.#stop.signal;
	}

	/** Whether the command follows a run, so that a second press stops it. */
	following(active: boolean): void {
		this.#following = active;
	}

	press(): void {
		this.#presses++;

		if (this.#presses === 1) this.#interrupt.abort();
		else if (this.#presses === 2 && this.#following) this.#stop.abort();
		else this.#exit();
	}
}

/** How a run that ended without a result ends: its footer lines, the error that `show` prints, and its exit code. */
type Ended = { readonly lines: string[]; readonly error?: string; readonly code: number };

/**
 * How the run that ended with `outcome`, without a result, ended. The lines start with the state of the run, and tell
 * how to resume it.
 */
export function endOf(outcome: EndedOutcome, title: string): Ended {
	const resume = `continue with: workflows resume ${outcome.runId}`;
	const { code } = ending(outcome.state);

	if (outcome.state === "aborted") return { lines: [`aborted ${title}; ${resume}`], code };
	const { error } = outcome;

	return { lines: [`${outcome.state} ${title}: ${error}`, resume], error, code };
}

/** True when `signal` aborts within `ms`. */
export function abortedWithin(signal: AbortSignal, ms: number): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(true);

	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", done);
			resolve(false);
		}, ms);

		const done = () => {
			clearTimeout(timer);
			resolve(true);
		};

		signal.addEventListener("abort", done, { once: true });
	});
}

/** Resolves when `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

/**
 * A run that the command follows: the task of `key`, whose task ID is `task`, in the host of `client`, with the progress
 * after `from`.
 */
export type Following = {
	readonly id: string;
	readonly host: string;
	readonly key: string;
	readonly task: number;
	readonly input: ScriptInput;
	readonly client: Client;
	/** The number of progress events of the run before the ones that the command shows. */
	readonly from: number;
};

/** How the command follows a run: in the foreground, or in the background, where the run `posts` to its conversation. */
export type Background = false | { readonly posts: boolean };

/** How a followed run ended: the exit code, and whether the run waits for an answer that this terminal reads. */
export type Followed = { readonly code: number; readonly asking: boolean };

/**
 * Shows the progress of the run until its task ends, reports its outcome, and takes back its message as `takeBack`
 * does. Ctrl+C detaches and leaves the run to
 * the host; a second Ctrl+C, also one that came before the window, stops it. A host that stops leaves the run pending.
 * A run that waits for an answer that the terminal can read gives `asking`, after the client and the store close.
 */
export async function follow(
	run: Following,
	terminal: Terminal,
	json: boolean,
	background: Background,
): Promise<Followed> {
	const { id, input, client } = run;

	if (background !== false) {
		client.close();
		terminal.following(false);

		if (json) {
			const started: WorkflowOutcome = {
				runId: id,
				state: "running",
				follow: "started",
				workflow: input.name,
				repository: input.worktree?.repository ?? input.cwd,
				posts: background.posts,
			};

			terminal.stdout(JSON.stringify(started));
		}

		return { code: 0, asking: false };
	}

	terminal.following(true);
	const shown = display(terminal, json);

	const tell = (state: "idle" | "working" | "done" | "error", message: string) => {
		if (!json) terminal.status?.(programStatus(state, message));
	};

	// With `--json`, the outcome line replaces the footer lines on stderr, so each stderr line is a progress line.
	const still = (follow: "detached" | "host-stopped", ...footer: string[]) => {
		const outcome: WorkflowOutcome = { runId: id, state: "running", follow };

		if (json) terminal.stdout(JSON.stringify(outcome));
		else for (const line of footer) terminal.stderr(line);
	};

	const opened = await openReadOnly(storeOf(run.host)).catch((cause: unknown) => {
		client.close();
		terminal.following(false);
		throw cause;
	});

	const store = opened?.store;

	// The host only appends events (`addProgress` pushes and never trims), so `seen` counts the events shown.
	let seen = run.from;
	// Set from a failed read to the next good one, so that a series of failures prints one warning.
	let failing = false;

	/**
	 * The progress events of the run. A read that fails, such as one that waited too long for a lock, gives none, and
	 * the first failure of a series prints a warning; the next good read catches up.
	 */
	const read = async (): Promise<readonly ProgressEvent[]> => {
		if (store === undefined) return [];

		try {
			const events = await progressEvents(store, id);
			failing = false;

			return events;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);

			if (!failing) terminal.stderr(`warning: cannot read the progress of run ${id}: ${message}`);
			failing = true;

			return [];
		}
	};

	const poll = async () => {
		const events = await read();

		for (const event of events.slice(seen)) {
			shown.event(event);

			if (event.kind === "phase") tell("working", event.text);
		}

		seen = Math.max(seen, events.length);
	};

	const polled = new AbortController();

	const polling = (async () => {
		while (!polled.signal.aborted) {
			await poll();
			await abortedWithin(polled.signal, POLL_MS);
		}
	})();

	/** Stops the reads, then reads the events that came after the last one. */
	const stopPolling = async () => {
		polled.abort();
		await polling;
		await poll();
	};

	// Set by `report` when the command asks for the answer of a waiting run.
	let asking = false;
	const code = await watch();

	return { code, asking };

	async function watch(): Promise<number> {
		try {
			const waited = client.request({ type: "wait-task", key: run.key });
			// A detached command closes the connection, which ends the wait.
			waited.catch(() => undefined);
			const info = await Promise.race([waited, aborted(terminal.interrupt).then(() => undefined)]);

			if (info !== undefined) return await report(info);
			await stopPolling();
			const next = `Follow it with: workflows resume ${id}. Stop it with: workflows stop ${id}`;

			const line = `detached; run ${id} goes on. ${next}`;

			if (!json) terminal.stderr(line);
			tell("idle", line);

			// A run that ends in the window reports its outcome. A wait that fails leaves the run to the host.
			const ended = waited.then(
				(done) => ({ done }),
				() => new Promise<never>(() => {}),
			);

			const stopping = abortedWithin(terminal.stop, terminal.stopWindowMs ?? STOP_WINDOW_MS);
			const second = await Promise.race([stopping.then((stopped) => ({ stopped })), ended]);

			if ("done" in second) return await report(second.done);

			if (!second.stopped) {
				if (json) still("detached");

				return 130;
			}

			return await report(await abortRun(terminal, run.host, run.key));
		} catch (error) {
			await stopPolling();

			if (hostStopped(error)) {
				const line = `the host stopped; the run continues when it starts again: workflows resume ${id}`;
				still("host-stopped", line);

				return 1;
			}

			// The command lost its wait, not the run: it prints no outcome, and the error says why.
			shown.stop("·");
			throw error;
		} finally {
			polled.abort();
			client.close();
			terminal.following(false);
			await store?.close(BACKGROUND_CONTEXT);
		}
	}

	async function report(info: TaskInfo | TaskEnd): Promise<number> {
		await stopPolling();
		const status = runStatus(info);

		if (info.outcome === undefined || !hasEnded(status)) {
			shown.stop("·");
			throw new Error(`run ended ${status}`);
		}

		shown.stop(endMark(status));

		const events = await read();
		asking = status === "waiting" && terminal.readLine !== undefined && !json && !terminal.interrupt.aborted;

		const code = reportOutcome(input, info, terminal, json, events, asking);
		await takeBack(terminal, run.host, input, run.task);

		return code;
	}
}

/**
 * Prints the outcome of the run `input` as `outcomeOf` does, and gives its exit code. It sets the program status to the
 * first line that it prints, the message of the last report: blocked on a question when `asking`, else done or error.
 */
export function reportOutcome(
	input: ScriptInput,
	task: RunTask | TaskEnd,
	terminal: Terminal,
	json: boolean,
	events: readonly ProgressEvent[],
	asking: boolean,
): number {
	let first: string | undefined;

	const keep = (print: (line: string) => void) => (line: string) => {
		first ??= line;
		print(line);
	};

	const shownTo = { ...terminal, stdout: keep(terminal.stdout), stderr: keep(terminal.stderr) };
	const code = outcomeOf(input, task, shownTo, json, events);

	if (asking) terminal.status?.(programStatus("blocked", first ?? "", "question"));
	else if (!json) terminal.status?.(programStatus(code === 0 ? "done" : "error", first ?? ""));

	return code;
}

/**
 * Prints how the run `input` whose task is `task` ended: the report of a run with a result, else the footer lines on
 * stderr, or one JSON outcome line. It gives the exit code.
 */
export function outcomeOf(
	input: ScriptInput,
	task: RunTask | TaskEnd,
	terminal: Terminal,
	json: boolean,
	events: readonly ProgressEvent[],
): number {
	const outcome = runOutcome(input, task);

	if (json) terminal.stdout(JSON.stringify(outcome));

	if ("report" in outcome) {
		if (!json) for (const line of outcome.report) terminal.stdout(line);

		return outcome.result.code;
	}

	const ended = endOf(outcome, titleOf(input, events));

	if (!json) for (const line of ended.lines) terminal.stderr(line);

	return ended.code;
}
