import { expect, mock, test } from "bun:test";
import type { CrawlOptions } from "../../../../shared/contracts/index.js";
import { pdfDocument, pdfPage } from "../../../__tests__/pdfFixture.js";
import {
	createCrawlOptionsFixture,
	queueItem,
	silentLogger,
	unanswered,
} from "../../../__tests__/runtimeFixture.js";
import { OutboundPolicyError } from "../../../outbound/HttpClient.js";
import type { RobotsPolicyEvaluator } from "../CrawlAdmissionPolicy.js";
import { CrawlQueue, type QueueItem } from "../CrawlQueue.js";
import { CrawlState } from "../CrawlState.js";
import { HostSchedule } from "../HostSchedule.js";
import { PagePipeline, type PagePipelineDependencies } from "../PagePipeline.js";
import { fetchedHtml } from "./fetchFixture.js";

// What becomes of a page whose transport does something that no static site can make it do. What a
// site answers is tested in server/__tests__ with whole crawls.
type Fetch = PagePipelineDependencies["fetchService"]["fetch"];

const START = "https://example.com/start";
const article = () => fetchedHtml(`<main>${"An article that stays. ".repeat(20)}</main>`);

/** Processes the page at START, which `fetch` acquires, as the first job of a crawl. */
function processPage(
	fetch: Fetch,
	{
		options: overrides,
		retries = 0,
		signal,
		...services
	}: {
		options?: Partial<CrawlOptions>;
		retries?: number;
		signal?: AbortSignal;
		itemTimeoutMs?: number;
		robotsService?: RobotsPolicyEvaluator;
	} = {},
) {
	const options = createCrawlOptionsFixture({ target: START, retryLimit: 2, ...overrides });
	const state = new CrawlState(options);
	const hosts = new HostSchedule(0);
	const rescheduled: QueueItem[] = [];
	const queue = new CrawlQueue(options, state, hosts, {
		enqueue() {},
		shortenPath() {},
		reschedule: (item) => rescheduled.push(item),
		clear() {},
	});
	queue.restore([queueItem(START, { retries })]);
	const { item } = queue.nextReady();
	if (!item) throw new Error("The page is not ready");
	const log: unknown[][] = [];
	const pipeline = new PagePipeline({
		options,
		state,
		hosts,
		queue,
		fetchService: { fetch },
		robotsService: { evaluateIdentity: async () => ({ type: "allowed" }) },
		eventSink: { log: (...entry) => log.push(entry) },
		logger: silentLogger,
		localSeedUrl: null,
		...services,
	});
	return { result: pipeline.process(item, signal), state, rescheduled, log };
}

test("a page that runs out of time is tried again once its transport has let go", async () => {
	const released = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const { result, rescheduled, log } = processPage(
		(_url, _navigation, signal) =>
			unanswered({ signal }).then(article, async (error) => {
				cancelled.resolve();
				await released.promise;
				throw error;
			}),
		{ itemTimeoutMs: 5, retries: 1 },
	);
	await cancelled.promise;
	expect(rescheduled).toEqual([]);
	released.resolve();
	expect(await result).toEqual({ outcome: "rescheduled" });
	expect(rescheduled).toMatchObject([{ url: START, retries: 2 }]);
	expect(log).toEqual([[`[Crawler] Processing timeout: ${START} — retrying in 2s`]]);
});

test("a page that runs out of time for the last time fails where it had got to", async () => {
	const { result, log } = processPage(
		async (url, navigation, signal) => {
			await navigation.authorize(url);
			navigation.onRedirect("https://slow.example/");
			await navigation.authorize("https://slow.example/");
			return unanswered({ signal }).then(article);
		},
		{ itemTimeoutMs: 5, options: { retryLimit: 0, followExternalLinks: true } },
	);
	const reason = `[Crawler] Processing timeout terminal failure: ${START}`;
	expect(await result).toMatchObject({
		outcome: "failure",
		reason,
		chargedDomain: "slow.example",
		redirectUrl: "https://slow.example/",
		statusCode: null,
	});
	expect(log).toEqual([[reason, "error"]]);
});

