import { expect, test } from "bun:test";
import type { CrawlOptions } from "../../../shared/contracts/index.js";
import {
	crawlOptions,
	interruptedRoutes,
	link,
	page,
	redirect,
	SITE,
	type SiteRoute,
	startScenario,
} from "../../__tests__/crawlFixture.js";
import { unanswered } from "../../__tests__/runtimeFixture.js";
import { startCrawl } from "../../__tests__/virtualCrawl.js";

const paths = (pages: readonly { url: string }[]) => pages.map(({ url }) => new URL(url).pathname);

const linkedPage = () => page("Page", link("/a") + link("/b"));
const busy = () => new Response("", { status: 503, headers: { "retry-after": "60" } });

/** A site that gives these answers and then none, until it is `open`. */
function hangAfter(answers: ReadonlyArray<() => Response>) {
	const site = { open: false, connections: 0 };
	const first = [...answers];
	const route: SiteRoute = (request) => {
		const answer = site.open ? linkedPage : first.shift();
		if (answer) return answer();
		site.connections++;
		return unanswered(request).finally(() => site.connections--);
	};
	return Object.assign(site, { route });
}

// docs/usage.md: an interrupted run resumes with its original settings.
test.serial.each<
	[string, Parameters<typeof hangAfter>[0], Partial<CrawlOptions>, string[], string[]]
>([
	["robots.txt", [], { respectRobots: true }, [], ["/"]],
	["a page", [linkedPage], {}, ["/"], ["/a", "/b"]],
	["the page delay", [linkedPage], { crawlDelay: 10_000 }, ["/"], ["/a", "/b"]],
	["the time of a retry", [busy], { retryLimit: 1 }, [], ["/"]],
])(
	"a shutdown does not wait for %s, and the next server finishes the crawl",
	async (_, answers, overrides, finished, waiting) => {
		const site = hangAfter(answers);
		const { route } = site;
		await using crawl = startCrawl(
			{ "/robots.txt": route, "/": route, "/a": route, "/b": route },
			{ respectRobots: false, maxConcurrentRequests: 1, ...overrides },
		);
		let watched = true;
		crawl.eventStream.subscribe(
			crawl.id,
			() => {},
			() => (watched = false),
		);
		await crawl.advanceTo(2000);
		await crawl.manager.shutdownAll();
		expect(crawl.elapsed()).toBe(2000);
		expect(site.connections).toBe(0);
		expect(watched).toBe(false);
		const interrupted = crawl.manager.get(crawl.id);
		expect(interrupted).toMatchObject({
			status: "interrupted",
			stopReason: "Process shutdown",
			resumable: true,
		});
		// Its stream ends without an event, so that a client asks what became of the crawl.
		expect(crawl.events.map(({ type }) => type)).not.toContain("crawl.stopped");
		const lastNumber = crawl.events.at(-1)?.sequence ?? 0;
		expect(interrupted?.eventSequence).toBe(lastNumber);
		expect(paths(crawl.results())).toEqual(finished);
		expect(paths(crawl.pending())).toEqual(waiting);

		site.open = true;
		crawl.requests.length = 0;
		const next = crawl.startServer(crawl.storage);
		const resumed = next.follow(crawl.id);
		expect(next.manager.resume(crawl.id).type).toBe("resumed");
		expect(await resumed.finish()).toMatchObject({
			status: "completed",
			counters: { pagesScanned: 3, successCount: 3 },
		});
		expect(resumed.events[0]?.sequence).toBe(lastNumber + 1);
		const requested = crawl.requests.map(([, path]) => path);
		expect(requested.filter((path) => path !== "/robots.txt")).toEqual(
			["/", "/a", "/b"].filter((path) => !finished.includes(path)),
		);
	},
);

// docs/usage.md: the inspector keeps the last redirect destination across retries.
test.serial("a retry on the next server remembers where the page had led", async () => {
	let answer = () => redirect("/partial");
	await using crawl = startCrawl(
		{ ...interruptedRoutes, "/": () => answer() },
		{ respectRobots: false, retryLimit: 1 },
	);
	await crawl.advanceTo(500);
	await crawl.manager.shutdownAll();
	answer = () => page("Recovered", "text");
	const next = crawl.startServer(crawl.storage);
	next.manager.resume(crawl.id);
	expect(await next.follow(crawl.id).finish()).toMatchObject({ status: "completed" });
	expect(crawl.results()).toMatchObject([
		{
			outcome: "success",
			redirectUrl: `${SITE}/partial`,
			effectiveUrl: `${SITE}/`,
			statusCode: 200,
			retries: 1,
		},
	]);
});

test("the next server settles what the last one left open, and nothing that runs", async () => {
	await using site = startScenario({ "/": unanswered });
	const { manager, storage } = site;
	const { crawlRuns, crawlQueue } = storage.repos;
	manager.create("live", crawlOptions({ respectRobots: false }));
	crawlRuns.createRun("pending", crawlOptions());
	for (const [status, stopReason] of [
		["starting", null],
		["running", null],
		["pausing", "Pause requested"],
		["stopping", "Force stop requested"],
	] as const) {
		crawlRuns.createRun(status, crawlOptions());
		crawlRuns.transition(status, status, { stopReason, eventSequence: 12 });
	}

	expect(await manager.stop("running", "force")).toMatchObject({ type: "not-active" });
	const live = manager.get("live");
	manager.recoverOrphanedActiveCrawls();
	expect(manager.get("live")).toEqual(live);

	const restarted = "Runtime interrupted by process restart";
	for (const [id, status, stopReason, eventSequence] of [
		["pending", "interrupted", restarted, 0],
		["starting", "interrupted", restarted, 12],
		["running", "interrupted", restarted, 12],
		["pausing", "interrupted", "Pause requested", 12],
		["stopping", "stopped", "Force stop requested", 12],
	] as const) {
		expect(manager.get(id)).toMatchObject({ status, stopReason, eventSequence });
		expect(crawlQueue.listPending(id)).toHaveLength(status === "interrupted" ? 1 : 0);
	}
});
