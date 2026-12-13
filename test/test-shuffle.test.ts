import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import config from "../vite.config.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The output of `vp test <args> test/states.test.ts`, which must pass. */
function vpTest(args: readonly string[]): string {
	const vp = join(ROOT, "node_modules/.bin/vp");
	const run = spawnSync(vp, ["test", ...args, "test/states.test.ts"], { cwd: ROOT, encoding: "utf8" });
	expect(run.status, run.stdout + run.stderr).toBe(0);

	return run.stdout + run.stderr;
}

describe("the order of the tests", { timeout: 60_000 }, () => {
	it("shuffles the test files and the tests in each file", () => {
		expect([true, { files: true, tests: true }]).toContainEqual(config.test?.sequence?.shuffle);
	});

	it("prints a new seed on each run, and the seed that --sequence.seed gives", () => {
		expect(vpTest([])).toMatch(/Running tests with seed "\d+"/);
		expect(vpTest(["--sequence.seed", "42"])).toContain('Running tests with seed "42"');
	});
});
