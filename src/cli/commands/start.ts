/** `workflows <workflow> ...`: starts a run of a workflow script in the host and follows it. */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@vzlentin/harness/client";
import { resolveHost } from "@vzlentin/harness/hosts";
import { servedItemId } from "../../launch/args.ts";
import {
	callerOf,
	drivenInput,
	newRunId,
	parse,
	postsTo,
	prepare,
	type ScriptInput,
	writeHost,
} from "../../launch/input.ts";
import { taskKey } from "../../run/past.ts";
import { PLACEMENT_OPTIONS } from "../../workflow/meta.ts";
import type { Background } from "../follow.ts";
import { connectTo, Refused, runsDirectory, startTask } from "../host.ts";
import type { Terminal } from "../main.ts";
import { itemReader, itemRepository, servedText } from "../repository.ts";
import { followAnswering } from "./resume.ts";

export async function start(
	args: readonly string[],
	terminal: Terminal,
	json: boolean,
	background: boolean,
): Promise<number> {
	const { args: parsed, deferred } = await parse(args, terminal);
	const id = newRunId();
	const directory = join(runsDirectory(), id);
	const host = resolveHost(process.env, terminal.cwd);
	const key = taskKey(id, 1);
	await mkdir(directory, { recursive: true });
	// A run directory whose host file names no task is an unstarted run, which `list` shows and `sweep` removes.
	await writeHost(directory, host);
	const caller = callerOf(process.env, host);
	let client: Client | undefined;
	let input: ScriptInput | undefined;
	let task: number;
	let sent = false;

	try {
		const item = servedItemId(parsed.labels);
		let repo = parsed.repo;
		let given = parsed.args;

		// A script with no `--repo` looks up no repository, and a script whose text args are given reads no text.
		const placed = PLACEMENT_OPTIONS[parsed.meta.placement].includes("repo");

		if (item !== undefined && (placed || deferred !== undefined)) {
			// A run that serves an item lands in the repository of the item, and takes its blank goal or item from the item.
			// The host gives both before anything is prepared, and the saved input keeps the text for a resume.
			terminal.following(true);
			client = await connectTo(terminal, host, true);
			const read = itemReader(client, item);

			if (placed) repo = await itemRepository(client, read, item, parsed.repo, terminal.cwd);

			if (deferred !== undefined) {
				const text = await servedText(client, read, item, deferred);

				if (text !== undefined) given = { ...given, [deferred.arg]: text };
			}
		}

		const prepared = await prepare({ ...parsed, args: given, repo }, { id, directory, cwd: terminal.cwd });
		// The `workflow` tool of a conversation of the host drives the run, so the run's sessions go under it.
		// A run started in the background delivers its outcome to its caller when it ends.
		input = drivenInput(prepared, caller, background);
		terminal.interrupt.throwIfAborted();
		terminal.following(true);
		client ??= await connectTo(terminal, host, true);
		terminal.interrupt.throwIfAborted();
		sent = true;
		task = (await startTask(client, host, input, key)).id;
	} catch (error) {
		client?.close();
		terminal.following(false);

		if (sent && input !== undefined && !(error instanceof Refused)) {
			// The host may have created the task before the error, such as a closed connection. The host creates the task
			// of a key once, so the same `start` again gives that task, or creates it.
			return startAgain(
				{ id, host, key, input, error },
				terminal,
				json,
				background && { posts: postsTo(input, caller) },
			);
		}

		await rm(directory, { recursive: true, force: true });

		if (!terminal.interrupt.aborted) throw error;
		terminal.stderr("workflows: interrupted before the run started");

		return 130;
	}

	terminal.stdout(`run ${id}`);

	return followAnswering(
		{ id, host, key, task, input, client, from: 0 },
		terminal,
		json,
		background && { posts: postsTo(input, caller) },
	);
}

/**
 * Sends the `start` of the run `id` again on a new connection, after the first one failed with `error`, and follows the
 * run. When it fails too, it throws, and keeps the run directory: the run may have started.
 */
async function startAgain(
	run: { id: string; host: string; key: string; input: ScriptInput; error: unknown },
	terminal: Terminal,
	json: boolean,
	background: Background,
): Promise<number> {
	const { id, host, key, input, error } = run;
	let client: Client | undefined;
	let task: number;

	try {
		client = await connectTo(terminal, host, true);
		task = (await startTask(client, host, input, key)).id;
	} catch {
		client?.close();
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`${message}; run ${id} may have started: workflows resume ${id}`);
	}

	terminal.following(true);
	terminal.stdout(`run ${id}`);

	return followAnswering({ id, host, key, task, input, client, from: 0 }, terminal, json, background);
}
