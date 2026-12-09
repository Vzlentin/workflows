// Script lib: the run memory, a plain file of `#<k> <note>` lines.

// The file of the notes in the store folder.
const PLAIN = "notes.txt";

// The file of the keys of the notes in a store, one line each. The number of a note is the line of its key, from 0.
const NOTE_KEYS = "notes.keys";

// The count of the adds of each stored note line in this execution, for the key `<runId>/<line>.<n>` of the next one.
const noteAdds = new Map();

// The longest note, in UTF-8 bytes.
const NOTE_BYTES = 280;

/**
 * The UTF-8 length of `text`: the sandbox has no `TextEncoder`. A lone surrogate counts 3 bytes, the size of U+FFFD,
 * which replaces it in UTF-8.
 */
function bytesOf(text) {
	let bytes = 0;

	for (const char of text) {
		const code = char.codePointAt(0);
		bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
	}

	return bytes;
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
 * The run memory of `ref`, the `.ref` of the memory of a caller. Without `ref.path`, opens the store
 * `<runDir>/memory`. `ref.item` is the number of the campaign part that the notes come from.
 */
async function memory(ref = {}) {
	const opened = ref.path === undefined;
	const path = ref.path ?? `${runDir}/memory`;
	const { item } = ref;

	if (opened) await sh(["sh", "-c", 'mkdir -p "$1" && touch "$1/$2"', "memory", path, PLAIN]);

	// The file `<path>/notes.txt`, with one `#<k> <note>` line for each note.
	const file = `${path}/${PLAIN}`;
	const read = () => sh(["cat", file]);

	/**
	 * Writes `key` in `<path>/notes.keys` and `line` as `#<k> <line>`, where `<k>` is the line of the key. An add that
	 * runs again finds its key and its line, and an add that runs at the same time as another appends another key.
	 */
	const add = async (key, line) => {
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
	};

	const prefix = item === undefined ? "" : `part ${item} `;

	const note = async (author, round, texts) => {
		for (const text of texts) {
			const line = oneLine(text);

			if (line === "") continue;

			const by = round === undefined ? author : `${author} r${round}`;
			const stored = cutNote(`${prefix}${by}: `, line);
			const n = (noteAdds.get(stored) ?? 0) + 1;
			noteAdds.set(stored, n);
			await add(`${runId}/${stored}.${n}`, stored);
		}
	};

	const remembering = (name) => {
		const s = session({ as: name, key: `memory ${name}` });
		let first = true;

		// Only the first prompt gets the notes: the session keeps them in its history.
		const ask = async (prompt, options) => {
			if (!first) return s.ask(await prompt, options);
			first = false;

			const lines = (await read()).split("\n").filter(Boolean);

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
		const notes = (await read()).trim();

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
		ref: { path, item },
		note,
		finish,
		session: remembering,
		get text() {
			return read();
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
