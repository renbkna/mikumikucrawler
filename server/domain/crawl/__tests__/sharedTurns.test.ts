import { afterEach, beforeEach, expect, mock, test, vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import type { Browser, Page } from "playwright";
import {
	createCrawlOptionsFixture,
	queueItem,
	silentLogger,
} from "../../../__tests__/runtimeFixture.js";
import { config } from "../../../config/env.js";
import { WorkPermitPool } from "../../../utils/WorkPermitPool.js";
import { CrawlState } from "../CrawlState.js";
import { DynamicRenderer } from "../DynamicRenderer.js";
import { FetchService } from "../FetchService.js";
import { HostSchedule } from "../HostSchedule.js";
import { PagePipeline } from "../PagePipeline.js";
import { BrowserHost } from "../rendering/BrowserHost.js";
import type { DocumentRenderer } from "../rendering/contracts.js";

// constants.ts limits "one static document request and body read" to 10 s, a render to 48 s and
// a page to 180 s. Waiting until other pages are done with something is none of these.
const LONG_WAIT_MS = 600_000;

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

/** Lets the page get as far as it can, then lets the others take their time. */
async function waitForOthers(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await eventLoopTurn();
	vi.advanceTimersByTime(LONG_WAIT_MS);
	for (let turn = 0; turn < 10; turn++) await eventLoopTurn();
}

function crawlPage(services: {
	dynamicRenderer: DocumentRenderer;
	acquirePdfWork?: WorkPermitPool["acquire"];
	answer: () => Response;
}) {
	const { answer, ...deps } = services;
	const options = createCrawlOptionsFixture();
	const state = new CrawlState(options);
	const item = queueItem("https://example.com/");
	state.recordAdmission(item.url, item.domain);
	const requested = mock(() => {});
	const tryScheduleRetry = mock(() => true);
	const postpone = mock(() => {});
	const pipeline = new PagePipeline({
		options,
		state,
		hosts: new HostSchedule(0),
		queue: {
			depthOf: () => 0,
			enqueueNormalized: () => true,
			isShorterPath: () => false,
			shortenPath: () => {},
			tryScheduleRetry,
			postpone,
		},
		robotsService: {
			evaluateIdentity: async () => ({ type: "allowed" }),
		},
		eventSink: { log: () => {} },
		localSeedUrl: null,
		logger: silentLogger,
		fetchService: new FetchService({
			acquirePdfWork: new WorkPermitPool(1).acquire,
			...deps,
			logger: silentLogger,
			httpClient: {
				fetch: async ({ url, signal, authorize }) => {
					await authorize?.(url, signal);
					requested();
					return answer();
				},
			},
		}),
	});
	return { result: pipeline.process(item), state, requested, tryScheduleRetry, postpone };
}

const noRenderer: DocumentRenderer = {
	isEnabled: () => false,
	render: async () => ({ type: "staticFallback", reason: "renderer-unavailable" }),
};

test.serial("a PDF that waits for other PDFs is still read afterwards", async () => {
	const pool = new WorkPermitPool(1);
	const releaseOther = await pool.acquire();
	const { result, requested, tryScheduleRetry } = crawlPage({
		dynamicRenderer: noRenderer,
		acquirePdfWork: pool.acquire,
		answer: pdf,
	});
	await waitForOthers();
	expect(requested).toHaveBeenCalledTimes(1);
	releaseOther();
	// The body arrived and was handed to the PDF reader, which has its own opinion about it.
	expect(await result).toMatchObject({ statusCode: 200, reason: "Content processing failed" });
	expect(tryScheduleRetry).not.toHaveBeenCalled();
});

const pdf = () =>
	new Response("not really a PDF", { headers: { "content-type": "application/pdf" } });

test.serial("a pause does not wait until other PDFs were read", async () => {
	const pool = new WorkPermitPool(1);
	await pool.acquire();
	const { result, state, postpone, tryScheduleRetry } = crawlPage({
		dynamicRenderer: noRenderer,
		acquirePdfWork: pool.acquire,
		answer: pdf,
	});
	await waitForOthers();
	state.requestStop({ intent: "pause", reason: "Pause requested" });
	expect(await result).toEqual({ outcome: "rescheduled" });
	expect(postpone).toHaveBeenCalledTimes(1);
	expect(tryScheduleRetry).not.toHaveBeenCalled();
});

test.serial("a PDF that arrives during a pause is read when nobody is in front of it", async () => {
	const { result, state, postpone } = crawlPage({
		dynamicRenderer: noRenderer,
		acquirePdfWork: new WorkPermitPool(1).acquire,
		answer: () => {
			state.requestStop({ intent: "pause", reason: "Pause requested" });
			return pdf();
		},
	});
	expect(await result).toMatchObject({ statusCode: 200, reason: "Content processing failed" });
	expect(postpone).not.toHaveBeenCalled();
});

/** A renderer whose shared browser has no page left until `release` is called. */
async function busyRenderer() {
	const warmUp = { newPage: async () => ({}), close: async () => {} };
	const newContext = mock(async (): Promise<unknown> => warmUp);
	const browser = { newContext, isConnected: () => true, close: async () => {} };
	const host = new BrowserHost(
		silentLogger,
		async () => browser as unknown as Browser,
		() => 0,
	);
	const renderer = new DynamicRenderer({
		enabled: true,
		logger: silentLogger,
		httpClient: { fetch: async () => new Response() },
		host,
	});
	await renderer.initialize();
	newContext.mockClear();
	newContext.mockRejectedValue(new Error("no context in this test"));
	const others = Promise.withResolvers<void>();
	const rendering = Array.from({ length: config.browser.pageLimit }, () =>
		host.withPage(
			undefined,
			async () => ({}) as Page,
			() => others.promise,
		),
	);
	return {
		renderer,
		newContext,
		async release() {
			others.resolve();
			await Promise.all(rendering);
		},
		async [Symbol.asyncDispose]() {
			others.resolve();
			await renderer.close();
		},
	};
}

test.serial("a page that waits for a browser page is still rendered afterwards", async () => {
	await using busy = await busyRenderer();
	const { result, tryScheduleRetry } = crawlPage({
		dynamicRenderer: busy.renderer,
		answer: () => Response.json({ rendered: false }),
	});
	await waitForOthers();
	expect(busy.newContext).not.toHaveBeenCalled();
	await busy.release();
	// The browser of this test opens no page, so the document arrives without rendering.
	expect(await result).toMatchObject({ outcome: "success", statusCode: 200 });
	expect(busy.newContext).toHaveBeenCalled();
	expect(tryScheduleRetry).not.toHaveBeenCalled();
});

test.serial("a pause does not wait until other pages leave the browser", async () => {
	await using busy = await busyRenderer();
	const { result, state, requested, tryScheduleRetry, postpone } = crawlPage({
		dynamicRenderer: busy.renderer,
		answer: () => Response.json({ rendered: false }),
	});
	await waitForOthers();
	state.requestStop({ intent: "pause", reason: "Pause requested" });
	expect(await result).toEqual({ outcome: "rescheduled" });
	expect(postpone).toHaveBeenCalledTimes(1);
	expect(tryScheduleRetry).not.toHaveBeenCalled();
	expect(requested).not.toHaveBeenCalled();
});
