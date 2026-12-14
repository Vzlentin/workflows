// Properties of the germline tripwire of workflows/lib/selectors.js: trippedOf and AUTHORIZED.
import { readFileSync } from "node:fs";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { describe, expect } from "vite-plus/test";
import { propTest, SEED, stringFrom } from "./pbt.ts";

/** A selector of the lib file: a folder `root`, an exact `path` or a file name `suffix`. */
interface Selector {
	readonly pattern: string;
	readonly root?: string;
	readonly path?: string;
	readonly suffix?: string;
}

/** A path that trips, with the pattern that it reports. */
interface Tripped {
	readonly path: string;
	readonly pattern: string;
}

/** The tripwire of the lib file. */
interface Lib {
	readonly SELECTORS: readonly Selector[];
	readonly AUTHORIZED: RegExp;
	readonly trippedOf: (paths: readonly string[], text: string) => Tripped[];
}

/** A selector pattern that a path matches, with the folder words that name the path for it. */
interface Match {
	readonly pattern: string;
	readonly folders: readonly string[];
}

/** A generated path with the selectors that it matches, in the order of `SELECTORS`. */
interface Case {
	readonly path: string;
	readonly matched: readonly Match[];
}

/** One field of a selector with its pattern. */
interface Field {
	readonly pattern: string;
	readonly value: string;
}

const LIB_SOURCE = readFileSync(new URL("../workflows/lib/selectors.js", import.meta.url), "utf8");

// SAFETY: selectors.js defines these three names with the types of `Lib`; a lib file has no exports to import.
// oxlint-disable-next-line typescript/no-implied-eval -- it evaluates the lib file, as the script prelude does.
const lib = new Function(`${LIB_SOURCE}\nreturn { SELECTORS, AUTHORIZED, trippedOf };`)() as Lib;

/** The selectors that have the field `key`, as that field with the pattern. */
function fieldsOf(key: "root" | "path" | "suffix"): Field[] {
	return lib.SELECTORS.flatMap((selector) => {
		const value = selector[key];

		return value === undefined ? [] : [{ pattern: selector.pattern, value }];
	});
}

const ROOTS = fieldsOf("root");
const EXACTS = fieldsOf("path");
const SUFFIXES = fieldsOf("suffix");

/** `matches` in the order of `SELECTORS`. */
function inOrder(matches: readonly Match[]): Match[] {
	const rank = (match: Match): number => lib.SELECTORS.findIndex((selector) => selector.pattern === match.pattern);

	return matches.toSorted((a, b) => rank(a) - rank(b));
}

/** `text` with each letter in a random case. */
function anyCase(text: string): Gen<string> {
	return gen.array(gen.bool(), { minLength: text.length, maxLength: text.length }).map((upper) =>
		text
			.split("")
			.map((char, index) => (upper[index] === true ? char.toUpperCase() : char))
			.join(""),
	);
}

const SEGMENT = stringFrom("abcxyz019-_", 1, 6);
const DIRS = gen.array(SEGMENT, { maxLength: 3 });
const PLAIN_ENDING = gen.constantFrom("", ".ts", ".js", ".md", ".json", ".test.ts", ".d.ts");
const FILE = gen.tuple(SEGMENT, PLAIN_ENDING).map(([stem, ending]) => stem + ending);

/** A file under `root`, in the folders `dirs`, that also matches `suffix` when it is not null. */
function rootCase(root: Field, dirs: readonly string[], file: string, suffix: Field | null): Case {
	const folder = [root.value, ...dirs];

	const folders = folder.flatMap((_, index) => {
		const dir = folder.slice(0, index + 1).join("/");
		const forms = [dir, `${dir}/`, `${dir}/**`];

		return index === folder.length - 1 ? [...forms, `${dir}/*`] : forms;
	});

	const matches = [{ pattern: root.pattern, folders }];

	if (suffix !== null) matches.push({ pattern: suffix.pattern, folders: [] });

	return { path: `${folder.join("/")}/${file}`, matched: inOrder(matches) };
}

/** A path that matches a root selector and a suffix selector. */
const OVERLAP_CASE: Gen<Case> = gen
	.tuple(gen.constantFrom(...ROOTS), DIRS, SEGMENT, gen.constantFrom(...SUFFIXES))
	.map(([root, dirs, stem, suffix]) => rootCase(root, dirs, stem + suffix.value, suffix));

const ROOT_CASE: Gen<Case> = gen.oneOf(
	OVERLAP_CASE,
	gen.tuple(gen.constantFrom(...ROOTS), DIRS, FILE).map(([root, dirs, file]) => rootCase(root, dirs, file, null)),
);

