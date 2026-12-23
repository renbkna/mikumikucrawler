import { describe, expect, mock, test } from "bun:test";
import type { CrawlOptions } from "../../../../shared/contracts/index.js";
import { createCrawlOptionsFixture, queueItem } from "../../../__tests__/runtimeFixture.js";
import {
	admitDiscoveredLinks,
	RobotsGate,
	type RobotsPolicyEvaluator,
} from "../CrawlAdmissionPolicy.js";
import { CrawlQueue, type QueueItem } from "../CrawlQueue.js";
import { CrawlState } from "../CrawlState.js";
import { HostSchedule } from "../HostSchedule.js";
import type { RobotsPolicy } from "../RobotsService.js";
import { getCrawlUrlIdentity } from "../UrlPolicy.js";

const parent = queueItem("https://example.com/start");

function fixture(overrides: Partial<CrawlOptions> = {}) {
	const options = createCrawlOptionsFixture({
		target: parent.url,
		respectRobots: true,
		...overrides,
	});
	const state = new CrawlState(options);
	const hosts = new HostSchedule(options.crawlDelay);
	const saved: QueueItem[] = [];
	const queue = new CrawlQueue(options, state, hosts, {
		enqueueMany: (items) => saved.push(...items),
		reschedule: () => {},
		clear: () => {},
	});
	queue.restore([parent]);
	const evaluateIdentity = mock<RobotsPolicyEvaluator["evaluateIdentity"]>(async (identity) => {
		const delayKey = identity.domainBudgetKey;
		if (identity.canonicalUrl.endsWith("/blocked")) return { type: "disallowed", delayKey };
		return { type: "allowed", delayKey, crawlDelayMs: 1200 };
	});
	const robotsService = { evaluateIdentity };
	const robots = new RobotsGate({ options, hosts, robotsService });
	return { options, state, hosts, queue, robotsService, robots, saved };
}

