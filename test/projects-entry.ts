/**
 * An entry of the test hosts that stands for the projects entry: it checks the label kind `item`, and serves the
 * request types `item` (`read`), `repo` (`list`) and `parley` (`show`) from `projects.json` next to harness's
 * entries.json, which `writeProjects` writes. `itemsEntry` serves only `item`, as a projects entry that lists no
 * repository.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { entriesPath } from "@vzlentin/harness/entries";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** The repositories of the project, the repository, text and edges of each item by ID, and the parleys by slug. */
const PROJECTS = Type.Object({
	repositories: Type.Array(Type.Object({ name: Type.String(), path: Type.String() })),
	items: Type.Record(
		Type.String(),
		Type.Object({
			repository: Type.Optional(Type.String()),
			text: Type.Optional(Type.String()),
			edges: Type.Optional(Type.Array(Type.Object({ from: Type.String(), kind: Type.String(), to: Type.String() }))),
		}),
	),
	parleys: Type.Optional(Type.Record(Type.String(), Type.Object({ status: Type.String(), text: Type.String() }))),
});

type Projects = Static<typeof PROJECTS>;

const ITEM_READ = Type.Object({ type: Type.Literal("item"), action: Type.Literal("read"), id: Type.Integer() });

const PARLEY_SHOW = Type.Object({ type: Type.Literal("parley"), action: Type.Literal("show"), slug: Type.String() });

const REPO_LIST = Type.Object({ type: Type.Literal("repo"), action: Type.Literal("list") });

/** The file of the project that the entry serves. */
function projectsPath(): string {
	return join(dirname(entriesPath()), "projects.json");
}

/** Writes the project that the entry serves. */
export async function writeProjects(projects: Projects): Promise<void> {
	await writeFile(projectsPath(), JSON.stringify(projects));
}

async function readProjects(): Promise<Projects> {
	return Value.Parse(PROJECTS, JSON.parse(await readFile(projectsPath(), "utf8")));
}

const itemRequest = {
	type: "item",
	schema: ITEM_READ,
	passive: () => true,
	handle: async ({ id }: Static<typeof ITEM_READ>) => {
		const item = (await readProjects()).items[String(id)];

		if (item === undefined) throw new Error(`no item ${id}`);

		return { id, ...item };
	},
};

const repoRequest = {
	type: "repo",
	schema: REPO_LIST,
	passive: () => true,
	handle: async () => ({ repositories: (await readProjects()).repositories }),
};

const parleyRequest = {
	type: "parley",
	schema: PARLEY_SHOW,
	passive: () => true,
	handle: async ({ slug }: Static<typeof PARLEY_SHOW>) => {
		const parley = (await readProjects()).parleys?.[slug];

		if (parley === undefined) throw new Error(`no parley ${slug}`);

		return { parley: { slug, status: parley.status }, text: parley.text };
	},
};

/** The entry with the request types `requests`. */
export function projectsEntry(requests: readonly (typeof itemRequest | typeof repoRequest | typeof parleyRequest)[]) {
	return {
		extensions: [],
		labels: [{ kind: "item", check: async () => {} }],
		requests,
		close: async () => {},
	};
}

export default function entry() {
	return projectsEntry([itemRequest, repoRequest, parleyRequest]);
}

/** The entry of a projects entry that serves `item` and not `repo`. */
export function itemsEntry() {
	return projectsEntry([itemRequest]);
}
