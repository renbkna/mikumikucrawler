import { expect, spyOn, test } from "bun:test";
import {
	type CrawlEventEnvelope,
	isSettledCrawlEventType,
} from "../../../shared/contracts/index.js";
import { link, page, SITE, silentRoute } from "../../__tests__/crawlFixture.js";
import { startCrawl } from "../../__tests__/virtualCrawl.js";
import * as contentProcessor from "../../processors/ContentProcessor.js";

/** A crawl whose home page is saved. It waits for /a, and nobody has asked for /b yet. */
async function startWaitingCrawl() {
	const silent = silentRoute();
	const crawl = startCrawl(
		{
			"/": () => page("Home", link("/a") + link("/b")),
			"/a": silent.route,
			"/b": () => page("B", "text"),
		},
		{ respectRobots: false, maxConcurrentRequests: 1 },
	);
	await crawl.advanceTo(1000);
	expect(silent.connections).toBe(1);
	return Object.assign(crawl, { silent });
}

const forced = { status: "stopped", stopReason: "Force stop requested", resumable: false };

// docs/usage.md: Force stop cancels active requests and clears the pending queue. You can still
// export saved pages.
test.serial(
	"a force stop gives up the open request and the queue, not the saved pages",
	async () => {
		await using crawl = await startWaitingCrawl();
		const { manager, id } = crawl;
		const stopping = manager.stop(id, "force");
		expect(manager.get(id)).toMatchObject({
			status: "stopping",
			stopReason: "Force stop requested",
		});
		expect(crawl.pending()).toEqual([]);
		expect(await stopping).toMatchObject({ type: "stopped", crawl: forced });

		expect(crawl.elapsed()).toBe(1000);
		expect(crawl.silent.connections).toBe(0);
		expect(crawl.requests.map(([, path]) => path)).toEqual(["/", "/a"]);
		expect(crawl.results()).toMatchObject([{ url: `${SITE}/`, outcome: "success" }]);
		expect(manager.resume(id).type).toBe("not-resumable");
	},
);

test.serial(
	"a force stop also ends a crawl that is pausing, and a later pause changes nothing",
	async () => {
		await using crawl = await startWaitingCrawl();
		const { manager, id } = crawl;
		const answers = [
			manager.stop(id, "pause"),
			manager.stop(id, "force"),
			manager.stop(id, "pause"),
		];
		expect(manager.get(id)?.status).toBe("stopping");
		for (const answer of await Promise.all(answers))
			expect(answer).toMatchObject({ crawl: forced });
		expect(crawl.elapsed()).toBe(1000);
	},
);

// docs/usage.md: an interrupted run resumes, so nothing may take the pages that wait for it.
test.serial("a force stop after a shutdown began leaves the crawl its queue", async () => {
	await using crawl = await startWaitingCrawl();
	const { manager, id } = crawl;
	const interrupted = {
		status: "interrupted",
		stopReason: "Process shutdown",
		resumable: true,
	};
	const ending = manager.shutdownAll();
	expect(await manager.stop(id, "force")).toMatchObject({ crawl: interrupted });
	await ending;
	expect(crawl.pending()).toMatchObject([{ url: `${SITE}/a` }, { url: `${SITE}/b` }]);
});

const lastPageIsRead = ({ type, payload }: CrawlEventEnvelope) =>
	type === "crawl.log" && payload.level === "success";
const lastPageIsSaved = ({ type, payload }: CrawlEventEnvelope) =>
	type === "crawl.progress" && payload.result !== undefined;
const pauseIsLogged = ({ type, payload }: CrawlEventEnvelope) =>
	type === "crawl.log" && payload.message === "Pause requested";
const pauseIsShown = ({ type, payload }: CrawlEventEnvelope) =>
	type === "crawl.progress" && payload.stopReason === "Pause requested";

test.serial.each([
	["a pause", "the last page is read", lastPageIsRead, "paused", "Pause requested"],
	["a force stop", "the last page is read", lastPageIsRead, "stopped", "Force stop requested"],
	["a shutdown", "the last page is read", lastPageIsRead, "interrupted", "Process shutdown"],
	["a pause", "the last page is saved", lastPageIsSaved, "paused", "Pause requested"],
	["a force stop", "the last page is saved", lastPageIsSaved, "stopped", "Force stop requested"],
	["a shutdown", "the last page is saved", lastPageIsSaved, "interrupted", "Process shutdown"],
	["a force stop", "a pause is logged", pauseIsLogged, "stopped", "Force stop requested"],
	["a shutdown", "a pause is logged", pauseIsLogged, "interrupted", "Process shutdown"],
	["a force stop", "a pause is shown", pauseIsShown, "stopped", "Force stop requested"],
	["a shutdown", "a pause is shown", pauseIsShown, "interrupted", "Process shutdown"],
] as const)(
	"%s that arrives as %s decides how the crawl ends",
	async (_, __, isNow, status, stopReason) => {
		await using crawl = startCrawl({ "/": () => page("Only", "page") }, { respectRobots: false });
		const { manager, id } = crawl;
		const request = {
			paused: () => manager.stop(id, "pause"),
			stopped: () => manager.stop(id, "force"),
			interrupted: () => manager.shutdownAll(),
		};
		let answered: Promise<unknown> | undefined;
		crawl.eventStream.subscribe(id, (event) => {
			if (isNow(event)) answered ??= request[status]();
		});
		if (isNow === pauseIsLogged || isNow === pauseIsShown) void manager.stop(id, "pause");
		expect(await crawl.finish()).toMatchObject({
			status,
			stopReason,
			eventSequence: crawl.events.at(-1)?.sequence,
		});
		await answered;
		// An interrupted crawl ends without an event.
		expect(crawl.events.map(({ type }) => type).filter(isSettledCrawlEventType)).toEqual(
			status === "interrupted" ? [] : [`crawl.${status}`],
		);
		expect(crawl.storage.budget.usage().reservedBytes).toBe(0);
	},
);

test.serial.each([
	["running", false],
	["pausing", true],
])("a defect in the crawler ends a %s crawl as failed and says why", async (_, isPausing) => {
	const { processContent } = contentProcessor;
	using _defect = spyOn(contentProcessor, "processContent").mockImplementation((...request) =>
		request[1].includes("broken")
			? Promise.reject(new Error("defect"))
			: processContent(...request),
	);
	const silent = silentRoute();
	await using crawl = startCrawl(
		{
			"/": () => page("Home", link("https://slow.test/") + link("https://broken.test/")),
			"https://slow.test/": silent.route,
			"https://broken.test/": () => {
				if (isPausing) void crawl.manager.stop(crawl.id, "pause");
				return page("Broken", "text");
			},
		},
		{ respectRobots: false, followExternalLinks: true, retryLimit: 3 },
	);
	const run = await crawl.finish();
	expect(run).toMatchObject({
		status: "failed",
		stopReason: "defect",
		counters: { pagesScanned: 1, successCount: 1 },
	});
	expect(crawl.events.at(-1)).toMatchObject({
		type: "crawl.failed",
		sequence: run.eventSequence,
		payload: { error: "defect", counters: run.counters },
	});
	// The other request is given up at once.
	expect(crawl.elapsed()).toBeLessThan(1000);
	expect(silent.connections).toBe(0);
});
