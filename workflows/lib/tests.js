// Script lib: deleted tests.

/** A JS or TS test file: `*.test.<ext>`, `*.spec.<ext>`, or a file under a `__tests__` folder. */
const TEST_FILE = /(?:^|\/)__tests__\/.+\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** A folder of tests or fixtures: its files are not the target of a test. */
const TEST_FOLDER = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__)\//;

const SOURCE_EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];

/** The words after which a `/` starts a regular expression, not a division. */
const BEFORE_REGEX = new Set([
	"return",
	"typeof",
	"case",
	"do",
	"else",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"instanceof",
	"yield",
	"await",
]);

/** The functions whose calls are test cases. */
const TEST_CALLS = new Set(["it", "test", "propTest"]);

/** The modifiers of a test call that take their own arguments before the test call, as `it.each([...])(...)`. */
const WITH_ARGUMENTS = new Set(["each", "for", "skipIf", "runIf"]);

/** The index after the end of the line at `at`. */
function lineEnd(source, at) {
	const end = source.indexOf("\n", at);

	return end === -1 ? source.length : end + 1;
}

/** The index after the end of the block comment at `at`. */
function blockEnd(source, at) {
	const end = source.indexOf("*/", at + 2);

	return end === -1 ? source.length : end + 2;
}

/** The index of the quote that closes the string at `at`, or of the end of its line when it does not close. */
function quoteEnd(source, at) {
	let index = at + 1;

	while (index < source.length && source[index] !== source[at] && source[index] !== "\n")
		index += source[index] === "\\" ? 2 : 1;

	return index;
}

/** The index after the regular expression at `at`, with its flags. */
function regexEnd(source, at) {
	let index = at + 1;
	let inClass = false;

	while (index < source.length && source[index] !== "\n" && (inClass || source[index] !== "/")) {
		if (source[index] === "[") inClass = true;
		else if (source[index] === "]") inClass = false;

		index += source[index] === "\\" ? 2 : 1;
	}

	index++;

	while (index < source.length && /\w/.test(source[index])) index++;

	return index;
}

/** True when a `/` after the token `before` starts a regular expression. */
function regexAllowed(before) {
	if (before === undefined) return true;

	if (before.kind === "word") return BEFORE_REGEX.has(before.value);

	return before.kind === "punct" && !")]}".includes(before.value);
}

/**
 * Reads the rest of a template from `at` up to its closing backtick, or up to a `${`, whose `}` comes back here through
 * `braces`. At the end, the tokens of its substitutions give way to one string token, the source of the template.
 */
function templateRest(source, at, open, tokens, braces) {
	let index = at;

	while (index < source.length && source[index] !== "`") {
		if (source.startsWith("${", index)) {
			// The `{` lets a `/` that starts the substitution read as a regular expression.
			tokens.push({ kind: "punct", value: "{" });
			braces.push(open);

			return index + 2;
		}

		index += source[index] === "\\" ? 2 : 1;
	}

	tokens.length = open.count;
	tokens.push({ kind: "string", value: source.slice(open.start + 1, index) });

	return index + 1;
}

/** The tokens of JS or TS source: words, strings (quotes and templates), regular expressions and punctuation, without comments. */
function jsTokens(source) {
	const tokens = [];
	// For each open `{`: undefined, or the template whose `${` opens it.
	const braces = [];
	let at = 0;

	while (at < source.length) {
		const char = source[at];
		const pair = source.slice(at, at + 2);

		if (/\s/.test(char)) at++;
		else if (pair === "//") at = lineEnd(source, at);
		else if (pair === "/*") at = blockEnd(source, at);
		else if (char === '"' || char === "'") {
			const end = quoteEnd(source, at);

			tokens.push({ kind: "string", value: source.slice(at + 1, end) });
			at = end + 1;
		} else if (char === "`") at = templateRest(source, at + 1, { start: at, count: tokens.length }, tokens, braces);
		else if (char === "}" && braces.at(-1) !== undefined)
			at = templateRest(source, at + 1, braces.pop(), tokens, braces);
		else if (char === "/" && regexAllowed(tokens.at(-1))) {
			tokens.push({ kind: "regex", value: "" });
			at = regexEnd(source, at);
		} else if (/[\w$]/.test(char)) {
			const word = /^[\w$]+/.exec(source.slice(at, at + 256))[0];

			tokens.push({ kind: "word", value: word });
			at += word.length;
		} else {
			if (char === "{") braces.push(undefined);
			else if (char === "}") braces.pop();

			tokens.push({ kind: "punct", value: char });
			at++;
		}
	}

	return tokens;
}

