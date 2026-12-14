// Properties of the pure helpers of workflows/lib/tests.js: jsTokens, testNames and importSpecifiers.
import { readFileSync } from "node:fs";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect, test } from "vite-plus/test";

/** A token of `jsTokens`. */
interface Token {
	readonly kind: "word" | "string" | "regex" | "punct";
	readonly value: string;
}

/** The pure helpers of the lib file. */
interface Lib {
	readonly jsTokens: (source: string) => Token[];
	readonly testNames: (tokens: readonly Token[]) => string[];
	readonly importSpecifiers: (tokens: readonly Token[]) => string[];
}

/** Source text with the names or specifiers that a helper must find in it. */
interface Snippet {
	readonly source: string;
	readonly expected: readonly string[];
}

/** The seed of every property, so that CI runs the same cases. `PBT_SEED` replaces it for a replay. */
const SEED = 20_261_214;

const LIB_SOURCE = readFileSync(new URL("../workflows/lib/tests.js", import.meta.url), "utf8");

// SAFETY: tests.js defines these three functions with the types of `Lib`; a lib file has no exports to import.
// oxlint-disable-next-line typescript/no-implied-eval -- it evaluates the lib file, as the script prelude does.
const lib = new Function(`${LIB_SOURCE}\nreturn { jsTokens, testNames, importSpecifiers };`)() as Lib;

const propTest = createVitestPropTest(test);

/** A string of the characters `chars`. */
function stringFrom(chars: string, minLength: number, maxLength: number): Gen<string> {
	return gen.stringOf(gen.constantFrom(...chars.split("")), { minLength, maxLength });
}

/** A snippet that has nothing to find. */
function decoy(source: string): Snippet {
	return { source, expected: [] };
}

/** The snippets of `parts`, one per line. */
function joined(parts: readonly Snippet[]): Snippet {
	return { source: parts.map((part) => part.source).join("\n"), expected: parts.flatMap((part) => part.expected) };
}

const WORD = stringFrom("abcxyzABCXYZ019_$", 1, 8);
const TEXT = stringFrom("abc xyz019-_.", 0, 10);
const SPEC = stringFrom("abz09./-@_", 1, 12);
const PUNCT = gen.constantFrom(..."()[]{};,.=+-*<>!?:&|^%~@#".split(""));
const GAP = gen.constantFrom(" ", "\n", "\t", "  ", "/* note */", "/**/", "// note\n", " /* a */ ");

/** JS-like fragments that reach the comment, string, template and regex paths of the lexer. */
const FRAGMENT = gen.oneOf(
	gen.constantFrom("`", "${", "}", "{", "/", "//", "/*", "*/", '"', "'", "\\", "\n", "(", ")", "return", "=", "[", "]"),
	gen.string({ charset: "unicode", maxLength: 6 }),
);

const QUOTE = gen.constantFrom('"', "'", "`");

/** A token of `jsTokens`, with the text that writes it in source. */
interface Written {
	readonly token: Token;
	readonly text: string;
}