describe("crawl link admission", () => {
	test("robots opt-out and delay-free rules never change host timing", async () => {
		const identity = getCrawlUrlIdentity(parent.url);
		if ("error" in identity) throw new Error(identity.error);
		const context = fixture({ respectRobots: false });
		await context.robots.evaluate(identity);
		expect(context.robotsService.evaluateIdentity).not.toHaveBeenCalled();
		context.options.respectRobots = true;
		context.robotsService.evaluateIdentity.mockResolvedValueOnce({
			type: "allowed",
			delayKey: parent.domain,
		});
		await context.robots.evaluate(identity);
		expect(context.hosts.getDelay(parent.domain)).toBe(context.options.crawlDelay);
		await context.robots.evaluate(identity);
		expect(context.hosts.getDelay(parent.domain)).toBe(1200);
	});

	test("invalid effective URLs fail before an admission can be mistaken for an internal link", async () => {
		const context = fixture();
		await expect(
			admitDiscoveredLinks(context, parent, "http://[", [{ url: "https://example.com/a" }]),
		).rejects.toThrow("Invalid effective document URL");
		expect(context.saved).toEqual([]);
	});

	test("a final partial batch skips blocked URLs and rechecks capacity before applying delays", async () => {
		const context = fixture({
			followExternalLinks: true,
			maxConcurrentRequests: 5,
			maxPages: 10,
			maxPagesPerDomain: 1,
		});
		context.robotsService.evaluateIdentity.mockImplementation(async (identity) => {
			const delayKey = identity.domainBudgetKey;
			if (delayKey === "blocked.example")
				return { type: "blocked", reason: "unavailable destination", delayKey };
			return {
				type: "allowed",
				delayKey,
				crawlDelayMs: identity.canonicalUrl.endsWith("/first") ? 500 : 1000,
			};
		});
		await admitDiscoveredLinks(
			context,
			parent,
			parent.url,
			[
				"https://blocked.example/",
				"https://other.example/first",
				"https://other.example/second",
			].map((url) => ({ url })),
		);
		expect(context.saved.map((item) => item.url)).toEqual(["https://other.example/first"]);
		expect(context.hosts.getDelay("other.example")).toBe(500);
	});

	test("filters depth-limited work before robots evaluation", async () => {
		const context = fixture();
		await admitDiscoveredLinks(context, { ...parent, depth: 1 }, parent.url, [
			{ url: "https://example.com/a" },
		]);
		expect(context.robotsService.evaluateIdentity).not.toHaveBeenCalled();
		expect(context.saved).toEqual([]);
	});

	test("admits only canonical, eligible links from the effective document origin", async () => {
		const context = fixture();
		await admitDiscoveredLinks(context, parent, parent.url, [
			{ url: "HTTPS://Example.com:443/page?b=2&a=1#section" },
			{ url: "https://example.com/page?b=2&a=1#duplicate" },
			{ url: parent.url },
			{ url: "https://other.example/external" },
			{ url: "https://example.com/app.css" },
			{ url: "https://example.com/nofollow", nofollow: true },
			{ url: "https://example.com/blocked" },
		]);
		expect(context.saved).toEqual([
			expect.objectContaining({
				url: "https://example.com/page?b=2&a=1",
				domain: "example.com",
				depth: 1,
				retries: 0,
				parentUrl: parent.url,
			}),
		]);
		expect(
			context.robotsService.evaluateIdentity.mock.calls.map(([identity]) => identity.canonicalUrl),
		).toEqual(["https://example.com/page?b=2&a=1", "https://example.com/blocked"]);
		expect(context.hosts.getDelay("example.com")).toBe(1200);
	});

	test("applies crawl-delay across ports and stops evaluating when the page budget is full", async () => {
		const context = fixture({ followExternalLinks: true, maxPages: 2 });
		await admitDiscoveredLinks(context, parent, parent.url, [
			{ url: "http://example.com:8080/slow" },
			{ url: "https://other.example/" },
		]);
		expect(context.robotsService.evaluateIdentity).toHaveBeenCalledTimes(1);
		expect(context.hosts.getDelay("example.com")).toBe(1200);
		expect(context.saved.map((item) => item.url)).toEqual(["http://example.com:8080/slow"]);
	});

	test("parallel lookups cannot reorder or overfill the queue", async () => {
		const context = fixture({
			maxConcurrentRequests: 2,
			maxPages: 4,
			followExternalLinks: true,
			maxPagesPerDomain: 1,
		});
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const started: string[] = [];
		context.robotsService.evaluateIdentity.mockImplementation(async (identity) => {
			started.push(identity.hostname);
			if (identity.hostname === "one.example") await first.promise;
			if (identity.hostname === "two.example") second.resolve();
			return { type: "allowed", delayKey: identity.domainBudgetKey, crawlDelayMs: 750 };
		});
		const running = admitDiscoveredLinks(
			context,
			parent,
			parent.url,
			["one", "one", "two", "three", "four"].map((host) => ({ url: `https://${host}.example/` })),
		);
		await second.promise;
		expect(started).toEqual(["one.example", "two.example"]);
		expect(context.saved).toHaveLength(0);
		first.resolve();
		await running;
		expect(context.saved.map((item) => item.domain)).toEqual([
			"one.example",
			"two.example",
			"three.example",
		]);
		expect(started).toEqual(["one.example", "two.example", "three.example"]);
	});
	test("links to a host closed by Retry-After are queued without asking it for robots.txt", async () => {
		const context = fixture({ followExternalLinks: true, maxConcurrentRequests: 2 });
		context.hosts.backOff("closed.example", { statusCode: 429, retryAfterMs: 60_000 });
		await admitDiscoveredLinks(context, parent, parent.url, [
			{ url: "https://closed.example/a" },
			{ url: "https://open.example/b" },
		]);
		expect(
			context.robotsService.evaluateIdentity.mock.calls.map(([identity, , evaluation]) => [
				identity.hostname,
				evaluation?.withoutRequest,
			]),
		).toEqual([
			["closed.example", true],
			["open.example", false],
		]);
	});

	test("a deadline from robots.txt closes the host without slowing it down for good", async () => {
		const context = fixture();
		const identity = getCrawlUrlIdentity(parent.url);
		if ("error" in identity) throw new Error(identity.error);
		const retryAt = Date.now() + 30_000;
		context.robotsService.evaluateIdentity.mockResolvedValue({
			type: "unavailable",
			delayKey: parent.domain,
			reason: "robots.txt returned HTTP 503",
			outage: { retryAt },
		});
		await context.robots.evaluate(identity);
		expect(context.hosts.closedUntil(parent.domain)).toBe(retryAt);
		expect(context.hosts.getDelay(parent.domain)).toBe(context.options.crawlDelay);
	});

	test("a crawl waits once for a robots.txt that keeps failing, and again after it was read", async () => {
		const context = fixture();
		const now = Date.now();
		const read = { type: "allowed", delayKey: parent.domain } as const;
		const failing = (minutes: number) => ({
			...read,
			outage: { retryAt: now + minutes * 60_000 },
		});
		const site = getCrawlUrlIdentity(parent.url);
		const otherPort = getCrawlUrlIdentity("https://example.com:8443/");
		if ("error" in site || "error" in otherPort) throw new Error("Invalid fixture URL");
		const closedMinutes = async (policy: RobotsPolicy, identity = site) => {
			context.robotsService.evaluateIdentity.mockResolvedValueOnce(policy);
			await context.robots.evaluate(identity);
			return (context.hosts.closedUntil(parent.domain) - now) / 60_000;
		};
		expect(await closedMinutes(failing(1))).toBe(1);
		expect(await closedMinutes(failing(2))).toBe(1);
		// A failure without a deadline is still the same outage.
		expect(await closedMinutes({ ...read, outage: {} })).toBe(1);
		expect(await closedMinutes(failing(3))).toBe(1);
		// Every origin has its own robots.txt, even on the same hostname.
		expect(await closedMinutes(failing(4), otherPort)).toBe(4);
		expect(await closedMinutes(failing(5))).toBe(4);
		await closedMinutes(read);
		expect(await closedMinutes(failing(6))).toBe(6);
	});

	test("checking many links against known rules lets timers run in between", async () => {
		const context = fixture({ maxConcurrentRequests: 5 });
		const controller = new AbortController();
		context.robotsService.evaluateIdentity.mockImplementation(async (identity) => {
			// Rules are already cached, so nothing here waits for the network.
			return { type: "disallowed", delayKey: identity.domainBudgetKey };
		});
		setTimeout(() => controller.abort(new Error("force stop")), 0);
		const links = Array.from({ length: 100_000 }, (_, n) => ({ url: `${parent.url}/${n}` }));
		await expect(
			admitDiscoveredLinks(context, parent, parent.url, links, controller.signal),
		).rejects.toThrow("force stop");
		expect(context.robotsService.evaluateIdentity.mock.calls.length).toBeLessThan(links.length);
	});

	test("cancellation during robots lookup leaves no late admission or hostname write", async () => {
		const context = fixture();
		const controller = new AbortController();
		context.robotsService.evaluateIdentity.mockImplementation(async () => {
			controller.abort(new Error("interrupted"));
			return { type: "allowed", delayKey: "example.com", crawlDelayMs: 5000 };
		});
		await expect(
			admitDiscoveredLinks(
				context,
				parent,
				parent.url,
				[{ url: "https://example.com/new" }],
				controller.signal,
			),
		).rejects.toThrow("interrupted");
		expect(context.saved).toEqual([]);
		expect(context.hosts.getDelay("example.com")).toBe(context.options.crawlDelay);
	});
});
