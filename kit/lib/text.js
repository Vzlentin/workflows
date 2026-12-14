// Script lib: text.

/** The subject of a text: its first non-empty line without leading `#`. */
const subjectOf = (text) => (text.split("\n").find((line) => line.trim() !== "") ?? "").replace(/^#+/, "").trim();

/** The text on one line: each whitespace run made one space, trimmed. */
const oneLine = (text) => text.replace(/\s+/g, " ").trim();

/** Whether a judge's divergence names one: not missing, not empty and not `none`. */
const diverged = (divergence) => divergence !== undefined && divergence !== "" && divergence !== "none";
