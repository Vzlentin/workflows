import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { writeProjects } from "./projects-entry.ts";
import { fake, git, inputsOf, repository, sandbox, setEntries, workflows } from "./support.ts";

const PROJECTS_ENTRY = fileURLToPath(new URL("./projects-entry.ts", import.meta.url));
const ITEMS_ENTRY = fileURLToPath(new URL("./items-entry.ts", import.meta.url));

const CONTRACT = "# Contract: parley-a\n\n1. Read the item from the host.\n";
const OTHER = "# Contract: parley-b\n\n1. Keep the order.\n";

let root: string;

beforeEach(async () => {
	root = await sandbox();
	const scripts = join(root, ".workflows", "scripts");
	await mkdir(scripts, { recursive: true });
	await writeFile(
		join(scripts, "item.js"),
		'export const meta = { args: { item: { type: "text", required: true, positional: true } } }\nreturn args.item',
	);
	await writeFile(
		join(scripts, "goal.js"),
		'export const meta = { args: { goal: { type: "text", required: true, positional: true } } }\nreturn args.goal',
	);
	await writeFile(
		join(scripts, "maybe.js"),
		'export const meta = { args: { item: { type: "text" } } }\nreturn "item" in args ? args.item : "none"',
	);
	await writeFile(
		join(scripts, "note.js"),
		'export const meta = { args: { note: { type: "text" } } }\nreturn "note" in args ? args.note : "none"',
	);
	await writeFile(
		join(scripts, "pause.js"),
		'export const meta = { args: { item: { type: "text", required: true } } }\nawait agent("Script: one")\nreturn args.item',
	);
	await setEntries({ projects: PROJECTS_ENTRY });
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** The edge of the parley `slug` that shapes the item 1. */
function parleyEdge(slug: string) {
	return { from: `parley:${slug}`, kind: "shapes", to: "item:1" };
}

/** The project of the entry: no repository, the item 1 with `text` and `edges`, and the parleys by slug. */
function project(
	item: { text?: string; edges?: { from: string; kind: string; to: string }[] },
	parleys: Record<string, { status: string; text: string }> = {},
) {
	return writeProjects({ repositories: [], items: { "1": item }, parleys });
}

/** The value that the run `argv` returns, with an empty stdin, as the `workflow` tool gives. */
async function value(argv: readonly string[], stdin = "") {
	const run = await workflows([...argv, "--json"], { cwd: root, stdin });
	expect([run.code, run.stderr.filter((line) => line.startsWith("workflows:"))]).toEqual([0, []]);

	return JSON.parse(run.stdout.at(-1) ?? "").value;
}

/** The runs that `workflows list` shows. */
async function listed() {
	const run = await workflows(["list", "--json"], { cwd: root });

	return JSON.parse(run.stdout[0] ?? "");
}

describe("a run that serves an item and gets no goal or item", () => {
	it("takes the contract word for word, then the text of the item", async () => {
		await project({ edges: [parleyEdge("a")] }, { a: { status: "contract", text: CONTRACT } });
		expect(await value(["item", "--serves", "item:1"])).toBe(CONTRACT);
		expect(await value(["goal", "--serves", "item:1"])).toBe(CONTRACT);

		await project({ text: "Item text.", edges: [parleyEdge("a")] }, { a: { status: "contract", text: CONTRACT } });
		expect(await value(["item", "--serves", "item:1"])).toBe(`${CONTRACT}\nItem text.\n`);
		expect(await value(["goal", "--serves", "item:1"])).toBe(`${CONTRACT}\nItem text.\n`);
	});

	it("takes the contracts in edge order, once each, and skips open and dropped parleys", async () => {
		await project(
			{
				edges: [
					parleyEdge("b"),
					parleyEdge("open"),
					{ from: "parley:x", kind: "blocks", to: "item:1" },
					parleyEdge("a"),
					parleyEdge("dropped"),
					parleyEdge("b"),
				],
			},
			{
				a: { status: "contract", text: CONTRACT },
				b: { status: "contract", text: OTHER },
				open: { status: "open", text: "# Open\n" },
				dropped: { status: "dropped", text: "# Dropped\n" },
			},
		);

		expect(await value(["item", "--serves", "item:1"])).toBe(`${OTHER}\n${CONTRACT}`);
	});

	it("takes the text of the item alone when no parley shapes it", async () => {
		await project({ text: "Item text, as it is" });
		expect(await value(["item", "--serves", "item:1"])).toBe("Item text, as it is");
	});

	it("keeps the goal or item that the caller gives", async () => {
		await project({ text: "Item text.", edges: [parleyEdge("a")] }, { a: { status: "contract", text: CONTRACT } });

		expect(await value(["item", "--serves", "item:1", "Given item"])).toBe("Given item");
		expect(await value(["goal", "--serves", "item:1", "--goal", "Given goal"])).toBe("Given goal");
		expect(await value(["item", "--serves", "item:1"], "Piped item\n")).toBe("Piped item\n");
	});

	it("reads no item text for a script with no goal or item", async () => {
		await project({ text: "Item text." });
		expect(await value(["note", "--serves", "item:1"])).toBe("none");
	});

	it("keeps the text of the start on resume after the host changes", async () => {
		await project({ text: "First text." });

		const first = await workflows(["pause", "--serves", "item:1"], {
			cwd: root,
			stdin: "",
			script: { failAt: { kind: "script", nth: 1 } },
		});

		expect(first.code).toBe(1);
		const [input] = await inputsOf(first.id);
		expect(input?.args).toEqual({ item: "First text." });

		await project({ text: "Second text." });
		const resumed = await workflows(["resume", first.id ?? "", "--json"], { cwd: root });
		expect(resumed.code).toBe(0);
		expect(JSON.parse(resumed.stdout.at(-1) ?? "").value).toBe("First text.");
	});

	it("gives an optional item the contract, and leaves it out with no contract and no text", async () => {
		await project({ edges: [parleyEdge("a")] }, { a: { status: "contract", text: CONTRACT } });
		expect(await value(["maybe", "--serves", "item:1"])).toBe(CONTRACT);

		await project({ text: " \n", edges: [parleyEdge("open")] }, { open: { status: "open", text: "# Open\n" } });
		expect(await value(["maybe", "--serves", "item:1"])).toBe("none");

		await setEntries({ projects: ITEMS_ENTRY });
		await project({});
		expect(await value(["maybe", "--serves", "item:1"])).toBe("none");
	});

	it("refuses a required item with no contract and no text, and keeps no run", async () => {
		await project({});
		const empty = await workflows(["item", "--serves", "item:1"], { cwd: root, stdin: "" });
		expect([empty.code, empty.stderr]).toEqual([1, ["workflows: item 1 has no contract and no text"]]);

		await project(
			{ edges: [parleyEdge("open"), parleyEdge("other")] },
			{
				open: { status: "open", text: "# Open\n" },
				other: { status: "open", text: "# Other\n" },
			},
		);
		const open = await workflows(["goal", "--serves", "item:1"], { cwd: root, stdin: "" });
		expect([open.code, open.stderr]).toEqual([
			1,
			["workflows: item 1 has no signed contract (open parley: open, other) and no text"],
		]);

		expect(await listed()).toEqual([]);
	});

	it("refuses an item whose shaping parley the host cannot show, with the host's error", async () => {
		await project({ text: "Item text.", edges: [parleyEdge("gone")] });
		const run = await workflows(["item", "--serves", "item:1"], { cwd: root, stdin: "" });
		expect([run.code, run.stderr]).toEqual([
			1,
			["workflows: item 1: parley gone shapes it, and parley show failed: no parley gone"],
		]);

		await setEntries({ projects: ITEMS_ENTRY });
		const unserved = await workflows(["item", "--serves", "item:1"], { cwd: root, stdin: "" });
		expect(unserved.code).toBe(1);
		expect(unserved.stderr[0]).toContain('no loaded entry serves request type "parley"');

		expect(await listed()).toEqual([]);
	});

	it("refuses a required item when no entry serves item", async () => {
		await setEntries();
		const run = await workflows(["item", "--serves", "item:1"], { cwd: root, stdin: "" });
		expect([run.code, run.stderr]).toEqual([
			1,
			["workflows: item 1: no entry of the host serves item, so give the item"],
		]);
		expect(await listed()).toEqual([]);
	});
});

describe("thermoloop that serves an item", () => {
	let repo: string;

	beforeEach(async () => {
		repo = join(root, "repo");
		await repository(repo);
		git(repo, "checkout", "-qb", "feature");
		await writeFile(join(repo, "README.md"), "# Demo\n\nHello world\n");
		git(repo, "commit", "-qam", "fix the typo");
		await fake(
			root,
			"gh",
			`[ "$*" = "pr view feature --json title,body" ] || exit 1
echo '{"title":"Fix the typo of the README","body":"It says wrold."}'
`,
		);
	});

	it("reviews against the contract of the item, and against the PR without one", async () => {
		await project({ edges: [parleyEdge("a")] }, { a: { status: "contract", text: CONTRACT } });

		const served = await workflows(["thermoloop", "--serves", "item:1"], {
			cwd: repo,
			stdin: "",
			script: { verdicts: ["SHIP"] },
		});

		expect(served.code).toBe(0);
		expect(served.model.find("review")?.prompt).toContain(`## item\n${CONTRACT}`);

		await project({});

		const fallback = await workflows(["thermoloop", "--serves", "item:1"], {
			cwd: repo,
			stdin: "",
			script: { verdicts: ["SHIP"] },
		});

		expect(fallback.code).toBe(0);
		expect(fallback.model.find("review")?.prompt).toContain("## item\n# Fix the typo of the README\n\nIt says wrold.");
	});
});
