/**
 * The repository of a run that serves a work item: the projects entry of the host lists the repositories of the project,
 * and the item names the one that its work lands in.
 */
import { resolve } from "node:path";
import type { Client } from "@vzlentin/harness/client";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { gitSucceeds } from "../git.ts";
import { repositoryAt } from "../launch/worktree.ts";
import { UsageError } from "../workflow/find.ts";
import { PLACEMENT_OPTIONS, type Placement } from "../workflow/meta.ts";

/** The reply of a `repo list` request: the repositories of the project, each a name and a local path. */
const REPOSITORIES = Type.Object({
	repositories: Type.Array(Type.Object({ name: Type.String(), path: Type.String() })),
});

/** The reply of an `item read` request, of which only the repository counts here. */
const ITEM = Type.Object({ repository: Type.Optional(Type.String()) });

/** The start of the error of a host that has no loaded entry that serves the type of a request. */
const UNSERVED = "no loaded entry serves request type";

/** The label of a work item. */
const ITEM_LABEL = /^item:([1-9][0-9]*)$/;

/**
 * The ID of the work item that a run with `labels` serves, when its script takes `--repo`: the item gives the
 * repository of that script, and a script with no `--repo` looks up nothing.
 */
export function servedItem(labels: readonly string[], placement: Placement): number | undefined {
	if (!PLACEMENT_OPTIONS[placement].includes("repo")) return undefined;

	for (const label of labels) {
		const match = ITEM_LABEL.exec(label);

		if (match !== null) return Number(match[1]);
	}

	return undefined;
}

/**
 * The repository of a run that serves the item `item`, from the host of `client`: the real path of the repository that
 * the item names, or of the only repository of the project. A host with no entry that serves `repo`, or a project with
 * no repository, gives `repo`, the `--repo` of the command; with no `repo` and a `cwd` outside Git, it throws. A `repo`
 * that is not the item's repository, resolved from `cwd`, throws `UsageError`.
 */
export async function itemRepository(
	client: Client,
	item: number,
	repo: string | undefined,
	cwd: string,
): Promise<string | undefined> {
	const listed = await listRepositories(client);
	const repositories = listed?.repositories ?? [];

	if (repositories.length === 0) {
		if (repo === undefined && !(await gitSucceeds(cwd, "rev-parse", "--show-toplevel"))) {
			const add = listed === undefined ? "" : ": projects repo add <name> <path>";

			throw new Error(`item ${item}: the project has no repository, and ${cwd} is not in a Git repository${add}`);
		}

		return repo;
	}

	const { repository } = Value.Parse(ITEM, await client.requestEntry({ type: "item", action: "read", id: item }));
	const only = repositories.length === 1 ? repositories[0] : undefined;
	const name = repository ?? only?.name;

	if (name === undefined) {
		throw new Error(
			`item ${item} has no repository, and the project has ${repositories.length}: projects item set ${item} --repository <name>`,
		);
	}

	const named = repositories.find((candidate) => candidate.name === name);

	if (named === undefined) throw new Error(`item ${item}: the project has no repository ${name}`);
	const path = await repositoryAt(named.path);

	if (path === undefined) {
		throw new Error(`item ${item}: repository ${name} at ${named.path} is not the top level of a Git repository`);
	}

	if (repo !== undefined && (await repositoryAt(resolve(cwd, repo))) !== path) {
		throw new UsageError(`--repo ${repo} is not ${path}, the repository ${name} of item ${item}`);
	}

	return path;
}

/** The repositories of the project of the host of `client`; `undefined` when no entry of the host serves `repo`. */
async function listRepositories(client: Client) {
	try {
		return Value.Parse(REPOSITORIES, await client.requestEntry({ type: "repo", action: "list" }));
	} catch (error) {
		if (error instanceof Error && error.message.startsWith(UNSERVED)) return undefined;
		throw error;
	}
}
