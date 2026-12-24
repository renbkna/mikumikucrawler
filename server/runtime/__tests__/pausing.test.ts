import { expect, test } from "bun:test";
import { link, page, SITE } from "../../__tests__/crawlFixture.js";
import { startCrawl } from "../../__tests__/virtualCrawl.js";

const waitingFor = (...paths: string[]) =>
	paths.map((path) => expect.objectContaining({ url: SITE + path }));

// docs/usage.md: Pause crawl keeps the queue, and Resume goes on with the original settings.
test.serial("a pause lets the open page finish and leaves the others for later", async () => {
	const home = page("Home", ["/a", "/missing", "/b", "/c"].map((path) => link(path)).join(" "));
	await using crawl = startCrawl(
		{
			"/": () => home,
			"/a": () => page("A", "first"),
			"/missing": () => new Response("gone", { status: 404 }),
			"/b": async () => {
				await Bun.sleep(1000);
				return page("B", "It took a while, and links back.");
			},
			"/c": () => page("C", link("/") + link("/a") + link("/missing") + link("/b")),
		},
		{ respectRobots: false, maxConcurrentRequests: 1, crawlDelay: 200 },
	);
	await crawl.advanceTo(700);
	const pausing = crawl.manager.stop(crawl.id, "pause");
	expect(crawl.manager.get(crawl.id)).toMatchObject({
		status: "pausing",
		stopReason: "Pause requested",
	});
	const paused = await crawl.finish();
	expect(crawl.elapsed()).toBe(1600);
	expect(paused).toMatchObject({
		status: "paused",
		stopReason: "Pause requested",
		resumable: true,
		counters: { pagesScanned: 4, successCount: 3, failureCount: 1 },
	});
	expect(await pausing).toEqual({ type: "stopped", crawl: paused });
	expect(crawl.events.slice(-3)).toMatchObject([
		{ type: "crawl.log", payload: { message: "Pause requested", level: "info" } },
		{ type: "crawl.progress", payload: { queue: { activeRequests: 0, queueLength: 1 } } },
		{ type: "crawl.paused", payload: { stopReason: "Pause requested" } },
	]);
	expect(crawl.pending()).toEqual(waitingFor("/c"));

	crawl.events.length = 0;
	expect(crawl.manager.resume(crawl.id)).toMatchObject({
		type: "resumed",
		crawl: { status: "starting", stopReason: null },
	});
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		stopReason: null,
		counters: { pagesScanned: 5, successCount: 4, failureCount: 1 },
	});
	expect(crawl.events[0]).toMatchObject({ type: "crawl.started", payload: { resume: true } });
	// Nothing was asked for twice, although the last page links to everything.
	expect(crawl.requests).toEqual([
		[0, "/"],
		[200, "/a"],
		[400, "/missing"],
		[600, "/b"],
		[1600, "/c"],
	]);
});

test.serial(
	"a crawl that is paused as it starts asks for nothing before it is resumed",
	async () => {
		await using crawl = startCrawl({ "/": () => page("Home", "text") });
		const statuses: unknown[] = [];
		crawl.eventStream.subscribe(crawl.id, () => statuses.push(crawl.manager.get(crawl.id)?.status));
		await crawl.manager.stop(crawl.id, "pause");
		expect([...new Set(statuses)]).toEqual(["pausing", "paused"]);
		expect(crawl.requests).toEqual([]);
		expect(crawl.pending()).toEqual(waitingFor("/"));
		crawl.manager.resume(crawl.id);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
	},
);

test.serial("a page that fails while the crawl is pausing is tried again after it", async () => {
	let status = 503;
	await using crawl = startCrawl(
		{
			"/": async () => {
				await Bun.sleep(1000);
				return status === 200 ? page("Home", "text") : new Response("", { status });
			},
		},
		{ respectRobots: false, retryLimit: 1 },
	);
	await crawl.advanceTo(500);
	const pausing = crawl.manager.stop(crawl.id);
	expect(await crawl.finish()).toMatchObject({ status: "paused", counters: { pagesScanned: 0 } });
	await pausing;
	expect(crawl.pending()).toMatchObject([{ url: `${SITE}/`, retries: 1 }]);

	status = 200;
	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 1, failureCount: 0 },
	});
	expect(crawl.results()).toMatchObject([{ retries: 1 }]);
});

// docs/configuration.md: this delay also holds after a pause.
test.serial.each([60, 120])("a pause does not shorten a Retry-After of %i s", async (seconds) => {
	let answer = () => new Response("", { status: 429, headers: { "retry-after": String(seconds) } });
	await using crawl = startCrawl({ "/": () => answer() }, { respectRobots: false, retryLimit: 1 });
	await crawl.advanceTo(1000);
	await crawl.manager.stop(crawl.id);
	expect(crawl.manager.get(crawl.id)?.status).toBe("paused");
	answer = () => page("Home", "text");
	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests).toEqual([
		[0, "/"],
		[seconds * 1000, "/"],
	]);
});

test.serial("a link found during the pause still waits for the page delay", async () => {
	await using crawl = startCrawl(
		{
			"/": async () => {
				await Bun.sleep(1000);
				return page("Home", link("/next"));
			},
			"/next": () => page("Next", "text"),
		},
		{ respectRobots: false, crawlDelay: 10_000 },
	);
	await crawl.advanceTo(500);
	void crawl.manager.stop(crawl.id);
	await crawl.finish();
	crawl.manager.resume(crawl.id);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(crawl.requests).toEqual([
		[0, "/"],
		[10_000, "/next"],
	]);
});

test.serial("whoever hears of the pause can resume the crawl at once", async () => {
	await using crawl = startCrawl(
		{
			"/": async () => {
				await Bun.sleep(1000);
				return page("Home", link("/next"));
			},
			"/next": async () => {
				await Bun.sleep(1000);
				return page("Next", "text");
			},
		},
		{ respectRobots: false },
	);
	const { manager, id } = crawl;
	const active: number[] = [];
	let answer: unknown;
	crawl.eventStream.subscribe(id, ({ type }) => {
		if (type !== "crawl.paused") return;
		active.push(manager.activeRuntimeCount);
		answer = manager.resume(id);
		active.push(manager.activeRuntimeCount);
	});
	await crawl.advanceTo(500);
	const pausing = manager.stop(id);
	await crawl.advanceTo(1500);
	await pausing;
	expect(answer).toMatchObject({ type: "resumed" });
	expect(active).toEqual([0, 1]);
	// The run that ended may not take the place of its successor with it.
	expect(manager.hasLiveRuntime(id)).toBe(true);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 2 },
	});
	expect(crawl.events.at(-1)?.type).toBe("crawl.completed");
	expect(crawl.storage.budget.usage().reservedBytes).toBe(0);
});
