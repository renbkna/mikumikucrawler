import { expect, mock, spyOn, test } from "bun:test";
import { type Browser, chromium } from "playwright";
import { page } from "../../__tests__/crawlFixture.js";
import { openVirtualSite, startCrawl } from "../../__tests__/virtualCrawl.js";
import * as browserConfig from "../../config/browser.js";
import * as contentProcessor from "../../processors/ContentProcessor.js";

/** Decides how Chromium starts, whether this machine has one or not. */
function replaceChromium(launch: () => Promise<Browser>) {
	const executable = spyOn(browserConfig, "resolveChromiumExecutable").mockReturnValue({
		source: "playwright",
	});
	const launched = spyOn(chromium, "launch").mockImplementation(launch);
	return {
		launched,
		[Symbol.dispose]() {
			executable.mockRestore();
			launched.mockRestore();
		},
	};
}

/** Opens empty pages that can do nothing, so that a crawl reads its pages without them. */
function idleBrowser(close: () => Promise<void>) {
	const context = { newPage: async () => ({}), close: async () => {} };
	return { isConnected: () => true, newContext: async () => context, close } as unknown as Browser;
}

const site = { "/": () => page("Home", "text") };
const options = { dynamic: true, respectRobots: false };

test.serial("a crawl says that Chromium did not start and reads its pages without it", async () => {
	using _chromium = replaceChromium(() => Promise.reject(new Error("no display")));
	await using crawl = startCrawl(site, options);
	expect(await crawl.finish()).toMatchObject({
		status: "completed",
		counters: { successCount: 1 },
	});
	expect(crawl.events.slice(0, 2)).toMatchObject([
		{
			type: "crawl.log",
			payload: {
				level: "warn",
				message: "Falling back to static crawling: dynamic renderer failed to start",
			},
		},
		{ type: "crawl.started", payload: { dynamicRendering: false } },
	]);
});

test.serial.each([
	["force stop", "stopped", "Force stop requested"],
	["shutdown", "interrupted", "Process shutdown"],
] as const)("a %s does not wait until Chromium has started", async (action, status, stopReason) => {
	const starting = Promise.withResolvers<Browser>();
	using chromium = replaceChromium(() => starting.promise);
	await using crawl = startCrawl(site, options);
	const { manager, id } = crawl;
	await crawl.advanceTo(1000);
	expect(chromium.launched).toHaveBeenCalledTimes(1);

	const ending = action === "shutdown" ? manager.shutdownAll() : manager.stop(id, "force");
	if (action === "force stop") expect(manager.get(id)?.status).toBe("stopping");
	await ending;
	expect(crawl.elapsed()).toBe(1000);
	expect(manager.get(id)).toMatchObject({ status, stopReason });
	// A crawl that never began is not announced as started.
	expect(crawl.events.map(({ type }) => type)).toEqual(
		status === "stopped" ? ["crawl.stopped"] : [],
	);
	expect(crawl.pending()).toHaveLength(status === "stopped" ? 0 : 1);
	expect(crawl.requests).toEqual([]);
	starting.reject(new Error("closed"));
});

// docs/configuration.md: active crawls share a Chromium process.
test.serial("crawls that begin together start one Chromium", async () => {
	const starting = Promise.withResolvers<Browser>();
	using chromium = replaceChromium(() => starting.promise);
	await using crawls = openVirtualSite(site);
	const { start } = crawls.startServer();
	start(options);
	start(options);
	await crawls.advanceTo(1000);
	expect(chromium.launched).toHaveBeenCalledTimes(1);
	starting.reject(new Error("no display"));
});

// docs/configuration.md: the browser closes after the last dynamic crawl.
test.serial.each(["completed", "failed"] as const)(
	"Chromium ends with the crawl when it has %s",
	async (status) => {
		const close = mock(async () => {});
		using _chromium = replaceChromium(async () => idleBrowser(close));
		using processing = spyOn(contentProcessor, "processContent");
		if (status === "failed") processing.mockRejectedValue(new Error("defect"));
		await using crawl = startCrawl(site, options);
		expect(await crawl.finish()).toMatchObject({ status });
		expect(close).toHaveBeenCalledTimes(1);
	},
);

// The crawl has not ended until Chromium is gone, so it still takes a request to end otherwise.
test.serial.each([
	["a pause", "running", "paused", "Pause requested"],
	["a force stop", "running", "stopped", "Force stop requested"],
	["a shutdown", "running", "interrupted", "Process shutdown"],
	["a force stop", "pausing", "stopped", "Force stop requested"],
	["a shutdown", "pausing", "interrupted", "Process shutdown"],
] as const)(
	"%s that arrives while the browser of a %s crawl closes decides how the crawl ends",
	async (_, before, status, stopReason) => {
		const closed = Promise.withResolvers<void>();
		const close = mock(() => closed.promise);
		using _chromium = replaceChromium(async () => idleBrowser(close));
		await using crawl = startCrawl(site, options);
		const { manager, id } = crawl;
		if (before === "pausing") void manager.stop(id, "pause");
		await crawl.advanceTo(1000);
		const closing = { calls: close.mock.calls.length, status: manager.get(id)?.status };
		const request = {
			paused: () => manager.stop(id, "pause"),
			stopped: () => manager.stop(id, "force"),
			interrupted: () => manager.shutdownAll(),
		};
		const answered = request[status]();
		closed.resolve();
		await answered;
		expect(closing).toEqual({ calls: 1, status: before });
		expect(manager.get(id)).toMatchObject({ status, stopReason });
	},
);

test.serial("a crawl that is cut off as it begins does not start Chromium", async () => {
	using chromium = replaceChromium(() => Promise.reject(new Error("not expected")));
	await using crawl = startCrawl(site, options);
	await crawl.manager.shutdownAll();
	expect(chromium.launched).not.toHaveBeenCalled();
	expect(crawl.manager.get(crawl.id)?.status).toBe("interrupted");
});

test.serial("a resumed crawl without anything left to do does not start Chromium", async () => {
	using chromium = replaceChromium(() => Promise.reject(new Error("no display")));
	await using crawl = startCrawl(site, options);
	const { manager, id, events } = crawl;
	const unsubscribe = crawl.eventStream.subscribe(id, ({ type, payload }) => {
		if (type === "crawl.progress" && payload.result) void manager.stop(id, "pause");
	});
	expect(await crawl.finish()).toMatchObject({ status: "paused" });
	unsubscribe();
	expect(crawl.pending()).toEqual([]);

	chromium.launched.mockClear();
	events.length = 0;
	manager.resume(id);
	expect(await crawl.finish()).toMatchObject({ status: "completed" });
	expect(chromium.launched).not.toHaveBeenCalled();
	// Nothing went wrong, so the monitor may not say that pages are read without JavaScript.
	expect(events[0]).toMatchObject({ type: "crawl.started", payload: { dynamicRendering: true } });
	expect(crawl.requests).toHaveLength(1);
});
