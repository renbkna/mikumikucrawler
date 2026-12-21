import { describe, expect, test } from "bun:test";
import { parseCrawlEventEnvelope } from "../contracts/validation.js";

describe("crawl event parser contract", () => {
	test("parses valid progress envelopes against the shared contract", () => {
		const event = parseCrawlEventEnvelope(
			JSON.stringify({
				type: "crawl.progress",
				crawlId: "crawl-1",
				sequence: 3,
				timestamp: "2026-03-21T12:00:00.000Z",
				payload: {
					counters: {
						pagesScanned: 1,
						successCount: 1,
						failureCount: 0,
						skippedCount: 0,
						linksFound: 2,
						mediaFiles: 0,
						totalDataKb: 4,
					},
					queue: {
						activeRequests: 1,
						queueLength: 2,
						elapsedTime: 1,
						pagesPerSecond: 1,
					},
					stopReason: null,
				},
			}),
		);

		expect(event?.type).toBe("crawl.progress");
	});

	test("parses paused lifecycle envelopes", () => {
		const event = parseCrawlEventEnvelope(
			JSON.stringify({
				type: "crawl.paused",
				crawlId: "crawl-1",
				sequence: 4,
				timestamp: "2026-03-21T12:01:00.000Z",
				payload: {
					stopReason: "Pause requested",
					counters: {
						pagesScanned: 1,
						successCount: 1,
						failureCount: 0,
						skippedCount: 0,
						linksFound: 2,
						mediaFiles: 0,
						totalDataKb: 4,
					},
				},
			}),
		);

		expect(event?.type).toBe("crawl.paused");
	});

	test("rejects envelopes with malformed payloads", () => {
		const event = parseCrawlEventEnvelope(
			JSON.stringify({
				type: "crawl.progress",
				crawlId: "crawl-1",
				sequence: 3,
				timestamp: "2026-03-21T12:00:00.000Z",
				payload: {
					counters: {
						pagesScanned: "broken",
					},
				},
			}),
		);

		expect(event).toBeNull();
	});

	const header = { crawlId: "crawl-1", sequence: 1, timestamp: "2026-03-21T12:00:00.000Z" };
	const parse = (event: unknown) => parseCrawlEventEnvelope(JSON.stringify(event));
	test("invalid queue telemetry cannot hide behind an independently invalid counter", () => {
		const counters = {
			pagesScanned: 0,
			successCount: 0,
			failureCount: 0,
			skippedCount: 0,
			linksFound: 0,
			mediaFiles: 0,
			totalDataKb: 0,
		};
		const queue = { queueLength: 1, activeRequests: 1, elapsedTime: 0, pagesPerSecond: 0 };
		const progress = {
			...header,
			type: "crawl.progress",
			payload: { counters, queue, stopReason: null },
		};
		expect(parse(progress)).not.toBeNull();
		for (const key of Object.keys(queue))
			expect(
				parse({ ...progress, payload: { ...progress.payload, queue: { ...queue, [key]: -1 } } }),
				key,
			).toBeNull();
		expect(
			parse({
				...progress,
				payload: { ...progress.payload, counters: { ...counters, pagesScanned: -1 } },
			}),
		).toBeNull();
	});

	test("each event kind requires its own payload", () => {
		const counters = {
			pagesScanned: 0,
			successCount: 0,
			failureCount: 0,
			skippedCount: 0,
			linksFound: 0,
			mediaFiles: 0,
			totalDataKb: 0,
		};
		for (const [type, payload] of [
			["crawl.started", { target: "https://example.com/", resume: false, dynamicRendering: true }],
			["crawl.failed", { error: "failed", counters }],
			["crawl.stopped", { stopReason: "done", counters }],
			["crawl.paused", { stopReason: null, counters }],
			["crawl.completed", { counters }],
			["crawl.log", { level: "info", message: "ready" }],
		] as const) {
			expect(parse({ ...header, type, payload }), type).not.toBeNull();
			for (const field of Object.keys(payload)) {
				expect(
					parse({ ...header, type, payload: { ...payload, [field]: undefined } }),
					`${type} requires ${field}`,
				).toBeNull();
			}
		}
	});

	test("only progress and settlement events interpret counters", () => {
		const log = {
			type: "crawl.log",
			...header,
			payload: { message: "done", level: "info", counters: null },
		} as const;
		expect(parse(log)).toEqual(log);
		expect(parse({ ...header, type: "crawl.completed", payload: { counters: null } })).toBeNull();
	});

	test("frame sequence and timestamp are validated independently of the payload", () => {
		const frame = {
			...header,
			type: "crawl.log",
			payload: { message: "ready", level: "warn" },
		} as const;
		for (const level of ["info", "warn", "error", "success"] as const) {
			const valid = { ...frame, payload: { ...frame.payload, level } };
			expect(parse(valid)).toEqual(valid);
		}
		for (const invalid of [
			{ sequence: 0 },
			{ sequence: 1.5 },
			{ timestamp: "yesterday" },
			{ payload: { message: "ready", level: "other" } },
		]) {
			expect(parse({ ...frame, ...invalid })).toBeNull();
		}
	});

	test("each live page field is checked against an otherwise valid page", () => {
		const page = { id: 1, pageCount: 1, url: "https://example.com/page", details: {} };
		const frame = { ...header, type: "crawl.page", payload: page } as const;
		expect(parse(frame)).toEqual(frame);
		for (const field of ["id", "pageCount"]) {
			for (const value of [undefined, null, -1, 0, 1.5]) {
				expect(parse({ ...frame, payload: { ...page, [field]: value } }), field).toBeNull();
			}
		}
		for (const patch of [
			{ details: undefined },
			{ title: 123 },
			{ details: { wordCount: -1 } },
			{ details: { wordCount: 1.5 } },
			{ details: { readingTime: -1 } },
			{ details: { language: "a".repeat(65) } },
		]) {
			expect(parse({ ...frame, payload: { ...page, ...patch } })).toBeNull();
		}
	});

	test("rejects the obsolete full processed-page event projection", () => {
		const event = parseCrawlEventEnvelope(
			JSON.stringify({
				type: "crawl.page",
				crawlId: "crawl-1",
				sequence: 5,
				timestamp: "2026-03-21T12:02:00.000Z",
				payload: {
					id: 1,
					pageCount: 1,
					url: "https://example.com/page",
					details: {},
					processedData: {
						extractedData: {},
						metadata: {},
						analysis: {},
						media: [],
						errors: { length: 1 },
						qualityScore: 0,
						language: "unknown",
					},
				},
			}),
		);

		expect(event).toBeNull();
	});
});
