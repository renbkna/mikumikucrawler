import { expect, mock, test, vi } from "bun:test";
import { createEmptyCrawlCounters } from "../../../shared/contracts/index.js";
import { EventStream } from "../../runtime/EventStream.js";
import { createCrawlEventStream } from "../sse.js";

function subscribe() {
	const events = new EventStream();
	const releaseConnection = mock(() => {});
	const reader = createCrawlEventStream({
		crawlId: "a",
		eventStream: events,
		clientKey: "tab",
		connection: { [Symbol.dispose]: releaseConnection },
	}).getReader();
	const log = (n: number, message = String(n)) =>
		events.publish("a", n, "crawl.log", { level: "info", message });
	return { events, reader, log, releaseConnection };
}

test("a terminal event flushes the full FIFO after the retry frame, then releases the subscription and connection", async () => {
	const { reader, events, log, releaseConnection } = subscribe();
	for (let i = 1; i <= 32; i++) log(i);
	expect(releaseConnection).not.toHaveBeenCalled();
	events.publish("a", 33, "crawl.completed", { counters: createEmptyCrawlCounters() });
	expect((await reader.read()).value).toMatchObject({ retry: 15000 });
	for (let sequence = 1; sequence <= 33; sequence++) {
		const type = sequence === 33 ? "crawl.completed" : "crawl.log";
		expect((await reader.read()).value).toMatchObject({
			event: type,
			data: { crawlId: "a", type, sequence },
		});
	}
	expect((await reader.read()).done).toBe(true);
	expect(releaseConnection).toHaveBeenCalledTimes(1);
});

test("pulls free capacity for later frames and cancellation releases the client slot", async () => {
	const { reader, events, log } = subscribe();
	const remove = events.subscribe("a", () => {}, undefined, "tab");
	expect(events.hasSubscriberCapacity("a", "tab")).toBe(false);
	const large = "音".repeat(50000);
	log(1, large);
	await reader.read();
	expect((await reader.read()).value).toMatchObject({ data: { sequence: 1 } });
	log(2, large);
	expect((await reader.read()).value).toMatchObject({ data: { sequence: 2 } });
	await reader.cancel();
	expect(events.hasSubscriberCapacity("a", "tab")).toBe(true);
	remove();
});

test.each([
	[33, 1],
	[2, 50000],
	[1, 90000],
] as const)(
	"closes a lagging stream after %i messages of %i multibyte characters",
	async (count, length) => {
		const { reader, events, log } = subscribe();
		events.subscribe("a", () => {}, undefined, "tab");
		for (let i = 1; i <= count; i++) log(i, "音".repeat(length));
		expect(events.hasSubscriberCapacity("a", "tab")).toBe(true);
		expect((await reader.read()).value).toMatchObject({ retry: 15000 });
		expect((await reader.read()).done).toBe(true);
		events.close();
	},
);

test.serial("heartbeats yield to pending data and stop after cancellation", async () => {
	vi.useFakeTimers();
	try {
		const { reader, log } = subscribe();
		await reader.read();
		vi.advanceTimersByTime(15000);
		expect((await reader.read()).value).toMatchObject({ retry: 15000 });
		log(1);
		log(2);
		vi.advanceTimersByTime(30000);
		log(3);
		for (const sequence of [1, 2, 3])
			expect((await reader.read()).value).toMatchObject({ data: { sequence } });
		await reader.cancel();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test.each([0, 1])(
	"an otherwise idle client receives only frames within its byte ceiling (overflow %i)",
	async (extra) => {
		const { events, reader, log } = subscribe();
		await reader.read();
		const empty = {
			type: "crawl.log",
			crawlId: "a",
			sequence: 1,
			timestamp: "2026-01-01T00:00:00.000Z",
			payload: { level: "info", message: "" },
		};
		const message = "x".repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(empty)) + extra);
		log(1, message);
		const frame = await reader.read();
		expect(frame.done).toBe(extra === 1);
		await reader.cancel();
		events.close();
	},
);
