// The guards that run before each review of a thermoloop round, with no model call.
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { git, progressOf, repository, sandbox, workflows } from "./support.ts";

let root: string;
let repo: string;

beforeEach(async () => {
	root = await sandbox();
	repo = join(root, "repo");
	await repository(repo);
	git(repo, "checkout", "-qb", "feature");
	await writeFile(join(repo, "README.md"), "# Demo\n\nHello world\n");
	git(repo, "commit", "-qam", "fix the typo");
});

afterEach(() => rm(root, { recursive: true, force: true }));

const ITEM = "Fix the README typo";

const THANKED = "# Demo\n\nHello world\nThanks.\n";

/** The change of a planted branch: files and their new text, deleted files, and renames `[from, to]`. */
type Plant = {
	readonly write?: Record<string, string>;
	readonly remove?: readonly string[];
	readonly rename?: readonly (readonly [string, string])[];
};

async function writeFiles(files: Record<string, string>): Promise<void> {
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(repo, path)), { recursive: true });
		await writeFile(join(repo, path), text);
	}
}

/** A branch `name` from main, with one commit of `change`. `base` is committed on main first. */
async function planted(name: string, change: Plant, base: Record<string, string> = {}): Promise<void> {
	git(repo, "checkout", "-q", "main");
	await writeFiles(base);
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "--allow-empty", "-m", `base of ${name}`);
	git(repo, "checkout", "-qb", name);
	await writeFiles(change.write ?? {});

	for (const path of change.remove ?? []) git(repo, "rm", "-q", path);

	for (const [from, to] of change.rename ?? []) {
		await mkdir(dirname(join(repo, to)), { recursive: true });
		git(repo, "mv", from, to);
	}

	git(repo, "add", "-A");
	git(repo, "commit", "-qm", `change of ${name}`);
}

/** Plants each case and expects an escalation of its path with its pattern, with no model call. */
async function expectEscalated(cases: readonly [string, Plant, Record<string, string>, string, string][]) {
	for (const [name, change, base, path, pattern] of cases) {
		await planted(name, change, base);

		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { verdicts: ["SHIP"] },
		});

		expect([name, run.code, run.model.calls.length]).toEqual([name, 1, 0]);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result.status).toBe("escalated");
		expect(result.reason).toBe(`the change edits selector paths that the work item does not allow: ${path}`);
		expect(result.findings).toBe(`${path} matches the selector ${pattern}, and the work item does not allow it.`);
	}
}

