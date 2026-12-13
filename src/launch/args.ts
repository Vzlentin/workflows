/** The checked `meta.args` values of the command line of `workflows <wf>`, and the texts that they name. */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Value } from "typebox/value";
import { type Io, labelOf, UsageError, withUsage } from "../workflow/find.ts";
import { ARG_VALUES, type ArgSpec, type Meta, PLACEMENT_OPTIONS, type PlacementOption } from "../workflow/meta.ts";
import { parseRoles, type Roles } from "../workflow/roles.ts";

/** A raw text argument: a work item file, as an absolute path, or inline text. */
type TextArgument = { readonly file: string } | { readonly text: string };

/** `argument` as a file when it has no whitespace and ends in `.md`, resolved against `cwd`, else as text. */
function parseTextArgument(argument: string, cwd: string): TextArgument {
	return !/\s/.test(argument) && argument.endsWith(".md") ? { file: resolve(cwd, argument) } : { text: argument };
}

/**
 * The text that `noun` names, such as `work item`: the file or the inline text of `argument`, or piped stdin without
 * it. Throws when it has no non-empty line. It is undefined without an argument and without stdin, and also with blank
 * stdin when it is `optional`, because the `workflow` tool pipes an empty stdin.
 */
async function readItem(
	argument: TextArgument | undefined,
	io: Io,
	noun: string,
	optional: boolean,
): Promise<string | undefined> {
	let text: string | undefined;

	if (argument === undefined) {
		text = await io.stdin();

		if (text === undefined || (optional && text.trim() === "")) return undefined;
	} else if ("file" in argument) {
		const { file } = argument;

		text = await readFile(file, "utf8").catch(() => {
			throw new Error(`cannot read ${noun} ${file}: give text with no space that ends in .md on stdin`);
		});
	} else {
		text = argument.text;
	}

	if (text.trim() === "") throw new Error(`the ${noun} is empty`);

	return text;
}

/** The label of a work item. */
const ITEM_LABEL = /^item:([1-9][0-9]*)$/;

/** The ID of the first work item that `labels` name, or undefined when they name none. */
export function servedItemId(labels: readonly string[]): number | undefined {
	for (const label of labels) {
		const match = ITEM_LABEL.exec(label);

		if (match !== null) return Number(match[1]);
	}

	return undefined;
}

/**
 * The ID of the work item that `argv`, the arguments after the script word, serves: the last `--serves <label>` or
 * `--serves=<label>` before `--`, as `parseArgs` reads it. It is known before the script is found.
 */
export function servedItemOf(argv: readonly string[]): number | undefined {
	let label: string | undefined;

	for (let index = 0; index < argv.length; index++) {
		const token = argv[index] ?? "";

		if (token === "--") break;

		if (token === "--serves") label = argv[++index];
		else if (token.startsWith("--serves=")) label = token.slice("--serves=".length);
	}

	return label === undefined ? undefined : servedItemId([label]);
}

/** The text args that the served item can fill: the item or the goal of the run. */
const SERVED_TEXT_ARGS: readonly string[] = ["goal", "item"];

/**
 * A text arg `arg`, named by `label`, that the command line and stdin do not give, and that the host fills at the start
 * from the item that the labels of the run serve.
 */
export type DeferredText = {
	readonly arg: string;
	readonly label: string;
	readonly required: boolean;
};

/** A required argument `arg`, which `spec` declares, without a value. */
type ArgMissing = { readonly arg: string; readonly spec: ArgSpec; readonly missing: true };

/** A value of `arg` that is not `expected`, as `ARG_VALUES` names its type. */
type ArgWrong = { readonly arg: string; readonly spec: ArgSpec; readonly expected: string };

type ArgProblem = ArgMissing | ArgWrong;

/**
 * The first problem of `args` against `specs`, in declaration order: a required argument without a value, or a value
 * that is not of its type (`null` included). Arguments that `specs` does not declare are not checked.
 */
function argProblem(specs: readonly (readonly [string, ArgSpec])[], args: JsonObject): ArgProblem | undefined {
	for (const [arg, spec] of specs) {
		const value = args[arg];
		const { schema, expected } = ARG_VALUES[spec.type];

		if (value === undefined) {
			if (spec.required) return { arg, spec, missing: true };
		} else if (!Value.Check(schema, value)) {
			return { arg, spec, expected };
		}
	}

	return undefined;
}

/**
 * Throws the first problem of `args` against `specs` as `run <name>: <arg> is missing` or
 * `run <name>: <arg> must be <expected>`. Arguments that `specs` does not declare pass.
 */
export function checkArgs(name: string, specs: Meta["args"], args: JsonObject): void {
	const found = argProblem(Object.entries(specs), args);

	if (found === undefined) return;

	const problem = "missing" in found ? "is missing" : `must be ${found.expected}`;

	throw new Error(`run ${name}: ${found.arg} ${problem}`);
}

/**
 * The args of the child run of `run(name, given)`: the `meta` defaults and `given`, checked by `checkArgs` against
 * `meta.args`.
 */
export function runArgs(name: string, meta: Meta, given: JsonObject): JsonObject {
	const defaults = Object.entries(meta.args).flatMap(([arg, spec]) =>
		spec.default === undefined ? [] : [[arg, spec.default] as const],
	);

	const args = { ...Object.fromEntries(defaults), ...given };
	checkArgs(name, meta.args, args);

	return args;
}

