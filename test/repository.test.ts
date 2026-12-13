import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { writeProjects } from "./projects-entry.ts";
import { git, inputsOf, PASSING_JUDGE, repository, sandbox, setEntries, workflows } from "./support.ts";

const PROJECTS_ENTRY = fileURLToPath(new URL("./projects-entry.ts", import.meta.url));
const ITEMS_ENTRY = fileURLToPath(new URL("./items-entry.ts", import.meta.url));

const ITEM = "Fix the README typo";

/** The script `w` of the `.workflows/` of the repository `b`, which needs the prompt `note` of that folder. */
const B_SCRIPT = 'export const meta = { worktree: true }\nif (false) await prompts.note()\nreturn "b"';

/** The part of a saved input that comes from the `.workflows/` folder of the start. */
const PROJECT = Type.Object({
	tables: Type.String(),
	bundle: Type.Object({
		main: Type.String(),
		prompts: Type.Record(Type.String(), Type.String()),
		agents: Type.Record(Type.String(), Type.Unknown()),
	}),
});

/** The part of a saved input of a `worktree: true` run that names its repository. */
const WORKTREE = Type.Object({ worktree: Type.Object({ repository: Type.String() }) });

let root: string;
let a: string;
let b: string;

beforeEach(async () => {
	root = await sandbox();
	a = join(root, "a");
	b = join(root, "b");
	await repository(a);
	await repository(b);
	git(b, "checkout", "-qb", "feature");
	await writeFile(join(b, "README.md"), "# Demo\n\nHello world\n");
	git(b, "commit", "-qam", "fix the typo");
	const scripts = join(root, ".workflows", "scripts");
	await mkdir(scripts, { recursive: true });
	await writeFile(join(scripts, "w.js"), "export const meta = { worktree: true }\nreturn 1");
	await writeFile(join(scripts, "here.js"), "return cwd");
	const own = join(b, ".workflows");
	await mkdir(join(own, "scripts"), { recursive: true });
	await mkdir(join(own, "prompts"));
	await writeFile(join(own, "scripts", "w.js"), B_SCRIPT);
	await writeFile(join(own, "prompts", "note.md"), "Note the change.\n");
	await writeFile(join(own, "agents.json"), JSON.stringify({ fast: { thinking: "low" } }));
	await setEntries({ projects: PROJECTS_ENTRY });
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** The project of the entry: the repositories `a` and `b`, and the item 1 with `repository`. */
function project(repository?: string, names: readonly string[] = ["a", "b"]) {
	const repositories = names.map((name) => ({ name, path: join(root, name) }));

	return writeProjects({ repositories, items: { "1": repository === undefined ? {} : { repository } } });
}

/** The repository of the worktree of the run `id`, from its saved input. */
async function worktreeRepository(id: string | undefined): Promise<string> {
	const [input] = await inputsOf(id);

	return Value.Parse(WORKTREE, input).worktree.repository;
}

/** What the run `id` saved from its `.workflows/` folder: the folder, its script, its prompt `note` and its role `fast`. */
async function projectOf(id: string | undefined) {
	const { tables, bundle } = Value.Parse(PROJECT, (await inputsOf(id))[0]);

	return { tables, main: bundle.main, note: bundle.prompts.note, fast: bundle.agents.fast };
}

describe("a run that serves an item", () => {
	it("lands in the repository of the item, from a directory of another repository", async () => {
		await project("b");

		const judged = await workflows(["judge", "--json", "--serves", "item:1", "--item", ITEM], {
			cwd: a,
			script: { judge: PASSING_JUDGE },
		});

		expect([judged.code, judged.stderr.filter((line) => line.startsWith("workflows:"))]).toEqual([0, []]);
		const { value } = JSON.parse(judged.stdout[1] ?? "");
		expect(value.change).toEqual({ repository: await realpath(b), branch: "feature" });

		const shipped = await workflows(["w", "--serves", "item:1"], { cwd: root });
		expect(shipped.code).toBe(0);
		expect(await worktreeRepository(shipped.id)).toBe(await realpath(b));
	});

	it("loads .workflows/ from the repository of the item, from any directory", async () => {
		await project("b");
		const fromRoot = await workflows(["w", "--serves=item:1"], { cwd: root });
		const fromB = await workflows(["w", "--serves", "item:1"], { cwd: b });
		expect([fromRoot.code, fromRoot.stdout.at(-1), fromB.code, fromB.stdout.at(-1)]).toEqual([0, "b", 0, "b"]);

		const expected = {
			tables: join(await realpath(b), ".workflows"),
			main: B_SCRIPT,
			note: "Note the change.",
			fast: { thinking: "low" },
		};

		expect(await projectOf(fromRoot.id)).toEqual(expected);
		expect(await projectOf(fromB.id)).toEqual(expected);
	});

	it("lands in the only repository of the project when the item names none", async () => {
		await project(undefined, ["b"]);

		const run = await workflows(["w", "--serves", "item:1"], { cwd: root });
		expect(run.code).toBe(0);
		expect(await worktreeRepository(run.id)).toBe(await realpath(b));
	});

	it("refuses an item with no repository in a project of many, and keeps no run", async () => {
		await project();

		const run = await workflows(["w", "--serves", "item:1"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([
			1,
			"workflows: item 1 has no repository, and the project has 2: projects item set 1 --repository <name>",
		]);
		const listed = await workflows(["list", "--json"], { cwd: root });
		expect(JSON.parse(listed.stdout[0] ?? "")).toEqual([]);
	});

	it("refuses an item whose repository the project does not list", async () => {
		await project("c");

		const run = await workflows(["w", "--serves", "item:1"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([1, "workflows: item 1: the project has no repository c"]);
	});

	it("accepts the --repo of the item's repository and refuses another", async () => {
		await project("b");

		const same = await workflows(["w", "--serves", "item:1", "--repo", "b"], { cwd: root });
		expect(same.code).toBe(0);
		expect(await worktreeRepository(same.id)).toBe(await realpath(b));

		const other = await workflows(["w", "--serves", "item:1", "--repo", "a"], { cwd: root });
		expect([other.code, other.stderr[0]]).toEqual([
			2,
			`workflows: --repo a is not ${await realpath(b)}, the repository b of item 1`,
		]);
		const owned = await workflows(["w", "--serves", "item:1", "--repo", "octocat/b"], { cwd: root });
		expect(owned.code).toBe(2);
	});

	it("runs a script that runs here from the current directory when the item has no repository", async () => {
		await project();

		const run = await workflows(["here", "--serves", "item:1"], { cwd: root });
		expect([run.code, run.stdout.at(-1)]).toEqual([0, root]);
	});

	it("keeps --repo when the project lists no repository, or no entry serves repo", async () => {
		await project("b", []);
		const empty = await workflows(["w", "--serves", "item:1", "--repo", "a"], { cwd: root });
		expect(empty.code).toBe(0);
		expect(await worktreeRepository(empty.id)).toBe(await realpath(a));

		await project("b");
		await setEntries({ projects: ITEMS_ENTRY });
		const old = await workflows(["w", "--serves", "item:1", "--repo", "a"], { cwd: root });
		expect(old.code).toBe(0);
		expect(await worktreeRepository(old.id)).toBe(await realpath(a));
	});

	it("refuses a project with no repository outside Git, and names the command that adds one", async () => {
		await project("b", []);

		const run = await workflows(["w", "--serves", "item:1"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([
			1,
			`workflows: item 1: the project has no repository, and ${root} is not in a Git repository: projects repo add <name> <path>`,
		]);
		const listed = await workflows(["list", "--json"], { cwd: root });
		expect(JSON.parse(listed.stdout[0] ?? "")).toEqual([]);
	});

	it("refuses a host with no entry that serves repo outside Git", async () => {
		await setEntries({ projects: ITEMS_ENTRY });

		const run = await workflows(["w", "--serves", "item:1"], { cwd: root });
		expect([run.code, run.stderr[0]]).toEqual([
			1,
			`workflows: item 1: the project has no repository, and ${root} is not in a Git repository`,
		]);
	});
});
