import { expect, test } from "bun:test";
import { onAbort, raceAbort } from "../abort.js";

test("abort handlers run once, immediately for a cancelled owner and never after disposal", () => {
	const lifetime = new AbortController();
	const calls: string[] = [];
	using _live = onAbort(lifetime.signal, () => calls.push("live"));
	{
		using _retired = onAbort(lifetime.signal, () => calls.push("retired"));
	}
	lifetime.abort();
	using _late = onAbort(lifetime.signal, () => calls.push("late"));
	using _absent = onAbort(undefined, () => calls.push("absent"));
	expect(calls).toEqual(["live", "late"]);
});

test("an abandoned wait rejects immediately but leaves the shared result available", async () => {
	const pending = Promise.withResolvers<number>();
	const controller = new AbortController();
	const lost = raceAbort(pending.promise, controller.signal);
	const kept = raceAbort(pending.promise, undefined);
	const failure = new Error("retired");
	controller.abort(failure);
	await expect(lost).rejects.toBe(failure);
	pending.resolve(42);
	expect(await kept).toBe(42);
	await expect(raceAbort(kept, controller.signal)).rejects.toBe(failure);
});

test.each([true, false])("settlement releases the abort listener (success %p)", async (success) => {
	const controller = new AbortController();
	let cancellations = 0;
	const failure = new Error("failed");
	const result = raceAbort(
		success ? Promise.resolve(2) : Promise.reject(failure),
		controller.signal,
		() => {
			cancellations++;
			return new Error("cancelled");
		},
	);
	if (success) expect(await result).toBe(2);
	else await expect(result).rejects.toBe(failure);
	controller.abort();
	expect(cancellations).toBe(0);
});

test("a pre-cancelled wait observes a later rejection from the work it leaves running", async () => {
	const pending = Promise.withResolvers<void>();
	const cancelled = new Error("caller stopped");
	await expect(raceAbort(pending.promise, AbortSignal.abort(cancelled))).rejects.toBe(cancelled);
	pending.reject(new Error("worker exited after cancellation"));
	// Give Bun a full turn to report an unhandled rejection.
	await new Promise<void>((resolve) => setImmediate(resolve));
});