const TOKEN: Gen<Written> = gen.oneOf(
	WORD.map((value): Written => ({ token: { kind: "word", value }, text: value })),
	PUNCT.map((value): Written => ({ token: { kind: "punct", value }, text: value })),
	gen.tuple(gen.string({ charset: "unicode", maxLength: 10 }), QUOTE).map(([raw, quote]): Written => {
		const value = raw.replace(/["'`$\\\n]/gu, "");

		return { token: { kind: "string", value }, text: quote + value + quote };
	}),
);

/** Each token with a gap before it. */
const TOKENS = gen.array(gen.tuple(GAP, TOKEN), { maxLength: 12 });

const MODIFIER = gen.constantFrom(
	".only",
	".skip",
	".todo",
	".concurrent",
	".each([1, 2])",
	".each<number>([1])",
	".each`a | b`",
	".skipIf(x)",
	".runIf(x > 1)",
	".for([[1]])",
);

const TEST_CALL: Gen<Snippet> = gen
	.tuple(gen.constantFrom("it", "test", "propTest"), gen.array(MODIFIER, { maxLength: 2 }), QUOTE, TEXT)
	.map(([call, modifiers, quote, name]) => ({
		source: `${call}${modifiers.join("")}(${quote}${name}${quote}, () => {\n\texpect(re.test("z")).toBe(true);\n});`,
		expected: [name],
	}));

const TEST_DECOY: Gen<Snippet> = TEXT.flatMap((name) =>
	gen.constantFrom(
		decoy(`x.test("${name}");`),
		decoy(`obj.propTest("${name}", () => {});`),
		decoy(`const r = /it("${name}")/.test(s);`),
		decoy(`// it("${name}")`),
		decoy(`/* test("${name}") */`),
		decoy(`const s = "it('${name}')";`),
		decoy(`const t = \`propTest("${name}")\`;`),
	),
);

const IMPORT: Gen<Snippet> = SPEC.flatMap((spec) =>
	gen
		.constantFrom(
			`import "${spec}";`,
			`import d from "${spec}";`,
			`import {\n\ta,\n\t// note\n\tb as from,\n} from "${spec}";`,
			`import * as ns from "${spec}";`,
			`import d, { a } from '${spec}';`,
			`import type, { X } from "${spec}";`,
			`export { a } from "${spec}";`,
			`export * from "${spec}";`,
			`export * as ns from "${spec}";`,
			`const m = await import("${spec}");`,
			`const r = require('${spec}');`,
		)
		.map((source): Snippet => ({ source, expected: [spec] })),
);

const IMPORT_DECOY: Gen<Snippet> = SPEC.flatMap((spec) =>
	gen.constantFrom(
		decoy(`import type { T } from "${spec}";`),
		decoy(`export type { T } from "${spec}";`),
		decoy(`import type T from "${spec}";`),
		decoy(`// import "${spec}"`),
		decoy(`/* import x from "${spec}" */`),
		decoy(`const q = "import x from '${spec}'";`),
		decoy(`const t = \`import("${spec}")\`;`),
		decoy(`x.import("${spec}");`),
		decoy(`y.require("${spec}");`),
		decoy(`const re = /import "${spec.replaceAll("/", "\\/")}"/;`),
		decoy("export const c = 1;"),
		decoy("const u = import.meta.url;"),
	),
);

describe("jsTokens", () => {
	propTest(
		"does not throw on any text, and its tokens keep source order",
		{ seed: SEED },
		property(gen.stringOf(FRAGMENT, { maxLength: 20 }), (source) => {
			let cursor = 0;

			for (const token of lib.jsTokens(source)) {
				const at = source.indexOf(token.value, cursor);
				expect(at, JSON.stringify(token)).toBeGreaterThanOrEqual(0);
				cursor = at + token.value.length;
			}
		}),
	);

	propTest(
		"reads back the words, strings and punctuation of source with comments and spaces between them",
		{ seed: SEED },
		property(TOKENS, (items) => {
			const source = items.map(([gap, { text }]) => gap + text).join("");

			expect(lib.jsTokens(source)).toEqual(items.map(([, { token }]) => token));
		}),
	);
});

describe("testNames", () => {
	propTest(
		"finds exactly the names of the test calls, and none in member calls, comments, strings or regexes",
		{ seed: SEED },
		property(gen.array(gen.oneOf(TEST_CALL, TEST_DECOY), { maxLength: 8 }), (parts) => {
			const { source, expected } = joined(parts);

			expect(lib.testNames(lib.jsTokens(source))).toEqual(expected);
		}),
	);
});

describe("importSpecifiers", () => {
	propTest(
		"finds exactly the runtime imports, and none in type imports, comments, strings, regexes or member calls",
		{ seed: SEED },
		property(gen.array(gen.oneOf(IMPORT, IMPORT_DECOY), { maxLength: 8 }), (parts) => {
			const { source, expected } = joined(parts);

			expect(lib.importSpecifiers(lib.jsTokens(source))).toEqual(expected);
		}),
	);
});
