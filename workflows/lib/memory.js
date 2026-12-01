// Script lib: the run memory, an OptMem store, or a plain file of notes when `memo` of OptMem is missing.

// The command that installs OptMem.
const MEMO_INSTALL = "curl -fsSL https://raw.githubusercontent.com/VictorTaelin/OptMem/main/install.sh | sh";

// The prefix of every `memo` call: `sh -c "${MEMO} ..." memo <store> <args>` runs with `$m`, the user's `memo`, and
// with `MEMORY_DIR` set to the store, so that a run never writes to the user's own memory.
const MEMO =
	`m="$HOME/.optmem/memo"; [ -x "$m" ] || { echo "workflows: memo of OptMem is missing at $m. Install it with: ` +
	`${MEMO_INSTALL}" >&2; exit 1; }; export MEMORY_DIR="$1"; shift;`;

// Without `memo`, the store is this file of `#<k> <note>` lines in the store folder, with no summaries.
const PLAIN = "notes.txt";

// The file of the keys of the notes in a store, one line each. In a plain store, the number of a note is the line of
// its key, from 0.
const NOTE_KEYS = "notes.keys";

// The most summaries that one note or wake answers before it fails.
const COMPRESS_PASSES = 64;

// The count of the adds of each stored note line in this execution, for the key `<runId>/<line>.<n>` of the next one.
const noteAdds = new Map();

// The longest note that `memo note` and `memo nap` take, in UTF-8 bytes.
const NOTE_BYTES = 280;

/** Runs `memo <args>` on the store `path`, and returns its output. */
function memo(path, ...args) {
	return sh(["sh", "-c", `${MEMO} "$m" "$@"`, "memo", path, ...args]);
}

/** The UTF-8 length of `text`: the sandbox has no `TextEncoder`. */
function bytesOf(text) {
	return encodeURIComponent(text).replace(/%../g, "x").length;
}

/**
 * `head + text`, cut to the bytes of one note. Only `text` is cut: words drop from its end, then, with no space left,
 * whole characters.
 */
function cutNote(head, text) {
	const budget = NOTE_BYTES - bytesOf(head);
	let cut = text;

	while (bytesOf(cut) > budget && cut.includes(" ")) cut = cut.slice(0, cut.lastIndexOf(" ")).trimEnd();

	if (bytesOf(cut) > budget) {
		const chars = Array.from(cut);

		while (bytesOf(chars.join("")) > budget) chars.pop();
		cut = chars.join("");
	}

	return head + cut;
}

/**
 * Opens the store `<runDir>/memory`: an OptMem store, or, without `memo`, a plain store. Returns whether it is plain.
 */
async function openStore() {
	const path = `${runDir}/memory`;

	// `wake` splits an output above PART_CHARS (20000 bytes by default) into parts, and its 96 lines of notes can reach
	// about 29 KB. One part keeps the section whole.
	const opened = await sh([
		"sh",
		"-c",
		'm="$HOME/.optmem/memo"; if [ -x "$m" ]; then export MEMORY_DIR="$1"; "$m" init >/dev/null && ' +
			'"$m" config PART_CHARS=100000 >/dev/null && echo optmem; else mkdir -p "$1" && touch "$1/$2" && echo plain; fi',
		"memory",
		path,
		PLAIN,
	]);

	const plain = opened === "plain";

	if (plain) {
		log(
			"memo of OptMem is missing, so the run memory keeps plain notes without summaries. Install it with: " +
				MEMO_INSTALL,
		);
	}

	return { path, plain };
}

/** The first words of the compression prompt of `memo`, at the start of its first line. */
const PROMPT_HEADER = "Compress memories #";

/** The last line of a compression request of `memo`, with the block `<lo>-<hi>` to summarize. */
const RUN_LINE = /^Run: .+ nap (\d+)-(\d+) "<your line>"$/;

/**
 * The compression that the output of `memo` asks for, as `{ prompt, lo, hi }`, or undefined. `memo` prints its request
 * last, so only a run line at the end asks: a note that holds the same words asks nothing.
 */
