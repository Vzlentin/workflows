import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { abortFix } from "./abort-entry.ts";
import { COMMIT, git, hostModel, repository, sandbox, setEntries, startHost, workflows } from "./support.ts";

let root: string;
let repo: string;
let start: string;

beforeEach(async () => {
	root = await sandbox();
	repo = join(root, "repo");
	start = await repository(repo);
});

afterEach(() => rm(root, { recursive: true, force: true }));

const ITEM = "# Fix the README typo\n\nThe README says wrold.";
const SUBJECT = "Fix the README typo";
const FIXED = "# Demo\n\nHello world\n";
const MESSAGE = "fix: judge findings";

/** The command line of a fix round of `ITEM` from `start`, with the implement message `MESSAGE`. */
const fixArgs = (...more: string[]) => ["fix", "--start", start, "--message", MESSAGE, ...more, ITEM];

describe("workflows fix", () => {
	it("is blocked with no judge when the round leaves the same tree and message, and puts HEAD back", async () => {
		await writeFile(join(repo, "README.md"), FIXED);
		git(repo, "commit", "-qam", `${COMMIT.subject}\n\n${COMMIT.body}`);
		const before = git(repo, "rev-parse", "HEAD");

		const run = await workflows(fixArgs("--json"), { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.status).toBe("blocked");
		expect(report).toEqual([`blocked ${SUBJECT}`, "I fixed the typo in README.md."]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["implement", "commit"]);
		expect(git(repo, "rev-parse", "HEAD")).toBe(before);
	});

	it("returns the status of an implement child run that ends with an unknown status", async () => {
		const scripts = join(repo, ".workflows", "scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "implement.js"), 'return { status: "weird", reply: "odd", report: ["weird"] }\n');
		git(repo, "add", ".workflows");
		git(repo, "commit", "-qm", "an implement with an unknown status");
		start = git(repo, "rev-parse", "HEAD");

		const run = await workflows(fixArgs("--json"), { cwd: repo });

		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "weird", reply: "odd" });
		expect(report).toEqual([`weird ${SUBJECT}`, "odd"]);
		expect(run.model.calls).toEqual([]);
		expect(git(repo, "rev-parse", "HEAD")).toBe(start);
	});

	it("ends as failed with no judge when a child run fails before the judge", async () => {
		const hook = join(repo, ".git", "hooks", "commit-msg");
		await writeFile(hook, `#!/bin/sh\nif grep -q '^${MESSAGE}' "$1"; then echo 'lint failed' >&2; exit 1; fi\n`);
		await chmod(hook, 0o755);

		const run = await workflows(fixArgs("--json"), { cwd: repo, script: { edits: [FIXED] } });

		expect(run.code).toBe(1);
		const { value: result, report } = JSON.parse(run.stdout[1] ?? "");
		expect(result.status).toBe("failed");
		expect(result.error).toMatch(/^child run \S+ failed: sh -c failed: lint failed$/);
		expect(report).toEqual([`fix failed on ${SUBJECT}: ${result.error}`]);
		expect(run.model.calls.map((call) => call.kind)).toEqual(["implement"]);
	});

	it("fails the run when its implement child run was aborted, and runs it again on resume", async () => {
		// The CLI sets the entry of this checkout before it starts a host, so the test starts the host itself.
		await setEntries({ workflows: fileURLToPath(new URL("abort-entry.ts", import.meta.url)) });
		abortFix.armed = true;
		const model = hostModel({ edits: [FIXED] });
		const host = await startHost("main", model.models);
		const run = await workflows(fixArgs(), { cwd: repo, host }).finally(() => host.close());

		expect(abortFix.armed).toBe(false);
		expect(run.code).toBe(1);
		expect(run.stderr.join("\n")).toMatch(/child run \S+ aborted: aborted/);
		expect(model.calls).toEqual([]);

		const resumed = await workflows(["resume", run.id ?? "", "--json"], { cwd: root, script: { edits: [FIXED] } });

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["implement", "commit", "judge"]);
		expect(JSON.parse(resumed.stdout[1] ?? "").value.status).toBe("judged");
		expect(await readFile(join(repo, "README.md"), "utf8")).toBe(FIXED);
	});

	it("resumes in its judge and makes one commit", async () => {
		const first = await workflows(fixArgs(), {
			cwd: repo,
			script: { edits: [FIXED], interruptAt: { kind: "judge", nth: 1 } },
		});

		expect(first.code).toBe(130);

		const resumed = await workflows(["resume", first.id ?? "", "--json"], { cwd: root });

		expect(resumed.code).toBe(0);
		expect(resumed.model.calls.map((call) => call.kind)).toEqual(["judge"]);
		const { value: result } = JSON.parse(resumed.stdout[1] ?? "");
		expect(result).toMatchObject({ status: "judged", shipped: { subject: COMMIT.subject, score: 1 } });
		expect(git(repo, "rev-list", "--count", `${start}..HEAD`)).toBe("1");
		expect(git(repo, "log", "-1", "--format=%B").trim()).toBe(`${COMMIT.subject}\n\n${COMMIT.body}`);
		const reflog = git(repo, "reflog", "--format=%gs").split("\n");
		expect(reflog.filter((line) => line === `commit: ${MESSAGE}`)).toHaveLength(1);
	});
});