/** Plants a change of the path of each case, and expects a review (code 0) or an escalation (code 1) for its item. */
async function expectAllowed(cases: readonly [string, string, string, number][]) {
	for (const [name, path, item, code] of cases) {
		await planted(name.replaceAll(" ", "-"), { write: { [path]: "x\n" } });
		const run = await workflows(["thermoloop", "--item", item], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect([name, run.code, run.model.calls.map((call) => call.kind)]).toEqual([
			name,
			code,
			code === 0 ? ["review"] : [],
		]);
	}
}

describe("the germline tripwire of workflows thermoloop", () => {
	it("escalates a lint config edit that the work item does not allow on round 1, with no model call", async () => {
		await planted("lint", { write: { "vite.config.ts": "export default {}\n" } });

		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { verdicts: ["SHIP"] },
		});

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		const reason = "the change edits selector paths that the work item does not allow: vite.config.ts";
		const findings = "vite.config.ts matches the selector vite.config.ts, and the work item does not allow it.";
		expect(result).toMatchObject({ status: "escalated", rounds: 1, reason, findings, handoff: "" });
		expect(report).toEqual([`escalated ${ITEM} after 1 rounds`, reason, findings]);
		expect(run.model.calls).toEqual([]);
		expect(progressOf(run.stderr)).toEqual(["✓ round 1/3: review", "  ESCALATE"]);
		const dir = join(root, "state", "workflows", "runs", run.id ?? "");
		expect((await readdir(dir)).filter((name) => name.endsWith(".patch"))).toEqual([]);
	});

	it("escalates a change to each selector pattern, a deletion and a rename into or out of one", async () => {
		await expectEscalated([
			[
				"oxlint",
				{ write: { "tools/oxlint/rules/deep/rule.js": "x\n" } },
				{},
				"tools/oxlint/rules/deep/rule.js",
				"tools/oxlint/**",
			],
			["vite", { write: { "vite.config.ts": "x\n" } }, {}, "vite.config.ts", "vite.config.ts"],
			["github", { write: { ".github/workflows/ci.yml": "x\n" } }, {}, ".github/workflows/ci.yml", ".github/**"],
			[
				"prompts",
				{ write: { "workflows/prompts/review.md": "x\n" } },
				{},
				"workflows/prompts/review.md",
				"workflows/prompts/**",
			],
			["agents", { write: { "AGENTS.md": "x\n" } }, {}, "AGENTS.md", "AGENTS.md"],
			[
				"deleted",
				{ remove: ["workflows/prompts/old.md"] },
				{ "workflows/prompts/old.md": "old\n" },
				"workflows/prompts/old.md",
				"workflows/prompts/**",
			],
			[
				"into",
				{ rename: [["docs/rule.js", "tools/oxlint/rule.js"]] },
				{ "docs/rule.js": "rule\n" },
				"tools/oxlint/rule.js",
				"tools/oxlint/**",
			],
			[
				"out",
				{ rename: [[".github/ci.yml", "docs/ci.yml"]] },
				{ ".github/ci.yml": "ci\n" },
				".github/ci.yml",
				".github/**",
			],
		]);
	});

	it("escalates before the review of round 2 when the fix round edits a selector path", async () => {
		const run = await workflows(["thermoloop", "--json", "--item", ITEM], {
			cwd: repo,
			script: { edits: ["export default {}\n"], editPath: "vite.config.ts", verdicts: ["FIX", "SHIP"] },
		});

		expect(run.code).toBe(1);
		const { value: result } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({
			status: "escalated",
			rounds: 2,
			reason: "the change edits selector paths that the work item does not allow: vite.config.ts",
		});
		expect(result.findings).toContain("vite.config.ts matches the selector vite.config.ts");
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings", "implement"]);
		expect(progressOf(run.stderr).slice(-2)).toEqual(["✓ round 2/3: review", "  ESCALATE"]);
	});

	it("reviews a selector change that the work item allows, and escalates the near misses", async () => {
		await expectAllowed([
			["named", "vite.config.ts", "Turn off a rule in vite.config.ts.", 0],
			["pattern", "tools/oxlint/rules/a.js", "Change the rules in `tools/oxlint/**`.", 0],
			["folder", ".github/workflows/ci.yml", "Edit .github/workflows/ to run the tests.", 0],
			["children", "tools/oxlint/rules/b.js", "Edit tools/oxlint/rules/* for the new rule.", 0],
			["flag", "AGENTS.md", "Fix the typo. allow-selectors", 0],
			["phrase", "workflows/prompts/review.md", "Authorize editing the germline for the review prompt.", 0],
			["other folder", "vite.config.ts", "Fix docs/vite.config.ts.", 1],
			["longer name", "vite.config.ts", "Remove vite.config.ts.bak.", 1],
			["sibling", "tools/oxlint/rules/b.js", "Fix tools/oxlint/rules/a.js.", 1],
			["nested children", "tools/oxlint/rules/deep/c.js", "Edit tools/oxlint/rules/* for the new rule.", 1],
			["prose", "AGENTS.md", "Allow selectors in the query API.", 1],
			["negated", "AGENTS.md", "Do not allow changing selectors.", 1],
		]);
	});

	it("escalates a change to each Tear selector pattern, a deletion and a rename into or out of one", async () => {
		await expectEscalated([
			["tear-root", { write: { "parley.tear.ts": "x\n" } }, {}, "parley.tear.ts", "**/*.tear.ts"],
			["tear-nested", { write: { "test/parley.tear.ts": "x\n" } }, {}, "test/parley.tear.ts", "**/*.tear.ts"],
			["system", { write: { "src/app/parley.system.ts": "x\n" } }, {}, "src/app/parley.system.ts", "**/*.system.ts"],
			["pins", { write: { "tear.pins.json": "{}\n" } }, {}, "tear.pins.json", "tear.pins.json"],
			["tear-tools", { write: { "tools/tear/bin/run.js": "x\n" } }, {}, "tools/tear/bin/run.js", "tools/tear/**"],
			[
				"tear-deleted",
				{ remove: ["test/old.tear.ts"] },
				{ "test/old.tear.ts": "old\n" },
				"test/old.tear.ts",
				"**/*.tear.ts",
			],
			[
				"tear-into",
				{ rename: [["docs/spec.ts", "test/spec.tear.ts"]] },
				{ "docs/spec.ts": "spec\n" },
				"test/spec.tear.ts",
				"**/*.tear.ts",
			],
			[
				"system-out",
				{ rename: [["test/old.system.ts", "docs/old.ts"]] },
				{ "test/old.system.ts": "old\n" },
				"test/old.system.ts",
				"**/*.system.ts",
			],
			["tear-both", { write: { "tools/tear/parley.tear.ts": "x\n" } }, {}, "tools/tear/parley.tear.ts", "**/*.tear.ts"],
		]);
	});

	it("reviews a Tear selector change that the work item allows, and escalates the near misses", async () => {
		await expectAllowed([
			["tear path", "test/parley.tear.ts", "Fix test/parley.tear.ts.", 0],
			["pins path", "tear.pins.json", "Update `tear.pins.json` for the new pin.", 0],
			["tear pattern", "test/parley.tear.ts", "Rewrite the specs in `**/*.tear.ts`.", 0],
			["system pattern", "src/parley.system.ts", "Rewrite the systems in **/*.system.ts.", 0],
			["tear folder", "tools/tear/bin/run.js", "Edit tools/tear/ for the runner.", 0],
			["tear flag", "test/parley.tear.ts", "Fix the spec. allow-selectors", 0],
			["both selectors path", "tools/tear/parley.tear.ts", "Fix tools/tear/parley.tear.ts.", 0],
			["both selectors", "tools/tear/parley.tear.ts", "Edit tools/tear/ and **/*.tear.ts.", 0],
			["test folder", "test/parley.tear.ts", "Fix the tests in test/.", 1],
			["test glob", "test/parley.tear.ts", "Fix the tests in test/**.", 1],
			["tear backup", "test/parley.tear.ts", "Remove test/parley.tear.ts.bak.", 1],
			["src folder", "src/parley.system.ts", "Refactor src/ for the new API.", 1],
			["system backup", "test/parley.system.ts", "Remove test/parley.system.ts.bak.", 1],
			["docs pins", "tear.pins.json", "Fix docs/tear.pins.json.", 1],
			["tear children", "tools/tear/bin/run.js", "Edit tools/tear/* for the runner.", 1],
			["tear negated", "test/parley.tear.ts", "Do not allow changing selectors.", 1],
			["suffix only", "tools/tear/parley.tear.ts", "Rewrite the specs in **/*.tear.ts.", 1],
			["folder only", "tools/tear/parley.tear.ts", "Edit tools/tear/ for the runner.", 1],
			["oxlint folder only", "tools/oxlint/parley.tear.ts", "Edit tools/oxlint/ for the rule.", 1],
		]);
	});

	it("reviews changes outside the selector paths as before", async () => {
		await planted("outside", {
			write: {
				"sub/AGENTS.md": "x\n",
				"src/vite.config.ts": "x\n",
				"docs/github.md": "x\n",
				"docs/tear.pins.json": "{}\n",
				"test/parley.tear.ts.bak": "x\n",
				"test/parley.system.ts.bak": "x\n",
				".tear.ts": "x\n",
				"test/.tear.ts": "x\n",
				".system.ts": "x\n",
				"test/.system.ts": "x\n",
				"src/tools/tear/run.js": "x\n",
			},
		});

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
	});
});