function requestOf(output) {
	const lines = output.trimEnd().split("\n");
	const last = lines.at(-1);
	const run = RUN_LINE.exec(last);

	if (run === null) {
		return undefined;
	}

	const start = lines.findLastIndex((line) => line.startsWith(PROMPT_HEADER));

	if (start === -1) {
		throw new Error(`memo asked for a compression without its prompt: ${last}`);
	}

	return { prompt: lines.slice(start, -1).join("\n").trim(), lo: run[1], hi: run[2] };
}

/** The OptMem store `path`, through `memo`. */
function optmemStore(path) {
	// Answers each compression that `output` asks for with a summarizer turn, until none is left.
	const compress = async (output) => {
		for (let pass = 0, asked = requestOf(output); asked !== undefined; pass++, asked = requestOf(output)) {
			if (pass === COMPRESS_PASSES) {
				throw new Error(`memo still asks for compressions after ${COMPRESS_PASSES} summaries`);
			}

			const answer = "When you are done, answer with only the one line, with no other text.";
			const summary = await agent(`${asked.prompt}\n\n${answer}`, { as: "summarizer" });

			const line = cutNote("", oneLine(String(summary)));
			output = await memo(path, "nap", `${asked.lo}-${asked.hi}`, line);
		}
	};

	return {
		wake: async () => {
			const woken = await memo(path, "wake");
			await compress(woken);

			return woken;
		},
		// Writes the key `key` in `<path>/notes.keys` after the note `line`: an add that runs again finds its key and
		// adds no note.
		add: async (key, line) => {
			const output = await sh([
				"sh",
				"-c",
				`${MEMO} grep -qxF "$1" "$MEMORY_DIR/${NOTE_KEYS}" 2>/dev/null && exit 0; ` +
					`"$m" note "$2" && printf "%s\\n" "$1" >> "$MEMORY_DIR/${NOTE_KEYS}"`,
				"memo",
				path,
				key,
				line,
			]);

			await compress(output);
		},
		// The notes as `#<k> <note>`, read from `LOG.txt`, whose fixed-width records of OptMem are `#<k> <date> <note>`
		// padded with spaces: `memo recall` stops at 20000 bytes.
		text: () => sh(["sh", "-c", `sed -e 's/ *$//' -e 's/^\\(#[0-9]*\\) [0-9-]* /\\1 /' "$1/LOG.txt"`, "memory", path]),
	};
}

/**
 * The plain store `path`: the file `<path>/notes.txt`, with one `#<k> <note>` line for each note. `add(key, line)` writes
 * `key` in `<path>/notes.keys`, and `<k>` is the line of its key. An add that runs again finds its key and its line, and
 * an add that runs at the same time as another appends another key.
 */
function plainStore(path) {
	const file = `${path}/${PLAIN}`;
	const read = () => sh(["cat", file]);

	return {
		wake: read,
		add: async (key, line) => {
			await sh([
				"sh",
				"-c",
				'grep -qxF "$3" "$2" 2>/dev/null || printf "%s\\n" "$3" >> "$2"; ' +
					'k=$(($(grep -nxF "$3" "$2" | head -n 1 | cut -d: -f1) - 1)); ' +
					'grep -q "^#$k " "$1" || printf "#%d %s\\n" "$k" "$4" >> "$1"',
				"memory",
				file,
				`${path}/${NOTE_KEYS}`,
				key,
				line,
			]);
		},
		text: read,
	};
}

/**
 * The run memory of `ref`, the `.ref` of the memory of a caller. Without `ref.path`, opens the store
 * `<runDir>/memory`. `ref.item` is the number of the campaign part that the notes come from.
 */
