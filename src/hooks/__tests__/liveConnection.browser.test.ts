import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { crawlOptions, link, page as sitePage } from "../../../server/__tests__/crawlFixture.js";
import { withServedController } from "./controllerFixture.js";

async function startCrawl(page: Page): Promise<string> {
	await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
	await page.waitForFunction("c.target !== ''");
	expect(await page.evaluate("c.startCrawl()")).toBe("started");
	return page.evaluate("c.activeCrawlId");
}

test("a stream refused while the server is full goes live once there is room", async () => {
	const next = Promise.withResolvers<void>();
	const routes = {
		"/": () => sitePage("Home", link("/next")),
		"/next": async () => {
			await next.promise;
			return sitePage("Next", link("/last"));
		},
		"/last": () => sitePage("Last", "Third page"),
	};
	await withServedController(routes, async (page, { eventStream }) => {
		try {
			// Four other tabs of this browser already follow crawls.
			const tabs = Array.from({ length: 4 }, (_, tab) =>
				eventStream.subscribe(`tab-${tab}`, () => {}, undefined, "127.0.0.1"),
			);
			await page.clock.install();
			await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'disconnected'");
			for (const close of tabs) close();
			await page.clock.runFor(15_000);
			await page.waitForFunction("c.connectionState === 'connected'");

			// Activity lines reach the page only through the stream.
			next.resolve();
			await page.waitForFunction(
				"c.runPhase === 'completed' && c.logs.some(({ message }) => message.includes('/last'))",
			);
		} finally {
			next.resolve();
		}
	});
});
