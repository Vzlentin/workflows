// Script lib: the germline tripwire.

/**
 * The paths that select the work (lint, checks, CI, prompts, agent rules, Tear specs and pins). A change to one of them
 * that the work item does not allow ends a review loop before any review. `root` is a folder that a pattern takes with
 * all its files, `path` is one file at the root of the repository, and `suffix` is the end of a file name in any
 * folder, after a stem that is not empty.
 */
const SELECTORS = [
	{ pattern: "tools/oxlint/**", root: "tools/oxlint" },
	{ pattern: "vite.config.ts", path: "vite.config.ts" },
	{ pattern: ".github/**", root: ".github" },
	{ pattern: "workflows/prompts/**", root: "workflows/prompts" },
	{ pattern: "AGENTS.md", path: "AGENTS.md" },
	{ pattern: "**/*.tear.ts", suffix: ".tear.ts" },
	{ pattern: "**/*.system.ts", suffix: ".system.ts" },
	{ pattern: "tear.pins.json", path: "tear.pins.json" },
	{ pattern: "tools/tear/**", root: "tools/tear" },
];

/** A work item that says this, with no `not`, `no`, `never` or `n't` before it, allows a change to any selector. */
const AUTHORIZED =
	/(?<!(?:\bnot|\bno|\bnever|n't)\s+)(?:\ballow-(?:selectors|germline)\b|\b(?:allow|authori[sz]e|permit)\s+(?:changing|editing|modifying|changes\s+to|edits\s+to)\s+(?:the\s+)?(?:selectors|germline)\b|\b(?:allow|authori[sz]e|permit)\s+(?:the\s+)?(?:selector|germline)\s+(?:changes|edits)\b)/i;

/** The path tokens of the work item: words cut at spaces, quotes and brackets, without trailing punctuation and `./`. */
function tokensOf(text) {
	return text
		.split(/[\s`'"()[\]{}<>,;]+/)
		.map((word) => word.replace(/[.:!?]+$/, "").replace(/^\.\//, ""))
		.filter((word) => word !== "");
}

/** True when `path` matches `selector`. */
function selects(selector, path) {
	if (selector.root !== undefined) return path.startsWith(`${selector.root}/`);

	if (selector.suffix !== undefined) {
		const name = path.slice(path.lastIndexOf("/") + 1);

		return name.length > selector.suffix.length && name.endsWith(selector.suffix);
	}

	return path === selector.path;
}

/**
 * True when the token names `path`: the path itself, the pattern of its selector, or a folder at or under the root of
 * its selector as `<dir>`, `<dir>/` or `<dir>/**`, or `<dir>/*` for the files directly in it.
 */
function names(token, path, selector) {
	if (token === path || token === selector.pattern) return true;

	if (selector.root === undefined) return false;

	const direct = token.endsWith("/*") && !token.endsWith("/**");
	const dir = token.replace(/\/(?:\*\*?)?$/, "");

	if (dir !== selector.root && !dir.startsWith(`${selector.root}/`)) return false;

	if (!path.startsWith(`${dir}/`)) return false;

	return !direct || !path.slice(dir.length + 1).includes("/");
}

/**
 * The changed selector paths that the work item `text` does not allow, each with its pattern. A path that matches more
 * than one selector must be allowed for each of them.
 */
function trippedOf(paths, text) {
	if (AUTHORIZED.test(text)) return [];

	const tokens = tokensOf(text);

	return paths.flatMap((path) => {
		const selector = SELECTORS.find((one) => selects(one, path) && !tokens.some((token) => names(token, path, one)));

		return selector === undefined ? [] : [{ path, pattern: selector.pattern }];
	});
}
