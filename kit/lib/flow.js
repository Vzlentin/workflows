// Script lib: run calls at once, and in order.

/** Runs every thunk at once and gives their results in order. */
const parallel = (thunks) => Promise.all(thunks.map((thunk) => thunk()));

/** Passes each item through the stages in order, all items at once, and gives the results in item order. */
const pipeline = (items, ...stages) =>
	Promise.all(
		items.map(async (item) => {
			let value = item;

			for (const stage of stages) value = await stage(value);

			return value;
		}),
	);

/**
 * The child run `judge.js` on the squashed commit from `start`. Returns `head` and `subject` of `committed`, the short
 * head and the subject of the squashed commit, with the judge fields `status` (`judged` or `rejected`), `score`,
 * `answers`, `findings` and `divergence`. A failed judge fails the caller.
 */
async function judgeCommit(item, start, { head, subject }) {
	const { status, score, answers, findings, divergence } = await run("judge", { item, start });

	return { head, subject, status, score, answers, findings, divergence };
}