async function memory(ref = {}) {
	const opened = ref.path === undefined;
	const { path, plain } = opened ? await openStore() : ref;
	const { item } = ref;
	const store = plain ? plainStore(path) : optmemStore(path);
	const prefix = item === undefined ? "" : `part ${item} `;

	const note = async (author, round, texts) => {
		for (const text of texts) {
			const line = oneLine(text);

			if (line === "") continue;

			const by = round === undefined ? author : `${author} r${round}`;
			const stored = cutNote(`${prefix}${by}: `, line);
			const n = (noteAdds.get(stored) ?? 0) + 1;
			noteAdds.set(stored, n);
			await store.add(`${runId}/${stored}.${n}`, stored);
		}
	};

	const remembering = (name) => {
		const s = session(name);
		let first = true;

		// Only the first prompt gets the notes: the session keeps them in its history.
		const ask = async (prompt, options) => {
			if (!first) return s.ask(await prompt, options);
			first = false;

			const lines = (await store.wake())
				.split("\n")
				.filter((line) => /^#\d+(-\d+)? /.test(line))
				.map((line) => line.replace(/^#(\d+) \d{4}-\d{2}-\d{2} /, "#$1 "));

			const text = await prompt;

			return s.ask(lines.length === 0 ? text : `## memory\n${lines.join("\n")}\n\n${text}`, options);
		};

		// With `fields`, an object of field name to rule, the answer also has each field, and `noted` returns
		// `{ text, ...fields }`.
		const noted = async (round, prompt, rule, fields) => {
			const names = Object.keys(fields ?? {});
			const rules = names.map((field) => ` \`${field}\` is ${fields[field]}`).join("");

			const answer =
				`When you are done, answer with respond: text is ${rule}${rules} Each note is one line of at most ` +
				`${NOTE_BYTES} bytes.`;

			const schema = {
				...NOTED,
				required: [...NOTED.required, ...names],
				properties: {
					...NOTED.properties,
					...Object.fromEntries(names.map((field) => [field, { type: "string" }])),
				},
			};

			const { notes: added, ...answered } = await ask(`${await prompt}\n\n${answer}`, { schema });
			await note(name, round, added);

			return fields === undefined ? answered.text : answered;
		};

		return { ask, noted };
	};

	// The outcome has no `report` or `memory` key at any depth, also in the results of campaign items.
	const withoutReport = (key, value) => (key === "report" || key === "memory" ? undefined : value);

	// One `summarizer` turn on the notes, with no turn when there are none. The notes do not change.
	const harvest = async (work, outcome) => {
		const notes = (await store.text()).trim();

		if (notes === "") return [];

		const prompt = await prompts.harvest({
			item: work,
			outcome: JSON.stringify(outcome, withoutReport),
			run: runId,
			notes,
		});

		const { lessons } = await agent(prompt, { as: "summarizer", schema: LESSONS });

		// The script writes the run part of the evidence: the model gives only the references.
		return lessons.map(({ cue, lesson, evidence }) => ({
			cue: oneLine(cue),
			lesson: oneLine(lesson),
			evidence: [
				`run:${runId}`,
				...oneLine(evidence)
					.split(" ")
					.filter((token) => token !== "" && !token.startsWith("run:")),
			].join(" "),
		}));
	};

	// A run that opened its own memory ends with the lessons of its notes, and a report line for each one.
	const finish = async (work, result) => {
		if (!opened) return result;

		const lessons = await harvest(work, result);
		const lines = lessons.map(({ cue, lesson, evidence }) => `  lesson ${cue}: ${lesson} (${evidence})`);

		return { ...result, lessons, report: [...result.report, ...lines] };
	};

	return {
		ref: { path, plain, item },
		note,
		finish,
		session: remembering,
		get text() {
			return store.text();
		},
	};
}

/** The notes of the run memory `notes`, one `#<k> <note>` line each, without empty lines. */
async function noteLines(notes) {
	const text = await notes.text;

	return text.split("\n").filter(Boolean);
}

const NOTED = {
	type: "object",
	required: ["text", "notes"],
	properties: { text: { type: "string" }, notes: { type: "array", items: { type: "string" } } },
};

const LESSONS = {
	type: "object",
	required: ["lessons"],
	properties: {
		lessons: {
			type: "array",
			maxItems: 3,
			items: {
				type: "object",
				required: ["cue", "lesson", "evidence"],
				properties: { cue: { type: "string" }, lesson: { type: "string" }, evidence: { type: "string" } },
			},
		},
	},
};