/** True when `token` is the punctuation `value`. */
function isPunct(token, value) {
	return token?.kind === "punct" && token.value === value;
}

/** The index of the `)` that closes the `(` at `at`. */
function closingParen(tokens, at) {
	let depth = 0;

	for (let index = at; index < tokens.length; index++) {
		if (isPunct(tokens[index], "(")) depth++;
		else if (isPunct(tokens[index], ")") && --depth === 0) return index;
	}

	return tokens.length;
}

/** The index after the type arguments `<...>` at `at`, or `at` when none start there. A `>` after `=` is an arrow. */
function afterTypeArguments(tokens, at) {
	if (!isPunct(tokens[at], "<")) return at;

	let depth = 0;

	for (let index = at; index < tokens.length; index++) {
		if (isPunct(tokens[index], "<")) depth++;
		else if (isPunct(tokens[index], ">") && !isPunct(tokens[index - 1], "=") && --depth === 0) return index + 1;
	}

	return tokens.length;
}

/**
 * The names of the test cases of JS or TS source: the first string argument of each `it(...)`, `test(...)` and
 * `propTest(...)` call, with chained modifiers such as `.each([...])`, `.each<T>([...])`, `.skipIf(...)`, `.only` or
 * `.todo`. A member call such as `re.test(...)` is not a test case.
 */
function testNames(tokens) {
	const found = [];

	for (const [index, token] of tokens.entries()) {
		if (token.kind !== "word" || !TEST_CALLS.has(token.value)) continue;

		const before = tokens[index - 1];

		if (isPunct(before, ".") || (before?.kind === "word" && before.value === "function")) continue;

		let at = index + 1;

		while (isPunct(tokens[at], ".") && tokens[at + 1]?.kind === "word") {
			const modifier = tokens[at + 1].value;
			at += 2;

			if (!WITH_ARGUMENTS.has(modifier)) continue;

			at = afterTypeArguments(tokens, at);

			if (tokens[at]?.kind === "string") at++;
			else if (isPunct(tokens[at], "(")) at = closingParen(tokens, at) + 1;
		}

		if (isPunct(tokens[at], "(") && tokens[at + 1]?.kind === "string") found.push(tokens[at + 1].value);
	}

	return found;
}

/** The names of `before` that `after` does not have, each as many times as `before` has it more. */
function removedNames(before, after) {
	const left = new Map();

	for (const name of after) left.set(name, (left.get(name) ?? 0) + 1);

	return before.filter((name) => {
		const count = left.get(name) ?? 0;

		if (count === 0) return true;

		left.set(name, count - 1);

		return false;
	});
}

/** True when `token` is the word `value`. */
function isWord(token, value) {
	return token?.kind === "word" && token.value === value;
}

/** The specifier of the `import` or `export` statement at `at`, or undefined: `import type` and `export type` load nothing. */
function staticSpecifier(tokens, at) {
	const next = tokens[at + 1];

	if (isWord(tokens[at], "import")) {
		if (next?.kind === "string") return next.value;

		const after = tokens[at + 2];

		if (isWord(next, "type") && !isWord(after, "from") && !isPunct(after, ",")) return undefined;

		if (next?.kind !== "word" && !isPunct(next, "{") && !isPunct(next, "*")) return undefined;
	} else if (!isPunct(next, "{") && !isPunct(next, "*")) return undefined;

	for (let index = at + 1; index < tokens.length; index++) {
		const token = tokens[index];

		if (isWord(token, "from") && tokens[index + 1]?.kind === "string") return tokens[index + 1].value;

		if (token.kind === "string" || isPunct(token, ";") || isWord(token, "import") || isWord(token, "export"))
			return undefined;
	}

	return undefined;
}

