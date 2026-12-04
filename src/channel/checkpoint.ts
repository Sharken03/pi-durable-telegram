/**
 * When pi-durable stores a document change as a whole value (a base) instead of a delta. Every document here keeps
 * only its latest value (`history: "latest"`, or a session or task scope), so storage deletes the older revisions when
 * a base is written: without one, every delta stays for good.
 */

/** Deltas between two bases for a document that changes in small steps, such as a ring of keys. */
export const DELTAS_PER_BASE = 64;

/** A base after DELTAS_PER_BASE deltas: at most that many stored revisions, and a short replay. */
export function everyFewDeltas(_value: unknown, _ops: unknown, info: { readonly deltasSinceBase: number }): boolean {
	return info.deltasSinceBase >= DELTAS_PER_BASE;
}

/** A base on every change, for a document whose changes rewrite most of its value: one stored revision. */
export function always(): boolean {
	return true;
}