const SUFFIX_CASE: Gen<Case> = gen.tuple(gen.constantFrom(...SUFFIXES), DIRS, SEGMENT).map(([suffix, dirs, stem]) => ({
	path: [...dirs, stem + suffix.value].join("/"),
	matched: [{ pattern: suffix.pattern, folders: [] }],
}));

const EXACT_CASE: Gen<Case> = gen
	.constantFrom(...EXACTS)
	.map((exact) => ({ path: exact.value, matched: [{ pattern: exact.pattern, folders: [] }] }));

const SELECTOR_CASE = gen.oneOf(ROOT_CASE, SUFFIX_CASE, EXACT_CASE);

/** Paths that match no selector: near misses of each selector, and plain paths. */
const MISS: Gen<string> = gen.oneOf(
	gen.constantFrom(...ROOTS).map((root) => root.value),
	gen.tuple(gen.constantFrom(...ROOTS), FILE).map(([root, file]) => `${root.value}x/${file}`),
	gen.tuple(gen.constantFrom(...ROOTS), FILE).map(([root, file]) => `src/${root.value}/${file}`),
	gen.tuple(gen.constantFrom(...ROOTS), FILE).map(([root, file]) => `${root.value.toUpperCase()}/${file}`),
	gen.tuple(gen.constantFrom(...EXACTS), SEGMENT).map(([exact, dir]) => `${dir}/${exact.value}`),
	gen.constantFrom(...EXACTS).map((exact) => `${exact.value}.bak`),
	gen.constantFrom(...EXACTS).map((exact) => exact.value.toUpperCase()),
	gen.constantFrom(...SUFFIXES).map((suffix) => suffix.value),
	gen.tuple(gen.constantFrom(...SUFFIXES), SEGMENT).map(([suffix, dir]) => `${dir}/${suffix.value}`),
	gen.tuple(gen.constantFrom(...SUFFIXES), SEGMENT).map(([suffix, stem]) => `${stem}${suffix.value}.bak`),
	gen.tuple(DIRS, FILE).map(([dirs, file]) => [...dirs, file].join("/")),
);

const MISS_CASE: Gen<Case> = MISS.map((path) => ({ path, matched: [] }));
const CASE = gen.oneOf(SELECTOR_CASE, MISS_CASE);

/** Words that name no selector path and authorize nothing. */
const FILLER = gen.array(stringFrom("abcxyz019-_", 1, 8), { maxLength: 6 }).map((words) => words.join(" "));

/** A word with the separators that `tokensOf` cuts or strips around it. */
const WRAP = gen.constantFrom(
	[" ", " "],
	["`", "`"],
	["'", "'"],
	['"', '"'],
	["(", ")"],
	["[", "]"],
	["{", "}"],
	["<", ">"],
	[" ", ","],
	[" ", ";"],
	[" ", "."],
	[" ", ":"],
	["\n", ".:"],
);

/** A word that names `path` for `match`: the path, the pattern or a folder of a root pattern. */
function namingWord(path: string, match: Match): Gen<string> {
	return gen.constantFrom(path, match.pattern, ...match.folders);
}

/** Filler text with `words` in it, each between separators. */
function textWith(words: readonly Gen<string>[]): Gen<string> {
	const wrapped = words.map((word) => gen.tuple(word, WRAP).map(([text, [open, close]]) => open + text + close));

	return gen
		.tuple(FILLER, gen.tuple(...wrapped), FILLER)
		.map(([before, middle, after]) => [before, ...middle, after].join(" "));
}

/** The entry that a case with no naming word gives: its path with the first pattern it matches. */
function expectedOf(cases: readonly Case[]): Tripped[] {
	return cases.flatMap((one) => {
		const first = one.matched[0];

		return first === undefined ? [] : [{ path: one.path, pattern: first.pattern }];
	});
}

const WHITESPACE = stringFrom(" \t\n", 1, 3);
const VERB = gen.constantFrom("allow", "authorize", "permit");
const THE = gen.option(WHITESPACE.map((space) => `the${space}`)).map((the) => the ?? "");

/** An authorizing phrase of the spec grammar, in any letter case and with any whitespace. */
const PHRASE: Gen<string> = gen
	.oneOf(
		gen.constantFrom("allow-selectors", "allow-germline"),
		gen
			.tuple(
				VERB,
				WHITESPACE,
				gen.oneOf(
					gen.constantFrom("changing", "editing", "modifying"),
					gen.tuple(gen.constantFrom("changes", "edits"), WHITESPACE).map(([word, space]) => `${word}${space}to`),
				),
				WHITESPACE,
				THE,
				gen.constantFrom("selectors", "germline"),
			)
			.map((parts) => parts.join("")),
		gen
			.tuple(
				VERB,
				WHITESPACE,
				THE,
				gen.constantFrom("selector", "germline"),
				WHITESPACE,
				gen.constantFrom("changes", "edits"),
			)
			.map((parts) => parts.join("")),
	)
	.flatMap(anyCase);

