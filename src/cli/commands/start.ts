/** `workflows <workflow> ...`: starts a run of a workflow script in the host and follows it. */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@vzlentin/harness/client";
import { resolveHost } from "@vzlentin/harness/hosts";
import { servedItemOf } from "../../launch/args.ts";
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
import {
	type ItemReader,
	type ItemRepository,
	itemReader,
	itemRepository,
	lookUpRepository,
	servedText,
} from "../repository.ts";
import { followAnswering } from "./resume.ts";

export async function start(
	args: readonly string[],
	terminal: Terminal,
	json: boolean,
	background: boolean,
): Promise<number> {
	const id = newRunId();
	const directory = join(runsDirectory(), id);
	const host = resolveHost(process.env, terminal.cwd);
	const key = taskKey(id, 1);
	const caller = callerOf(process.env, host);
	const item = servedItemOf(args.slice(1));
	let client: Client | undefined;
	let input: ScriptInput | undefined;
	let task: number;
	let sent = false;

	try {
		// A run that serves an item loads `.workflows/` from the repository of the item, lands in it, and takes its blank
		// goal or item from the item. The host gives them before anything is prepared, and the saved input keeps the text
		// for a resume. An item with no repository loads `.workflows/` from the current directory.
		let served: { client: Client; item: number; read: ItemReader; repository: ItemRepository } | undefined;

		if (item !== undefined) {
			terminal.following(true);
			const connection = await connectTo(terminal, host, true);
			client = connection;
			const read = itemReader(connection, item);
			served = { client: connection, item, read, repository: await lookUpRepository(connection, read, item) };
		}

		const project = served?.repository.kind === "found" ? served.repository.path : terminal.cwd;
		const { args: parsed, deferred } = await parse(args, terminal, project);
		await mkdir(directory, { recursive: true });
		// A run directory whose host file names no task is an unstarted run, which `list` shows and `sweep` removes.
		await writeHost(directory, host);
		let repo = parsed.repo;
		let given = parsed.args;

		if (served !== undefined) {
			// A script with no `--repo` option takes no repository from the item, and a script whose text args are given reads no text.
			if (PLACEMENT_OPTIONS[parsed.meta.placement].includes("repo")) {
				repo = await itemRepository(served.repository, served.item, parsed.repo, terminal.cwd);
			}

			if (deferred !== undefined) {
				const text = await servedText(served.client, served.read, served.item, deferred);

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