/** The runtime imports of JS or TS tokens: `import`, `export ... from`, `import(...)` and `require(...)`, not `import type`. */
function importSpecifiers(tokens) {
	const specs = [];

	for (const [index, token] of tokens.entries()) {
		if (isPunct(tokens[index - 1], ".")) continue;

		if (
			(isWord(token, "import") || isWord(token, "require")) &&
			isPunct(tokens[index + 1], "(") &&
			tokens[index + 2]?.kind === "string" &&
			isPunct(tokens[index + 3], ")")
		)
			specs.push(tokens[index + 2].value);
		else if (isWord(token, "import") || isWord(token, "export")) {
			const spec = staticSpecifier(tokens, index);

			if (spec !== undefined) specs.push(spec);
		}
	}

	return specs;
}

/** The path `spec` relative to the folder `dir`, with `.` and `..` resolved. */
function joinedPath(dir, spec) {
	const parts = dir === "" ? [] : dir.split("/");

	for (const part of spec.split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "." && part !== "") parts.push(part);
	}

	return parts.join("/");
}

/** The files that an import of `path` may load: itself, its TS file for a JS path, with an extension, or its index. */
function importCandidates(path) {
	return [
		path,
		path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2"),
		...SOURCE_EXTENSIONS.map((extension) => `${path}.${extension}`),
		...SOURCE_EXTENSIONS.map((extension) => `${path}/index.${extension}`),
	];
}

/** True when `path` can be the target of a test: not a test file and not in a folder of tests or fixtures. */
function isTestTarget(path) {
	return !TEST_FILE.test(path) && !TEST_FOLDER.test(path);
}

/** The tracked files at `ref`. */
async function trackedFiles(ref) {
	const listed = await sh(["git", "ls-tree", "-r", "--name-only", "-z", ref]);

	return new Set(listed.split("\0").filter((path) => path !== ""));
}

/**
 * The target files of the test file `file`: the files of `tracked` that its `sources` import with a relative path, else
 * the files of the same stem, without the test files. `sources` are the tokens of the test file.
 */
function testTargets(file, sources, tracked) {
	const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
	const targets = new Set();

	for (const tokens of sources) {
		for (const spec of importSpecifiers(tokens)) {
			if (!spec.startsWith("./") && !spec.startsWith("../")) continue;

			const path = importCandidates(joinedPath(dir, spec)).find((candidate) => tracked.has(candidate));

			if (path !== undefined && isTestTarget(path)) targets.add(path);
		}
	}

	if (targets.size > 0) return [...targets];

	const stem = file
		.slice(dir === "" ? 0 : dir.length + 1)
		.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, "")
		.replace(/\.[cm]?[jt]sx?$/, "");

	return [...tracked].filter(
		(path) =>
			isTestTarget(path) &&
			SOURCE_EXTENSIONS.some((extension) => path === stem + "." + extension || path.endsWith(`/${stem}.${extension}`)),
	);
}

/**
 * The test cases that the change from `from` to `HEAD` removes while a target file of their test file still exists at
 * `HEAD`: `{ file, name, targets }`. `paths` are the changed paths, default `changedPaths(from)`. `targets` are the
 * target files at `HEAD`, the changed ones first, and empty when the test file has no target. A test whose targets are
 * all deleted is left out. It only reads, so a repeat is safe, and with no changed test file it runs no Git command.
 */
async function deletedTests(from, paths) {
	const changed = paths ?? (await changedPaths(from));
	const deleted = [];
	let tracked;
	let head;

	for (const file of changed.filter((path) => TEST_FILE.test(path))) {
		const before = await sh(["git", "show", `${from}:${file}`], { settle: true });

		if (before.error !== undefined) continue;

		const after = await sh(["git", "show", `HEAD:${file}`], { settle: true });
		const beforeTokens = jsTokens(before);
		const nowTokens = jsTokens(after.error === undefined ? after : "");
		const names = removedNames(testNames(beforeTokens), testNames(nowTokens));

		if (names.length === 0) continue;

		if (head === undefined) {
			head = await trackedFiles("HEAD");
			tracked = new Set([...(await trackedFiles(from)), ...head]);
		}

		const targets = testTargets(file, [beforeTokens, nowTokens], tracked);
		const kept = targets.filter((path) => head.has(path));

		if (targets.length > 0 && kept.length === 0) continue;

		kept.sort((a, b) => Number(!changed.includes(a)) - Number(!changed.includes(b)));

		for (const name of names) deleted.push({ file, name, targets: kept });
	}

	return deleted;
}
