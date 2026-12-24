import { expect, test } from "bun:test";
import type { Locator, Page } from "playwright";
import { crawlComplete, FAST, notification, sharedApp } from "./appFixture.js";
import { openHeldSite, START } from "./heldSite.js";

// What a tab shows of a crawl that goes on without it. See userJourneys for what is real here.
const app = sharedApp();

/** Without a live connection the application asks for news every five seconds. Skips the waiting. */
async function untilNews(page: Page, news: Locator) {
	for (let poll = 0; poll < 80; poll++) {
		if (await news.isVisible()) return;
		await page.clock.fastForward(5_000);
		await Bun.sleep(100);
	}
	throw new Error(`The tab never showed ${news}`);
}

test("a crawl cut off by a crash comes back as interrupted and finishes", async () => {
	await using journey = await openHeldSite(app);
	const { page } = journey;
	await page.clock.install();
	await journey.launch();
	await journey.kill();
	journey.release();
	await journey.restart();

	await untilNews(page, page.getByText("Crawl was interrupted"));
	await page.getByRole("button", { name: "Resume crawl" }).click();
	await crawlComplete(page);
	expect(journey.documents().filter((url) => url === START)).toHaveLength(1);
	await journey.expectEveryPageOnce(page);
});

test("a tab that loses its connection says so and catches up with what it missed", async () => {
	await using journey = await openHeldSite(app);
	const { page, network } = journey;
	await page.clock.install();
	await journey.launch(FAST);

	network.cut();
	await page.getByText("disconnected", { exact: true }).waitFor();
	await page.getByRole("button", { name: "Pause crawl" }).click();
	await notification(page, "Failed to fetch").waitFor();
	await page.getByText("Running", { exact: true }).waitFor();
	// Four pages are saved while the tab hears nothing, and the last three are asked for.
	journey.release(4);
	await journey.untilRequested(9);
	expect(await page.getByRole("img", { name: "1 pages saved" }).count()).toBe(1);

	network.restore();
	await untilNews(page, page.getByRole("img", { name: "5 pages saved" }));
	journey.release();
	await untilNews(page, page.getByText("Crawl complete", { exact: true }));
	journey.expectEveryPageRequestedOnce();
	await journey.expectEveryPageOnce(page);
});

test("two tabs show the same crawl to its end after one of them resumed it", async () => {
	await using journey = await openHeldSite(app);
	const { page: first } = journey;
	await journey.launch(FAST);
	await journey.pause();
	journey.release(5);
	await first.getByText("Crawl is paused").waitFor();

	const second = await journey.newTab();
	await second.getByRole("button", { name: "Saved crawls" }).click();
	await second.getByRole("button", { name: `Resume session for ${START}` }).click();
	await journey.untilRequested(9);

	await first.bringToFront();
	await first.getByRole("button", { name: "Resume crawl" }).click();
	await notification(first, "Crawl is already running").waitFor();
	journey.release();
	for (const tab of [first, second]) {
		await tab.bringToFront();
		await crawlComplete(tab);
		await journey.expectEveryPageOnce(tab);
	}
	journey.expectEveryPageRequestedOnce();
});
