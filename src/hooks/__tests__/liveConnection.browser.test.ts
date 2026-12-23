import { expect, test } from "bun:test";
import type { Page } from "playwright";
import {
	crawlOptions,
	link,
	settled,
	page as sitePage,
} from "../../../server/__tests__/crawlFixture.js";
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

test("a crawl that disappears from the server ends in its tab", async () => {
	const answer = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await answer.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, { eventStream, manager, storage }) => {
		try {
			const id = await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'connected' && c.runPhase === 'running'");
			await page.clock.install();
			// The tab goes offline. The run ends meanwhile and makes room for another one.
			await page.context().setOffline(true);
			eventStream.closeCrawl(id);
			await page.waitForFunction("c.connectionState === 'disconnected' && toasts.length === 1");
			answer.resolve();
			await settled(storage, id, "completed");
			expect(manager.delete(id)).toEqual({ type: "deleted" });
			await page.context().setOffline(false);
			const reads: number[] = [];
			page.on("response", (response) => {
				if (response.url().endsWith("/snapshot")) reads.push(response.status());
			});

			await page.clock.runFor(5_000);
			await page.waitForFunction("!c.isCrawling && c.canStart");
			expect(await page.evaluate("[c.activeCrawlId, c.runPhase, c.stopReason]")).toEqual([
				id,
				"stopped",
				"Crawl not found",
			]);
			// The answer is final, so nothing asks again.
			await page.clock.runFor(30_000);
			expect(reads).toEqual([404]);
		} finally {
			answer.resolve();
		}
	});
});
