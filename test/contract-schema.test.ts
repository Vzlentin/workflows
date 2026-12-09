/**
 * The JSON schemas that two versions of workflows share, compared with the snapshot `fixtures/contract-schemas.json`.
 * The rule: a change can add an optional field, a reply field or a request type. It must not remove, rename or narrow a
 * field or a type, and it must not make a field required or a required field optional. To update the snapshot after a
 * change that only adds, run `WORKFLOWS_UPDATE_SCHEMAS=1 npx vp test test/contract-schema.test.ts`.
 *
 * The schemas, and why they cross versions:
 * - `RECEIVED_REQUEST` and `RECEIVED_REPLY`: a CLI and a host entry of different versions.
 * - `SEEN` and `CATCH_UP`: the host saves `seen` and gives it back to the hook, and `data` is the reply of the hook.
 * - `PARAMETERS` and `OUTCOME`: conversations save the calls and results of the `workflow` tool.
 * - `CALL_RECORD`, `PROGRESS` and `PROGRESS_EVENT`: saved documents that a CLI of another version reads.
 * - `RESULT` and `WAITING`: the result of a script, and the saved result of a run that waits for an answer.
 * - `SHELL_OUTPUT` and `ACTION`: the saved result of an `sh` or `ok` call, and the saved args of a `harness` call, that
 *   the log and the tree of a run of any version read.
 * - `MARKED` and `SWEPT`: the sweep marker and the `swept` file in a run directory, which a later sweep and the list
 *   read.
 * - `SHOWN_INPUT`, `META` and `ROLE`: the saved start input fields that the title, the report and `show` read.
 * - `RUN_INPUT`, `SAVED`, `RUN_ID`, `NAMED` and `WORKTREE`: the saved start input fields that the catch-up, the past
 *   runs, the run lookup, the workflow name and the worktree read from a run of any version.
 *
 * These contracts are TypeScript types only, and the snapshot does not cover them: `ScriptInput`, `Checkpoint`,
 * `RunBundle`, `Worktree`, `OpenedSession` and the end wrapper of a task. These readers are not in the snapshot either:
 * the progress line of `tool.ts`, which the `workflows` command of the same package writes; the `--json` output of the
 * commands, which the same version reads; and the harness entry replies of `cli/repository.ts`, which harness owns.
 */
import { readFile, writeFile } from "node:fs/promises";
import type { JsonValue } from "@earendil-works/chord/json";
import { describe, expect, it } from "vite-plus/test";
import { MARKED } from "../src/cli/commands/sweep.ts";
import { SWEPT } from "../src/records/run.ts";
import { NAMED, PROGRESS, WORKTREE } from "../src/records/store.ts";
import { ACTION } from "../src/records/tree.ts";
import { CALL_RECORD, SHELL_OUTPUT } from "../src/run/calls.ts";
import { CATCH_UP, RUN_INPUT, SEEN } from "../src/run/catchup.ts";
import { RUN_ID, SAVED } from "../src/run/past.ts";
import { PROGRESS_EVENT } from "../src/run/progress.ts";
import { RECEIVED_REPLY, RECEIVED_REQUEST } from "../src/run/received.ts";
import { RESULT, SHOWN_INPUT } from "../src/run/result.ts";
import { OUTCOME, PARAMETERS, WAITING } from "../src/tool.ts";
import { META } from "../src/workflow/meta.ts";
import { ROLE } from "../src/workflow/roles.ts";
import { type Break, breakingChanges } from "./schema-diff.ts";

const SNAPSHOT = new URL("fixtures/contract-schemas.json", import.meta.url);

const UPDATE = "WORKFLOWS_UPDATE_SCHEMAS=1 npx vp test test/contract-schema.test.ts";

/** The shared JSON schemas, by name, as JSON keeps them. */
const current: Record<string, JsonValue> = JSON.parse(
	JSON.stringify({
		RECEIVED_REQUEST,
		RECEIVED_REPLY,
		SEEN,
		CATCH_UP,
		PARAMETERS,
		OUTCOME,
		CALL_RECORD,
		PROGRESS,
		PROGRESS_EVENT,
		RESULT,
		WAITING,
		SHELL_OUTPUT,
		ACTION,
		MARKED,
		SWEPT,
		SHOWN_INPUT,
		META,
		ROLE,
		RUN_INPUT,
		SAVED,
		RUN_ID,
		NAMED,
		WORKTREE,
	}),
);

