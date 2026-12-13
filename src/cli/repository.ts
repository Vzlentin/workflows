/**
 * The repository and the input text of a run that serves a work item: the projects entry of the host lists the
 * repositories of the project, the item names the one that its work lands in, and the contracts of the parleys that
 * shape the item, then the text of the item, are the text of its blank `goal` or `item`.
 */
import { resolve } from "node:path";
import type { Client } from "@vzlentin/harness/client";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { gitSucceeds } from "../git.ts";
import type { DeferredText } from "../launch/args.ts";
import { repositoryAt } from "../launch/worktree.ts";
import { UsageError } from "../workflow/find.ts";

/** The reply of a `repo list` request: the repositories of the project, each a name and a local path. */
const REPOSITORIES = Type.Object({
	repositories: Type.Array(Type.Object({ name: Type.String(), path: Type.String() })),
});

/** The reply of an `item read` request, of which the repository, the text and the edges count here. */
const ITEM = Type.Object({
	repository: Type.Optional(Type.String()),
	text: Type.Optional(Type.String()),
	edges: Type.Optional(Type.Array(Type.Object({ from: Type.String(), kind: Type.String(), to: Type.String() }))),
});

/** The reply of a `parley show` request: the parley with its status, and its text as `projects parley show` gives it. */
const PARLEY = Type.Object({ parley: Type.Object({ status: Type.String() }), text: Type.String() });

/** The reply of an `item read` request. */
export type ItemReply = Static<typeof ITEM>;

/** The `item read` reply of one item, read from the host once, at the first call. */
export type ItemReader = () => Promise<ItemReply>;

/** The start of the error of a host that has no loaded entry that serves the type of a request. */
const UNSERVED = "no loaded entry serves request type";

/** The value of `reply`, or undefined when no loaded entry of the host serves the type of its request. */
async function unlessUnserved<T>(reply: Promise<T>): Promise<T | undefined> {
	try {
		return await reply;
	} catch (error) {
		if (error instanceof Error && error.message.startsWith(UNSERVED)) return undefined;
		throw error;
	}
}

/** The reader of the item `item` from the host of `client`, which sends `item read` once. */
export function itemReader(client: Client, item: number): ItemReader {
	let reply: Promise<ItemReply> | undefined;

	return () => {
		reply ??= client.requestEntry({ type: "item", action: "read", id: item }).then((value) => Value.Parse(ITEM, value));

		return reply;
	};
}

/**
 * The repository of a served item, as the host gives it: none when the project lists no repository (`listed` is false
 * when no entry of the host serves `repo`), the real path of the repository that the item names or of the only
 * repository of the project, or the problem that gives neither.
 */
export type ItemRepository =
	| { readonly kind: "none"; readonly listed: boolean }
	| { readonly kind: "found"; readonly name: string; readonly path: string }
	| { readonly kind: "problem"; readonly message: string };

/** The repository of the item `item` from the host of `client` and the item that `read` gives. */
export async function lookUpRepository(client: Client, read: ItemReader, item: number): Promise<ItemRepository> {
	const listed = await listRepositories(client);
	const repositories = listed?.repositories ?? [];

	if (repositories.length === 0) return { kind: "none", listed: listed !== undefined };

	const { repository } = await read();
	const only = repositories.length === 1 ? repositories[0] : undefined;
	const name = repository ?? only?.name;

	if (name === undefined) {
		return {
			kind: "problem",
			message: `item ${item} has no repository, and the project has ${repositories.length}: projects item set ${item} --repository <name>`,
		};
	}

	const named = repositories.find((candidate) => candidate.name === name);

	if (named === undefined) return { kind: "problem", message: `item ${item}: the project has no repository ${name}` };
	const path = await repositoryAt(named.path);

	if (path === undefined) {
		return {
			kind: "problem",
			message: `item ${item}: repository ${name} at ${named.path} is not the top level of a Git repository`,
		};
	}

	return { kind: "found", name, path };
}

/**
 * The repository of a run that serves the item `item`, whose repository is `found`. A project with no repository gives
 * `repo`, the `--repo` of the command; with no `repo` and a `cwd` outside Git, it throws. A problem throws. A `repo`
 * that is not the item's repository, resolved from `cwd`, throws `UsageError`.
 */
export async function itemRepository(
	found: ItemRepository,
	item: number,
	repo: string | undefined,
	cwd: string,
): Promise<string | undefined> {
	switch (found.kind) {
		case "none": {
			if (repo === undefined && !(await gitSucceeds(cwd, "rev-parse", "--show-toplevel"))) {
				const add = found.listed ? ": projects repo add <name> <path>" : "";

				throw new Error(`item ${item}: the project has no repository, and ${cwd} is not in a Git repository${add}`);
			}

			return repo;
		}

		case "problem":
			throw new Error(found.message);

		case "found": {
			if (repo !== undefined && (await repositoryAt(resolve(cwd, repo))) !== found.path) {
				throw new UsageError(`--repo ${repo} is not ${found.path}, the repository ${found.name} of item ${item}`);
			}

			return found.path;
		}
	}
}

/** The repositories of the project of the host of `client`; `undefined` when no entry of the host serves `repo`. */
async function listRepositories(client: Client) {
	return unlessUnserved(
		client.requestEntry({ type: "repo", action: "list" }).then((value) => Value.Parse(REPOSITORIES, value)),
	);
}

/**
 * The text of the arg `deferred` from the item `item` that `read` gives: the text of each parley with the status `contract`
 * that shapes the item, word for word from `parley show` and in edge order, then the text of the item when it is not
 * blank. One part is the text as it is; more parts are joined by a blank line. Without a part, or with no entry that
 * serves `item`, it is undefined for an optional arg and throws for a required one. A `parley show` that fails throws.
 */
export async function servedText(
	client: Client,
	read: ItemReader,
	item: number,
	deferred: DeferredText,
): Promise<string | undefined> {
	const { label, required } = deferred;
	const reply = await unlessUnserved(read());

	if (reply === undefined) {
		if (!required) return undefined;

		throw new Error(`item ${item}: no entry of the host serves item, so give the ${label}`);
	}

	const shaping = (reply.edges ?? []).filter(
		(edge) => edge.kind === "shapes" && edge.to === `item:${item}` && edge.from.startsWith("parley:"),
	);

	const slugs = [...new Set(shaping.map((edge) => edge.from.slice("parley:".length)))];
	const parts: string[] = [];
	const open: string[] = [];

	for (const slug of slugs) {
		const shown = await showParley(client, item, slug);

		if (shown.parley.status === "contract") parts.push(shown.text);
		else if (shown.parley.status === "open") open.push(slug);
	}

	if (reply.text !== undefined && reply.text.trim() !== "") parts.push(reply.text);

	if (parts.length === 1) return parts[0];

	if (parts.length > 1) return `${parts.map((part) => part.replace(/\n+$/, "")).join("\n\n")}\n`;

	if (!required) return undefined;

	const contract = open.length === 0 ? "no contract" : `no signed contract (open parley: ${open.join(", ")})`;

	throw new Error(`item ${item} has ${contract} and no text`);
}

/** The `parley show` reply of the parley `slug`, which shapes the item `item`; a failed request throws with its error. */
async function showParley(client: Client, item: number, slug: string) {
	try {
		return Value.Parse(PARLEY, await client.requestEntry({ type: "parley", action: "show", slug }));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);

		throw new Error(`item ${item}: parley ${slug} shapes it, and parley show failed: ${message}`);
	}
}
