/**
 * The message of the end of a task: the key of its delivery through the harness host, and the request type
 * `workflows.received`, which takes the message back from the host for a caller that read the end itself.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Static, Type } from "typebox";
import type { Host } from "./version.ts";

/** The request type that takes back the message of the end of a task. */
export const RECEIVED = "workflows.received";

/** The key of the delivery of the end of the task `task` of the run `runId`, so each end of a run is its own delivery. */
export function deliveryKey(runId: string, task: number): string {
	return `${runId}/${task}`;
}

/** A `workflows.received` request: the caller that read the end of the task `task` of the run `runId`. */
export const RECEIVED_REQUEST = Type.Object({
	type: Type.Literal(RECEIVED),
	caller: Type.String({ minLength: 1 }),
	runId: Type.String({ minLength: 1 }),
	task: Type.Integer({ minimum: 0 }),
});

export type ReceivedRequest = Static<typeof RECEIVED_REQUEST>;

/** The reply of a `workflows.received` request: whether the host took the message back. */
export const RECEIVED_REPLY = Type.Object({ taken: Type.Boolean() });

/**
 * The request type `workflows.received` of the entry. In one commit, it takes back the delivery of the end of the task
 * from the queue of the host, when it waits there for the caller of the request, and replies whether it took it.
 */
export function receivedRequest(host: Host) {
	return {
		type: RECEIVED,
		schema: RECEIVED_REQUEST,
		passive: () => false,
		handle: async (request: ReceivedRequest): Promise<Static<typeof RECEIVED_REPLY>> => {
			let taken = false;

			await host.place.store.commit(async (tx) => {
				taken = await host.takeBack(tx, deliveryKey(request.runId, request.task), request.caller);
			}, BACKGROUND_CONTEXT);

			return { taken };
		},
	};
}
