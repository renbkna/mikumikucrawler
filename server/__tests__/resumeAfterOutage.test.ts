import { expect, test } from "bun:test";
import { startQueuedCrawl } from "./virtualCrawl.js";

const urls = Array.from({ length: 30 }, (_, n) => `https://shop-${n}.test/`) as [
	string,
	...string[],
];

// docs/usage.md: Pause keeps the queue, so that the crawl can go on when the sites are back.
test.serial("a crawl paused during an outage works through its queue after Resume", async () => {
	const inFlight = Promise.withResolvers<void>();
	let online = false;
	const answer = (n: number) => async () => {
		if (online) return Response.json({ text: "A small document." });
		if (n >= 18) await inFlight.promise;
		return new Response("", { status: 500 });
	};
	await using crawl = startQueuedCrawl(
		Object.fromEntries(urls.map((url, n) => [url, answer(n)])),
		urls,
		{ respectRobots: false },
	);
	await crawl.advanceTo(1000);
	expect(crawl.results()).toHaveLength(18);
	const pausing = crawl.manager.stop(crawl.id, "pause");
	inFlight.resolve();
	expect(await crawl.finish()).toMatchObject({
		status: "paused",
		counters: { failureCount: 23 },
	});
	await pausing;
	expect(crawl.pending()).toHaveLength(7);

	online = true;
	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		stopReason: null,
		counters: { successCount: 7, failureCount: 23 },
	});
});