/** Text before a phrase: empty, or filler that a non-word character ends. */
const BEFORE = gen.oneOf(
	gen.constant(""),
	gen.tuple(FILLER, gen.constantFrom(" ", ". ", ": ", "(", "\n", "- ", "`")).map(([text, end]) => text + end),
);

/** Text after a phrase: empty, or filler after a non-word character. */
const AFTER = gen.oneOf(
	gen.constant(""),
	gen.tuple(gen.constantFrom(" ", ".", ",", ")", "\n", "!", "`"), FILLER).map(([start, text]) => start + text),
);

const NEGATION = gen.constantFrom("not", "no", "never", "don't", "can't", "won't", "isn't").flatMap(anyCase);

describe("trippedOf", () => {
	propTest(
		"returns only input paths, in input order, each with a pattern of a selector that the path matches",
		{ seed: SEED },
		property(
			gen.tuple(
				gen.array(CASE, { maxLength: 8 }),
				gen
					.array(
						SELECTOR_CASE.flatMap((one) =>
							gen.constantFrom(...one.matched).flatMap((match) => namingWord(one.path, match)),
						),
						{ maxLength: 4 },
					)
					.flatMap((words) => textWith(words.map((word) => gen.constant(word)))),
			),
			([cases, text]) => {
				let cursor = 0;

				for (const { path, pattern } of lib.trippedOf(
					cases.map((one) => one.path),
					text,
				)) {
					const rest = cases.slice(cursor);
					const at = rest.findIndex((one) => one.path === path);
					expect(at, path).toBeGreaterThanOrEqual(0);
					expect(rest[at]?.matched.map((match) => match.pattern)).toContain(pattern);
					cursor += at + 1;
				}
			},
		),
	);

	propTest(
		"never trips a path that matches no selector",
		{ seed: SEED },
		property(gen.tuple(gen.array(MISS, { maxLength: 8 }), FILLER), ([paths, text]) => {
			expect(lib.trippedOf(paths, text)).toEqual([]);
		}),
	);

	propTest(
		"trips each selector path that no word names, with its first pattern in selector order",
		{ seed: SEED },
		property(gen.tuple(gen.array(CASE, { maxLength: 8 }), FILLER), ([cases, text]) => {
			expect(
				lib.trippedOf(
					cases.map((one) => one.path),
					text,
				),
			).toEqual(expectedOf(cases));
		}),
	);

	propTest(
		"allows a selector path when a word names it for each selector that it matches",
		{ seed: SEED },
		property(
			SELECTOR_CASE.flatMap((one) =>
				textWith(one.matched.map((match) => namingWord(one.path, match))).map((text) => ({ one, text })),
			),
			({ one, text }) => {
				expect(lib.trippedOf([one.path], text), text).toEqual([]);
			},
		),
	);

	propTest(
		"trips a path of a root and a suffix selector when the text names only one of them",
		{ seed: SEED },
		property(
			OVERLAP_CASE.flatMap((one) =>
				gen
					.constantFrom(...one.matched)
					.flatMap((allowed) =>
						textWith([gen.constantFrom(allowed.pattern, ...allowed.folders)]).map((text) => ({ one, allowed, text })),
					),
			),
			({ one, allowed, text }) => {
				expect(lib.trippedOf([one.path], text), text).toEqual(
					one.matched.filter((match) => match !== allowed).map((match) => ({ path: one.path, pattern: match.pattern })),
				);
			},
		),
	);
});

describe("AUTHORIZED", () => {
	propTest(
		"matches an authorizing phrase in any letter case with text around it, and then nothing trips",
		{ seed: SEED },
		property(
			gen.tuple(BEFORE, PHRASE, AFTER, gen.array(SELECTOR_CASE, { maxLength: 4 })),
			([before, phrase, after, cases]) => {
				const text = before + phrase + after;

				expect(lib.AUTHORIZED.test(text), text).toBe(true);
				expect(
					lib.trippedOf(
						cases.map((one) => one.path),
						text,
					),
				).toEqual([]);
			},
		),
	);

	propTest(
		"does not match the phrase after not, no, never or n't, and then a selector path trips",
		{ seed: SEED },
		property(
			gen.tuple(BEFORE, NEGATION, WHITESPACE, PHRASE, AFTER, SELECTOR_CASE),
			([before, negation, space, phrase, after, one]) => {
				const text = before + negation + space + phrase + after;

				expect(lib.AUTHORIZED.test(text), text).toBe(false);
				expect(lib.trippedOf([one.path], text)).toEqual(expectedOf([one]));
			},
		),
	);
});