const RACE_OPEN = "refuses the end of an open parley when a round adds an open ask after its asks drop";
const RACE_TWO = "refuses the second of two ends of the same contract when the first ends it after its read";

/** A test file with the imports `imports` and the `it` calls of `names`. */
function suite(imports: readonly string[], names: readonly string[]): string {
	const lines = imports.map((spec) => `import { thing } from "${spec}";`);
	const cases = names.map((name) => `\tit("${name}", async () => {\n\t\texpect(thing).toBeDefined();\n\t});`);

	return `${lines.join("\n")}\nimport { describe, expect, it } from "vite-plus/test";\n\ndescribe("suite", () => {\n${cases.join("\n\n")}\n});\n`;
}

/** The `## findings` section of a review prompt, up to the next section. */
function findingsOf(prompt: string): string | undefined {
	return /## findings\n([\s\S]*?)\n\n## /.exec(prompt)?.[1];
}

const CHECK_F0 =
	"The findings start with F0 findings: tests that the change deletes while their target file still exists. Check each F0: confirm that the tested behavior is gone by design, or report a finding to restore the test.";

describe("the deleted-test check of workflows thermoloop", () => {
	it("gives the round 1 review an F0 for each deleted race test of the planted P2 change, with no model call", async () => {
		const parleys = "../src/projects/parleys.ts";
		const kept = "ends an open parley atomically";
		await planted(
			"p2",
			{
				write: {
					"src/projects/parleys.ts": "export const thing = 2;\n",
					"test/parley.test.ts": suite([parleys], [kept]),
				},
			},
			{
				"src/projects/parleys.ts": "export const thing = 1;\n",
				"test/parley.test.ts": suite([parleys], [kept, RACE_OPEN, RACE_TWO]),
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		const prompt = run.model.find("review")?.prompt ?? "";
		expect(findingsOf(prompt)).toBe(
			[
				`F0: deleted test "${RACE_OPEN}" in test/parley.test.ts; target src/projects/parleys.ts still exists.`,
				`F0: deleted test "${RACE_TWO}" in test/parley.test.ts; target src/projects/parleys.ts still exists.`,
			].join("\n"),
		);
		expect(prompt).toContain(`Number the findings F1..Fn. ${CHECK_F0}\n\nWhen you are done`);
	});

	it("gives no F0 for a test deleted with its target file", async () => {
		await planted(
			"gone",
			{ write: { "test/foo.test.ts": suite(["./support.ts", "../src/foo.ts"], ["keeps"]) }, remove: ["src/foo.ts"] },
			{
				"src/foo.ts": "export const thing = 1;\n",
				"test/support.ts": "export const thing = 1;\n",
				"test/foo.test.ts": suite(["./support.ts", "../src/foo.ts"], ["keeps", "drops"]),
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		const prompt = run.model.find("review")?.prompt ?? "";
		expect(prompt).not.toContain("F0");
		expect(findingsOf(prompt)).toBeUndefined();
	});

	it("gives an F0 for each test of a deleted test file whose target file still exists", async () => {
		const file =
			'import { double } from "../src/bar.js";\nimport { expect, it, test } from "vite-plus/test";\n\n' +
			'it.each([1, 2])("doubles %i", (n) => {\n\texpect(double(n)).toBe(n * 2);\n});\n\n' +
			'test("doubles zero", () => {\n\texpect(/0/.test(String(double(0)))).toBe(true);\n});\n';

		await planted(
			"whole",
			{ remove: ["test/bar.test.ts"] },
			{ "src/bar.ts": "export const double = (n: number) => n * 2;\n", "test/bar.test.ts": file },
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(
			[
				'F0: deleted test "doubles %i" in test/bar.test.ts; target src/bar.ts still exists.',
				'F0: deleted test "doubles zero" in test/bar.test.ts; target src/bar.ts still exists.',
			].join("\n"),
		);
	});

	it("reads the tests and imports of a deleted test file past type arguments, comments and regexes in templates", async () => {
		const file =
			'import {\n\t// don\'t remove: the tests need it\n\tutil,\n} from "../src/lib/util.js";\n' +
			'import { describe, expect, it, test } from "vite-plus/test";\n\n' +
			'describe("label", () => {\n' +
			'\tconst label = (n: number) => `n ${n} is ${/"/.test(String(n)) ? "quoted" : "plain"}`;\n\n' +
			'\tit("labels one", () => {\n\t\texpect(label(1)).toBe("n 1 is plain");\n\t});\n});\n\n' +
			'it.each<number>([1, 2])("labels %i", (n) => {\n\texpect(util(n)).toBe(String(n));\n});\n\n' +
			'test("labels zero", () => {\n\texpect(label(0)).toBe("n 0 is plain");\n});\n';

		await planted(
			"parse",
			{ remove: ["test/parse.test.ts"] },
			{ "src/lib/util.ts": "export const util = String;\n", "test/parse.test.ts": file },
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(
			[
				'F0: deleted test "labels one" in test/parse.test.ts; target src/lib/util.ts still exists.',
				'F0: deleted test "labels %i" in test/parse.test.ts; target src/lib/util.ts still exists.',
				'F0: deleted test "labels zero" in test/parse.test.ts; target src/lib/util.ts still exists.',
			].join("\n"),
		);
	});

	it("gives an F0 for each deleted propTest case, also in a deleted test file, and none for a member call", async () => {
		const props =
			'import { prop } from "../src/prop.ts";\nimport { expect } from "vite-plus/test";\nimport { propTest } from "./support.ts";\n\n' +
			'propTest("keeps order", () => {\n\texpect(prop(1)).toBe(1);\n});\n\n' +
			'propTest("drops nothing", () => {\n\texpect(prop(2)).toBe(2);\n});\n';

		const whole =
			'import { prop } from "../src/prop.ts";\nimport { expect } from "vite-plus/test";\nimport { propTest } from "./support.ts";\n\n' +
			'propTest.skipIf(false)("skips never", () => {\n\texpect(prop(3)).toBe(3);\n});\n\n' +
			'propTest.each<number>([1, 2])("holds for %i", (n) => {\n\texpect(prop(n)).toBe(n);\n});\n';

		const members =
			'import { prop } from "../src/prop.ts";\nimport { expect, it } from "vite-plus/test";\n\n' +
			"const obj = { propTest: (name: string) => name };\nfunction propTest(name: string) {\n\treturn name;\n}\n\n" +
			'obj.propTest("member case");\n\n' +
			'it("keeps", () => {\n\texpect(prop(propTest("declared case"))).toBe("declared case");\n});\n';

		await planted(
			"props",
			{
				write: {
					"test/prop.test.ts": props.replace(/\npropTest\("drops nothing"[\s\S]*$/, ""),
					"test/member.test.ts": members.replace('obj.propTest("member case");\n\n', ""),
				},
				remove: ["test/whole.test.ts"],
			},
			{
				"src/prop.ts": "export const prop = <T>(value: T) => value;\n",
				"test/support.ts": 'export { test as propTest } from "vite-plus/test";\n',
				"test/prop.test.ts": props,
				"test/whole.test.ts": whole,
				"test/member.test.ts": members,
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(
			[
				'F0: deleted test "drops nothing" in test/prop.test.ts; target src/prop.ts still exists.',
				'F0: deleted test "skips never" in test/whole.test.ts; target src/prop.ts still exists.',
				'F0: deleted test "holds for %i" in test/whole.test.ts; target src/prop.ts still exists.',
			].join("\n"),
		);
	});

	it("takes no import in a template string as a target of a deleted test", async () => {
		const file =
			'import { gen } from "../src/gen.ts";\nimport { expect, it } from "vite-plus/test";\n\n' +
			'const fixture = `\nimport { other } from "../src/other.ts";\n`;\n\n' +
			'it("generates", () => {\n\texpect(gen(fixture)).toBe(fixture);\n});\n';

		await planted(
			"fixture",
			{ remove: ["test/gen.test.ts", "src/gen.ts"] },
			{
				"src/gen.ts": "export const gen = String;\n",
				"src/other.ts": "export const other = 1;\n",
				"test/gen.test.ts": file,
			},
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.find("review")?.prompt).not.toContain("F0");
	});

	it("checks the deleted tests again in round 2, before the findings ledger", async () => {
		const before = suite(["../src/foo.ts"], ["keeps", "drops"]);
		const base = { "src/foo.ts": "export const thing = 1;\n", "test/foo.test.ts": before };
		const f0 = 'F0: deleted test "drops" in test/foo.test.ts; target src/foo.ts still exists.';

		const cases: readonly [string, string, string][] = [
			["restored", "test/foo.test.ts", before],
			["kept-deleted", "README.md", THANKED],
		];

		for (const [name, editPath, edit] of cases) {
			await planted(name, { write: { "test/foo.test.ts": suite(["../src/foo.ts"], ["keeps"]) } }, base);

			const run = await workflows(["thermoloop", "--item", ITEM], {
				cwd: repo,
				script: { edits: [edit], editPath, verdicts: ["FIX", "SHIP"] },
			});

			expect([name, run.code]).toEqual([name, 0]);
			expect(run.model.calls.map((call) => call.kind)).toEqual(["review", "findings", "implement", "review"]);
			expect(findingsOf(run.model.find("review")?.prompt ?? "")).toBe(f0);
			const second = run.model.find("review", 1)?.prompt ?? "";
			const ledger = findingsOf(second) ?? "";
			expect(ledger).toMatch(/(?:^|\n)Findings 1: /);

			if (name === "restored") {
				expect(second).not.toContain("F0");
				expect(ledger.startsWith("Findings 1: ")).toBe(true);
			} else {
				expect(ledger.startsWith(`${f0}\n\nFindings 1: `)).toBe(true);
				expect(second).toContain(`no fix round settles a contested rebuttal. ${CHECK_F0}\n\nWhen you are done`);
			}
		}
	});

	it("gives no F0 for a change that edits and adds tests without deleting one", async () => {
		await planted(
			"added",
			{
				write: {
					"src/foo.ts": "export const thing = 2;\n",
					"test/foo.test.ts": suite(["../src/foo.ts"], ["keeps", "adds"]).replace("toBeDefined", "toBe(2)"),
				},
			},
			{ "src/foo.ts": "export const thing = 1;\n", "test/foo.test.ts": suite(["../src/foo.ts"], ["keeps"]) },
		);

		const run = await workflows(["thermoloop", "--item", ITEM], { cwd: repo, script: { verdicts: ["SHIP"] } });

		expect(run.code).toBe(0);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["review"]);
		const patch = join(root, "state", "workflows", "runs", run.id ?? "", "round-1.patch");
		expect(run.model.find("review")?.prompt).toMatch(
			new RegExp(
				`## item\\n${ITEM}\\n\\n## change\\n${patch}\\n\\n## scope\\nCheck the change in this order[^\\n]*Number the findings F1\\.\\.Fn\\.\\n\\nWhen you are done`,
			),
		);
	});
});