test("a page that was already fetched is kept when its script still wants to go elsewhere", async () => {
	const robots = Promise.withResolvers<void>();
	let late: Promise<unknown> | undefined;
	const { result } = processPage(
		async (url, navigation) => {
			await navigation.authorize(url);
			late = Promise.resolve(navigation.authorize("https://example.com/login"));
			late.catch(() => {});
			setImmediate(robots.resolve);
			return article();
		},
		{
			options: { respectRobots: true },
			robotsService: {
				evaluateIdentity: async ({ canonicalUrl }) => {
					if (canonicalUrl === START) return { type: "allowed" };
					await robots.promise;
					return { type: "disallowed" };
				},
			},
		},
	);
	expect(await result).toMatchObject({ outcome: "success", statusCode: 200 });
	await expect(late).rejects.toThrow();
});

test("a page that may not leave its document is still saved", async () => {
	const refusals: unknown[] = [];
	const { result } = processPage(async (url, navigation, signal) => {
		await navigation.authorize(url, signal);
		try {
			await navigation.leave().authorize("https://other.example/", signal);
		} catch (error) {
			refusals.push(error);
		}
		signal?.throwIfAborted();
		return article();
	});
	expect(await result).toMatchObject({
		outcome: "success",
		redirectUrl: null,
		chargedDomain: "example.com",
	});
	expect(refusals).toEqual([expect.any(OutboundPolicyError)]);
});

test.each([
	[
		"arrives there",
		true,
		{ chargedDomain: "files.example", redirectUrl: "https://files.example/setup" },
	],
	["stays where it is", false, { chargedDomain: "example.com", redirectUrl: null }],
] as const)(
	"a page that leaves for another host and %s is charged there",
	async (_, arrives, charged) => {
		const { result } = processPage(
			async (url, navigation, signal) => {
				await navigation.authorize(url, signal);
				const departure = navigation.leave();
				await departure.authorize("https://example.com/download", signal);
				departure.onRedirect("https://files.example/setup");
				await departure.authorize("https://files.example/setup", signal);
				if (arrives) departure.onArrival();
				return { type: "unsupported", statusCode: 200, contentType: "application/zip" };
			},
			{ options: { followExternalLinks: true } },
		);
		expect(await result).toMatchObject(charged);
	},
);

test("a page that tries to leave keeps the place of the document it shows", async () => {
	const { result, state } = processPage(
		async (url, navigation, signal) => {
			await navigation.authorize(url, signal);
			navigation.onRedirect("https://shown.example/");
			await navigation.authorize("https://shown.example/", signal);
			await navigation.leave().authorize("https://files.example/setup", signal);
			// Another page that took the place now would leave none when this one is saved.
			expect(state.canAdmit("https://shown.example/other", "shown.example")).toBe(false);
			return article();
		},
		{ options: { followExternalLinks: true, maxPagesPerDomain: 1 } },
	);
	expect(await result).toMatchObject({ outcome: "success", chargedDomain: "shown.example" });
	expect(state.canAdmit("https://files.example/other", "files.example")).toBe(true);
});

/** A PDF as the fetch service hands it on, with what gives its place in memory back. */
const fetchedPdf = (bytes: Uint8Array, release: () => void) =>
	fetchedHtml("", {
		document: { kind: "pdf", bytes, release },
		contentType: "application/pdf",
		contentLength: bytes.length,
	});

test.each([
	["a readable PDF", pdfDocument([pdfPage("Concert")]), { outcome: "success" }],
	["a scanned PDF without text", pdfDocument([pdfPage("")]), { outcome: "success" }],
	[
		"a broken PDF",
		Buffer.from("not a pdf"),
		{ outcome: "failure", reason: "Content processing failed" },
	],
])("%s holds its place in memory until it is read", async (_, bytes, expected) => {
	const release = mock(() => {});
	const { result } = processPage(async () => fetchedPdf(bytes, release));
	await new Promise(setImmediate);
	expect(release).not.toHaveBeenCalled();
	expect(await result).toMatchObject(expected);
	expect(release).toHaveBeenCalledTimes(1);
});

test("a PDF that arrives as the crawl ends gives its place in memory back unread", async () => {
	const crawl = new AbortController();
	const release = mock(() => {});
	const { result } = processPage(
		async () => {
			crawl.abort(new Error("Force stop requested"));
			return fetchedPdf(Buffer.from("unused"), release);
		},
		{ signal: crawl.signal },
	);
	await expect(result).rejects.toThrow("Force stop requested");
	expect(release).toHaveBeenCalledTimes(1);
});
