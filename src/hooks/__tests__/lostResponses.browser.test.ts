import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { crawlOptions, page as sitePage } from "../../../server/__tests__/crawlFixture.js";
import { withServedController } from "./controllerFixture.js";

/** Delivers the next matching request to the server and drops the connection before the answer. */
async function loseNextResponse(page: Page, path: string) {
	await page.route(
		path,
		async (route) => {
			await route.fetch();
			await route.abort("connectionreset");
		},
		{ times: 1 },
	);
}

const errors = "toasts.filter(({ type }) => type === 'error')";

test("a resumed crawl is shown running when only the answer was lost", async () => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, { manager, storage }) => {
		const id = crypto.randomUUID();
		storage.repos.crawlRuns.createRun(id, crawlOptions());
		storage.repos.crawlRuns.transition(id, "paused", { stopReason: "Pause requested" });
		await loseNextResponse(page, "**/resume");
		try {
			const resumed = await page.evaluate(`c.resumeCrawl(${JSON.stringify(id)})`);

			expect(manager.hasLiveRuntime(id)).toBe(true);
			expect(resumed).toBe(true);
			await page.waitForFunction("c.runPhase === 'running' && c.canPause");
			expect(await page.evaluate(`[c.activeCrawlId, c.resumableSessionsError, ${errors}]`)).toEqual(
				[id, null, []],
			);
		} finally {
			finish.resolve();
		}
	});
});

test("retrying a launch that never got an answer cannot start a second crawl", async () => {
	const routes = { "/": () => sitePage("Home", "Saved page") };
	await withServedController(routes, async (page, { storage }) => {
		await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
		await page.waitForFunction("c.target !== ''");
		// The first attempt is dropped on its way: the server may still receive it later.
		const attempts: string[] = [];
		page.on("request", (request) => {
			if (request.method() === "POST") attempts.push(request.postDataJSON().id);
		});
		await page.route("**/api/crawls", (route) => route.abort("connectionreset"), { times: 1 });
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		expect(await page.evaluate(`${errors}.length`)).toBe(1);

		expect(await page.evaluate("c.startCrawl()")).toBe("started");
		await page.waitForFunction("c.runPhase === 'completed'");
		expect(attempts).toHaveLength(2);
		expect(new Set(attempts).size).toBe(1);
		expect(storage.repos.crawlRuns.list({ limit: 10 }).map(({ id }) => id)).toEqual([
			attempts[0] as string,
		]);
	});
});
