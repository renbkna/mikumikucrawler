import { describe, expect, test } from "bun:test";
import { OperationTimeoutError, runWithTimeout } from "../timeout.js";

describe("runWithTimeout", () => {
	test("aborts the operation signal when the timeout expires", async () => {
		let observedSignal: AbortSignal | undefined;
		let settled = false;

		await expect(
			runWithTimeout({
				timeoutMs: 5,
				operationName: "Observed operation",
				run: (signal) => {
					observedSignal = signal;
					return new Promise<void>((resolve) => {
						signal.addEventListener(
							"abort",
							() => {
								settled = true;
								resolve();
							},
							{ once: true },
						);
					});
				},
			}),
		).rejects.toThrow("Timeout: Observed operation exceeded 5ms");

		expect(observedSignal?.aborted).toBe(true);
		expect(settled).toBe(true);
	});

	test("external abort rejects with the external abort reason", async () => {
		const controller = new AbortController();
		const promise = runWithTimeout({
			timeoutMs: 1000,
			operationName: "External operation",
			signal: controller.signal,
			run: (signal) =>
				new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => resolve(), { once: true });
				}),
		});

		controller.abort(new Error("external stop"));

		await expect(promise).rejects.toThrow("external stop");
	});

	test("exposes timeout errors as a distinct type", async () => {
		await expect(
			runWithTimeout({
				timeoutMs: 5,
				operationName: "Typed operation",
				run: (signal) =>
					new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					}),
			}),
		).rejects.toBeInstanceOf(OperationTimeoutError);
	});
});

test("abort waits for owned cleanup and preserves the caller's failure", async () => {
	const started = Promise.withResolvers<void>();
	const cleanup = Promise.withResolvers<void>();
	const controller = new AbortController();
	const reason = new Error("request abandoned");
	const events: string[] = [];
	const done = runWithTimeout({
		signal: controller.signal,
		timeoutMs: 10000,
		operationName: "reader",
		run: async (signal) => {
			started.resolve();
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
			await cleanup.promise;
			events.push("cleaned");
		},
	}).catch((error: unknown) => {
		events.push("rejected");
		return error;
	});
	await started.promise;
	controller.abort(reason);
	await Bun.sleep(0);
	expect(events).toEqual([]);
	cleanup.resolve();
	expect(await done).toBe(reason);
	expect(events).toEqual(["cleaned", "rejected"]);
});

test("pre-cancelled work never starts and preserves a non-error reason as the cause", async () => {
	const signal = AbortSignal.abort("owner retired");
	let invoked = false;
	await expect(
		runWithTimeout({
			signal,
			operationName: "render",
			timeoutMs: 1000,
			run: async () => {
				invoked = true;
			},
		}),
	).rejects.toMatchObject({ message: "render aborted", cause: "owner retired" });
	expect(invoked).toBe(false);
});

test("an operation error is not reclassified while its caller is active", async () => {
	const fault = new Error("failed read");
	await expect(
		runWithTimeout({
			timeoutMs: 1000,
			operationName: "read",
			run: async () => {
				throw fault;
			},
		}),
	).rejects.toBe(fault);
});

test("a timeout retains its identity when the owner cancels during asynchronous cleanup", async () => {
	const owner = new AbortController();
	const cleanup = Promise.withResolvers<void>();
	const interrupted = Promise.withResolvers<unknown>();
	const result = runWithTimeout({
		signal: owner.signal,
		operationName: "extract",
		timeoutMs: 5,
		run: async (signal) => {
			signal.addEventListener("abort", () => interrupted.resolve(signal.reason), { once: true });
			await cleanup.promise;
		},
	}).catch((error: unknown) => error);
	const cause = await interrupted.promise;
	owner.abort(new Error("later"));
	cleanup.resolve();
	const error = await result;
	expect(error).toBeInstanceOf(OperationTimeoutError);
	expect(error).toMatchObject({
		name: "OperationTimeoutError",
		cause,
		message: "Timeout: extract exceeded 5ms",
	});
});