/**
 * The checked `meta.args` values of `argv`; texts are read after every other value is checked. `repo`, `base` and
 * `branch` are the options that the placement of `meta` adds, and are undefined without them; `base` is `main` then.
 * `item` is the absolute path of the work item file that the positional text names, and is undefined for inline text.
 * `deferred` is the first `goal` or `item` text arg with no value, no default and blank or no stdin, when `--serves`
 * names a work item: the start fills it from the host.
 */
export async function parseValues(meta: Meta, argv: readonly string[], io: Io, usage: string) {
	const entries = Object.entries(meta.args);
	const placed = PLACEMENT_OPTIONS[meta.placement];

	const options: Record<string, { type: "string" | "boolean" }> = {};
	options.prompts = { type: "string" };
	options.agents = { type: "string" };
	options.serves = { type: "string" };
	options.help = { type: "boolean" };
	options.json = { type: "boolean" };

	for (const option of placed) options[option] = { type: "string" };

	for (const [arg, spec] of entries) options[arg] = { type: spec.type === "boolean" ? "boolean" : "string" };
	const positional = entries.find(([, spec]) => spec.positional);

	const parsed = withUsage(
		() => parseArgs({ args: [...argv], options, allowPositionals: positional !== undefined, strict: true }),
		usage,
	);

	const { values } = parsed;
	const agents = agentsOption(stringOption(values.agents), usage);
	const labels = labelsOption(stringOption(values.serves), usage);

	if (positional !== undefined) {
		const [arg, spec] = positional;

		if (parsed.positionals.length > 1) throw new UsageError(`give the ${labelOf(arg, spec)} as one argument`, usage);

		if (parsed.positionals.length === 1) {
			if (values[arg] !== undefined) throw new UsageError(`give the ${labelOf(arg, spec)} once`, usage);
			values[arg] = parsed.positionals[0];
		}
	}

	const args: JsonObject = {};

	for (const [arg, spec] of entries) {
		const raw = values[arg];

		if (spec.type === "text") continue;

		if (raw === undefined) {
			if (spec.default !== undefined) args[arg] = spec.default;
			else if (spec.type === "boolean") args[arg] = false;
		} else {
			args[arg] = spec.type === "number" ? Number(raw) : raw;
		}
	}

	const found = argProblem(
		entries.filter(([, spec]) => spec.type !== "text"),
		args,
	);

	if (found !== undefined && "missing" in found) {
		throw new UsageError(`missing ${labelOf(found.arg, found.spec)}`, usage);
	}

	if (found !== undefined) throw new UsageError(`--${found.arg} must be ${found.expected}`, usage);

	let item: string | undefined;
	let deferred: DeferredText | undefined;
	const served = servedItemId(labels);

	for (const [arg, spec] of entries) {
		if (spec.type !== "text") continue;
		const raw = stringOption(values[arg]);
		const parsedArg = raw === undefined ? undefined : parseTextArgument(raw, io.cwd);
		const label = labelOf(arg, spec);
		const required = spec.required === true;

		// The served item fills a blank `goal` or `item`, so blank stdin gives no value, as for an optional text.
		const fillable =
			served !== undefined && deferred === undefined && raw === undefined && SERVED_TEXT_ARGS.includes(arg);

		if (spec.positional === true && parsedArg !== undefined && "file" in parsedArg) item = parsedArg.file;

		const value =
			raw === undefined && spec.default !== undefined
				? spec.default
				: await readItem(parsedArg, io, label, !required || fillable);

		if (value !== undefined) args[arg] = value;
		else if (fillable) deferred = { arg, label, required };
	}

	// A text value is always a string, from `readItem` or a string default, so a text can only be missing.
	const missing = entries.find(
		([arg, spec]) => spec.type === "text" && spec.required && args[arg] === undefined && arg !== deferred?.arg,
	);

	if (missing !== undefined) throw new UsageError(`missing ${labelOf(...missing)}`);

	const placedOption = (option: PlacementOption) =>
		placed.includes(option) ? stringOption(values[option]) : undefined;

	return {
		args,
		prompts: stringOption(values.prompts),
		agents,
		labels,
		item,
		deferred,
		repo: placedOption("repo"),
		base: placedOption("base") ?? "main",
		branch: placedOption("branch"),
	};
}

/** The roles of the `--agents` text, `{}` without it; a bad part throws `UsageError`. */
function agentsOption(text: string | undefined, usage: string): Roles {
	if (text === undefined) return {};

	try {
		return parseRoles(text);
	} catch (error) {
		throw new UsageError(`--agents ${error instanceof Error ? error.message : String(error)}`, usage);
	}
}

/**
 * The labels of the run from the `--serves` text: the text as one label, which the host checks, or none without it. An
 * empty text throws `UsageError`.
 */
function labelsOption(text: string | undefined, usage: string): string[] {
	if (text === undefined) return [];

	if (text === "") throw new UsageError("--serves needs a label", usage);

	return [text];
}

/** The value of a `parseArgs` option of the type `string`, which is never a boolean. */
function stringOption(value: string | boolean | undefined): string | undefined {
	return value === true || value === false ? undefined : value;
}
