import { describe, expect, test } from "bun:test";
import { readLimitedResponseBody } from "../responseBody.js";

describe("readLimitedResponseBody", () => {
	test("honors cancellation before an empty response is read", async () => {
		const controller = new AbortController();
		controller.abort(new Error("request canceled"));

		await expect(
			readLimitedResponseBody(new Response(null), 10, controller.signal),
		).rejects.toThrow("request canceled");
	});

	test("cancels declared oversized bodies without reading chunks", async () => {
		let read = false;
		let canceled = false;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				read = true;
			},
			cancel() {
				canceled = true;
			},
		});

		const result = await readLimitedResponseBody(
			new Response(body, {
				headers: { "content-length": "11" },
			}),
			10,
		);

		expect(result).toEqual({ type: "tooLarge" });
		expect(read).toBe(false);
		expect(canceled).toBe(true);
		expect(body.locked).toBe(false);
	});

	test("cancels streamed bodies as soon as the byte ceiling is crossed", async () => {
		let canceled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(6));
				controller.enqueue(new Uint8Array(5));
			},
			cancel() {
				canceled = true;
			},
		});

		const result = await readLimitedResponseBody(new Response(body), 10);

		expect(result).toEqual({ type: "tooLarge" });
		expect(canceled).toBe(true);
		expect(body.locked).toBe(false);
	});

	test("returns concatenated bytes as the body length authority", async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3]));
				controller.close();
			},
		});

		const result = await readLimitedResponseBody(new Response(body), 3);

		expect(body.locked).toBe(false);
		expect(result.type).toBe("body");
		if (result.type === "body") expect([...result.bytes]).toEqual([1, 2, 3]);
	});

	test("aborts and cancels a stalled body read", async () => {
		let canceled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				canceled = true;
			},
		});
		const controller = new AbortController();
		const read = readLimitedResponseBody(new Response(body), 10, controller.signal);

		controller.abort(new Error("body deadline"));

		await expect(read).rejects.toThrow("body deadline");
		expect(canceled).toBe(true);
		expect(body.locked).toBe(false);
	});
});

test.each(["3", "4oops", "-8", "9, 3"])(
	"checks actual bytes with Content-Length %s",
	async (length) => {
		const result = await readLimitedResponseBody(
			new Response("界", { headers: { "content-length": length } }),
			3,
		);
		expect(result.type).toBe("body");
		if (result.type === "body") expect(Array.from(result.bytes)).toEqual([231, 149, 140]);
	},
);

test("a missing body is empty and an already aborted read cancels a present body", async () => {
	expect(await readLimitedResponseBody(new Response(null), 0)).toEqual({
		type: "body",
		bytes: new Uint8Array(),
	});
	let cancelled = false;
	const response = new Response(
		new ReadableStream({
			cancel() {
				cancelled = true;
			},
		}),
	);
	const error = new Error("cancelled");
	await expect(readLimitedResponseBody(response, 10, AbortSignal.abort(error))).rejects.toBe(error);
	expect(cancelled).toBe(true);
});
