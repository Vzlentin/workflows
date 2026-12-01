/**
 * The kind and version of the task of every script run, and the types that the files of `run/` share: the checkpoint,
 * the runtime and the definition of the task, and what it gets from the harness host.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { Task, TaskRecord, TaskRuntime } from "@earendil-works/pi-durable";
import type { Children, Place } from "@vzlentin/harness/children";
import type { EntryHandles } from "@vzlentin/harness/entry-api";
import type { ScriptInput } from "../launch/input.ts";

/**
 * What the script task gets from the harness host: the children library, the place of the host's children, and the
 * deliveries of the host's push.
 */
export type Host = {
	readonly children: Children;
	readonly place: Place;
	readonly deliver: EntryHandles["deliver"];
	readonly takeBack: EntryHandles["takeBack"];
};

/**
 * The checkpoint of a run: its one phase. The saved calls of its script are documents of the store, so a new task of
 * the run finds them.
 */
export type Checkpoint = { readonly phase: "run" };

export type Runtime = TaskRuntime<ScriptInput, Checkpoint, JsonValue, object>;

export type ScriptTask = Task<ScriptInput, Checkpoint, JsonValue, object>;

/** The kind and version of the task of every script run. A run saved by another version cannot resume. */
export const TASK = { name: "workflows.run", version: 35 } as const;

/** Whether `task` has the kind and version of the script task of this version. */
export function thisVersion(task: { readonly kind: string; readonly version: number }): boolean {
	return task.kind === TASK.name && task.version === TASK.version;
}

/** Whether the script task can continue the task `latest`. */
export function current<R>(
	latest: TaskRecord<JsonValue, JsonValue, R>,
): latest is TaskRecord<ScriptInput, JsonValue, R> {
	return thisVersion(latest);
}
