import { describe, expect, mock, test, vi } from "bun:test";
import { LATEST_RETRY_AT } from "../retryAfter.js";
import { answering, fetchPage, rendering } from "./fetchFixture.js";

const url = "https://example.com/status";

// The browser hands every answer that is no page to the fetch service unread.
describe.each([
	["a static request", answering],
	[
		"a rendered page",
		(response: () => Response) =>
			rendering(async (target) => ({ type: "raw", response: response(), url: target })),
	],
] as const)("the status that %s receives", (_, receiving) => {
	const receive = (status: number, headers: Record<string, string> = {}) =>
		fetchPage(
			receiving(() => new Response(null, { status, headers })),
			{ url },
		);

	test.each([300, 302, 404, 410, 501])("HTTP %i is a permanent failure", async (statusCode) => {
		expect(await receive(statusCode)).toEqual({ type: "permanentFailure", statusCode });
	});

	test.each([401, 403])("HTTP %i blocks access", async (statusCode) => {
		const reason = `Access blocked for ${url}`;
		expect(await receive(statusCode)).toEqual({ type: "blocked", statusCode, reason });
	});

	test("HTTP 304 answers no question that the crawler asked", async () => {
		expect(await receive(304)).toEqual({
			type: "blocked",
			statusCode: 304,
			reason: `Received unexpected 304 for unconditional request to ${url}`,
		});
	});

	test("HTTP 500 is worth another try", async () => {
		expect(await receive(500)).toStrictEqual({ type: "transientFailure", statusCode: 500 });
	});

	test("a rate limit carries the wait that the server asks for, and no other", async () => {
		expect(await receive(429, { "retry-after": "1" })).toStrictEqual({
			type: "rateLimited",
			statusCode: 429,
			retryAfterMs: 1000,
		});
		for (const headers of [{}, { "retry-after": "Invalid Date" }])
			expect(await receive(429, headers)).toStrictEqual({ type: "rateLimited", statusCode: 429 });
	});
});

test("a date in Retry-After keeps its distance, near or far", async () => {
	for (const waitMs of [5_000, 120_000]) {
		const deadline = new Date(Date.now() + waitMs).toUTCString();
		const headers = { "retry-after": deadline };
		const result = await fetchPage(answering(() => new Response(null, { status: 503, headers })));
		if (result.type !== "rateLimited") throw new Error("Expected a rate limit");
		expect(result.retryAfterMs).toBeGreaterThanOrEqual(Date.parse(deadline) - Date.now());
		expect(result.retryAfterMs).toBeLessThanOrEqual(waitMs);
		expect(result.retryAfterMs).toBeGreaterThan(0);
	}
});

test.serial("a wait beyond the last date there is declines the page", async () => {
	const now = Date.UTC(2026, 0, 1);
	vi.useFakeTimers({ now });
	try {
		const latest = (LATEST_RETRY_AT - now) / 1000;
		const ask = (value: string) =>
			fetchPage(
				answering(() => new Response(null, { status: 503, headers: { "retry-after": value } })),
			);
		expect(await ask(String(latest))).toStrictEqual({
			type: "rateLimited",
			statusCode: 503,
			retryAfterMs: LATEST_RETRY_AT - now,
		});
		for (const value of [String(latest + 1), "9".repeat(400)])
			expect(await ask(value)).toEqual({
				type: "blocked",
				statusCode: 503,
				reason: expect.stringContaining("Retry-After"),
			});
	} finally {
		vi.useRealTimers();
	}
});

test("cancels the body of an error", async () => {
	const cancel = mock(() => {});
	await fetchPage(answering(() => new Response(new ReadableStream({ cancel }), { status: 500 })));
	expect(cancel).toHaveBeenCalledTimes(1);
});
