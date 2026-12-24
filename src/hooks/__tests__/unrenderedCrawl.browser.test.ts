import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import type { Page } from "playwright";
import {
	crawlOptions,
	link,
	settled,
	page as sitePage,
} from "../../../server/__tests__/crawlFixture.js";
import { BrowserHost } from "../../../server/domain/crawl/rendering/BrowserHost.js";
import { withServedController } from "./controllerFixture.js";

// A server without Chromium, or without the memory for it, fetches a crawl that asked for rendering
// without it. Whichever way a tab gets to such a crawl, it says so once.

const launch = spyOn(BrowserHost.prototype, "connect");
afterEach(() => launch.mockReset());
afterAll(() => launch.mockRestore());

const refuse = () => launch.mockRejectedValue(new Error("No Chromium executable found"));
const notices = "toasts.filter(({ message }) => message.includes('JavaScript'))";
const notice = {
	type: "warning",
	message: "Tip: Try disabling JavaScript crawling in settings for better performance",
};
const options = crawlOptions({ dynamic: true, respectRobots: false });

async function start(page: Page): Promise<string> {
	await page.evaluate(`c.setCrawlOptions(${JSON.stringify(options)})`);
	await page.waitForFunction("c.target !== ''");
	expect(await page.evaluate("c.startCrawl()")).toBe("started");
	return page.evaluate("c.activeCrawlId");
}

/** A site whose first page answers with `body` after `finish`. */
function heldSite(body = "Saved page") {
	const { promise, resolve: finish } = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await promise;
			return sitePage("Home", body);
		},
		"/next": () => sitePage("Next", "Second page"),
	};
	return { finish, routes };
}

test.each(["running", "completed"] as const)(
	"a tab whose stream opens when its crawl is already %s learns that it is not rendered",
	async (status) => {
		refuse();
		const { finish, routes } = heldSite();
		await withServedController(routes, async (page, { storage }) => {
			try {
				const reached = Promise.withResolvers<void>();
				await page.route("**/events", async (route) => {
					await reached.promise;
					await route.continue();
				});
				const id = await start(page);
				if (status === "completed") finish();
				await settled(storage, id, status);
				reached.resolve();
				await page.waitForFunction(`${notices}.length > 0`);
				finish();
				await page.waitForFunction("c.runPhase === 'completed' && c.storedPageCount === 1");
				expect(await page.evaluate(notices)).toEqual([notice]);
			} finally {
				finish();
			}
		});
	},
);

test("a tab that already follows its crawl learns it when the browser fails to start", async () => {
	const refusal = Promise.withResolvers<never>();
	launch.mockReturnValue(refusal.promise);
	await withServedController({ "/": () => sitePage("Home", "Saved page") }, async (page) => {
		await start(page);
		await page.waitForFunction("c.connectionState === 'connected' && c.runPhase === 'starting'");
		expect(await page.evaluate(notices)).toEqual([]);
		refusal.reject(new Error("Chromium did not start"));
		await page.waitForFunction("c.runPhase === 'completed'");
		expect(await page.evaluate(notices)).toEqual([notice]);
	});
});

test("a launch and a resume that lost their answers are told about it, each once", async () => {
	refuse();
	// The second page is left for the resumed run, which would not need a browser without it.
	const { finish, routes } = heldSite(link("/next"));
	await withServedController(routes, async (page, { manager, storage }) => {
		try {
			for (const path of ["**/api/crawls", "**/resume"])
				await page.route(
					path,
					async (route) => {
						await route.fetch();
						await route.abort("connectionreset");
					},
					{ times: 1 },
				);
			const id = await start(page);
			await page.waitForFunction("c.connectionState === 'connected'");
			expect(await page.evaluate(notices)).toEqual([notice]);

			const paused = manager.stop(id);
			finish();
			await paused;
			await page.waitForFunction("!c.isCrawling");
			expect(await page.evaluate(notices)).toEqual([notice]);
			expect(storage.repos.crawlRuns.getById(id)?.status).toBe("paused");
			expect(await page.evaluate(`c.resumeCrawl(${JSON.stringify(id)})`)).toMatchObject({
				ok: true,
			});
			await page.waitForFunction("c.runPhase === 'completed'");
			await page.waitForFunction(`${notices}.length === 2`);
			expect(await page.evaluate(notices)).toEqual([notice, notice]);
		} finally {
			finish();
		}
	});
});