/** The breaking changes from the schemas of `snapshot` to the current ones, as `<path>: <reason>` lines. */
function snapshotBreaks(snapshot: Record<string, JsonValue>): string[] {
	return Object.entries(snapshot).flatMap(([name, schema]) =>
		current[name] === undefined ? [`${name}: removed`] : breakingChanges(schema, current[name], name).map(line),
	);
}

function line({ path, reason }: Break): string {
	return `${path}: ${reason}`;
}

function paths(old: JsonValue, next: JsonValue): string[] {
	return breakingChanges(old, next, "S").map(line);
}

const request = {
	type: "object",
	required: ["runId", "version"],
	properties: {
		runId: { type: "string", minLength: 1 },
		version: { type: "number" },
		kind: { const: "received", type: "string" },
		state: { enum: ["open", "done"] },
	},
};

const reply = { type: "object", required: ["taken"], properties: { taken: { type: "boolean" } } };

describe("schema diff", () => {
	it("refuses a change that removes or narrows", () => {
		const { state, ...withoutState } = request.properties;
		expect(paths(request, { ...request, properties: withoutState })).toEqual(["S/properties/state: removed"]);
		expect(paths(request, { ...request, properties: { ...withoutState, status: state } })).toEqual([
			"S/properties/state: removed",
		]);
		expect(paths(request, { ...request, required: [...request.required, "kind"] })).toEqual([
			"S/properties/kind: made required",
		]);
		expect(paths(request, { ...request, required: ["runId"] })).toEqual(["S/properties/version: made optional"]);
		expect(paths({ anyOf: [request, reply] }, { anyOf: [request] })).toEqual([
			"S/anyOf/1/properties/taken: removed",
			"S/anyOf/1/properties/runId: made required",
			"S/anyOf/1/properties/version: made required",
			"S/anyOf/1/properties/taken: made optional",
		]);
		expect(paths({ anyOf: [request, reply] }, { anyOf: [] })).toEqual([
			"S/anyOf/0: branch removed",
			"S/anyOf/1: branch removed",
		]);

		const narrowed = (field: string, schema: JsonValue) =>
			paths(request, { ...request, properties: { ...request.properties, [field]: schema } });

		expect(narrowed("kind", { const: "taken", type: "string" })).toEqual(["S/properties/kind/const: changed"]);
		expect(narrowed("version", { type: "integer" })).toEqual(["S/properties/version/type: changed"]);
		expect(narrowed("runId", { type: "string", minLength: 2 })).toEqual(["S/properties/runId/minLength: raised"]);
		expect(narrowed("state", { enum: ["open"] })).toEqual(['S/properties/state/enum: lost "done"']);
		expect(paths({ type: "object" }, { type: "object", additionalProperties: false })).toEqual([
			"S/additionalProperties: made stricter",
		]);
	});

	it("allows an added optional field, an added branch and a new description", () => {
		const added = { ...request, properties: { ...request.properties, extra: { type: "boolean" } } };
		expect(paths(request, added)).toEqual([]);
		expect(paths({ anyOf: [request] }, { anyOf: [reply, added] })).toEqual([]);
		expect(paths(request, { ...request, description: "Another text" })).toEqual([]);
	});

	it("refuses an input that is not a schema", () => {
		expect(() => paths({ anyOf: [{ type: "string" }] }, { anyOf: "x" })).toThrow("S (next) is not a valid schema");
		expect(() => paths({ properties: { runId: true } }, request)).toThrow("S (old) is not a valid schema");
	});
});

describe("contract schemas", () => {
	it("only add to the snapshot, and equal it", async () => {
		const snapshot: Record<string, JsonValue> = JSON.parse(await readFile(SNAPSHOT, "utf8"));

		expect(snapshotBreaks(snapshot), "The shared schemas must only add: these changes break them").toEqual([]);

		if (process.env.WORKFLOWS_UPDATE_SCHEMAS === "1") {
			await writeFile(SNAPSHOT, `${JSON.stringify(current, undefined, "\t")}\n`);

			return;
		}

		expect(current, `The shared schemas changed. Update the snapshot with: ${UPDATE}`).toEqual(snapshot);
	});
});
