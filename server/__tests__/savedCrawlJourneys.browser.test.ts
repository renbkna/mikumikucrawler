import { expect, test } from "bun:test";
import {
	crawlComplete,
	exportedUrls,
	FAST,
	mapNode,
	notification,
	sharedApp,
	totals,
} from "./appFixture.js";
import { openHeldSite, START } from "./heldSite.js";

// What a user finds again after pausing, stopping or deleting. See userJourneys for what is real here.
const app = sharedApp();

test("a paused crawl survives a closed tab and finishes without asking for a page twice", async () => {
	await using journey = await openHeldSite(app);
	const { page } = journey;
	await journey.launch();
	await journey.pause();
	journey.release();
	await page.getByText("Crawl is paused").waitFor();
	expect(journey.documents()).toHaveLength(6);

	await page.close();
	const later = await journey.newTab();
	await later.getByRole("button", { name: "Saved crawls" }).click();
	await later.getByRole("button", { name: `Resume session for ${START}` }).click();
	await crawlComplete(later);
	journey.expectEveryPageRequestedOnce();
	await journey.expectEveryPageOnce(later);
});

test("force stop gives up the open requests and the queue but keeps what is saved", async () => {
	await using journey = await openHeldSite(app);
	const { page } = journey;
	await journey.launch(FAST);
	await page.getByRole("button", { name: "Force stop" }).click();
	const question = page.getByRole("dialog", { name: "Force stop?" });
	await question.getByText("clear its pending queue").waitFor();
	await question.getByRole("button", { name: "Force Stop" }).click();
	await page.getByText("Crawl was stopped").waitFor();
	await journey.untilRequestsGivenUp();
	expect(journey.documents()).toHaveLength(6);

	await page.getByRole("button", { name: "Saved crawls" }).click();
	await page.getByText("No resumable crawls found.").waitFor();
	await page.getByRole("button", { name: "Close dialog" }).click();
	expect(await exportedUrls(page)).toEqual([START]);
});

test("a deleted crawl is gone, also for a tab that still shows it", async () => {
	await using journey = await openHeldSite(app);
	const { page: first } = journey;
	await journey.launch(FAST);
	await journey.pause();
	journey.release();
	await first.getByText("Crawl is paused").waitFor();

	const second = await journey.newTab();
	await second.getByRole("button", { name: "Saved crawls" }).click();
	const remove = second.getByRole("button", { name: `Delete session for ${START}` });
	const question = second.getByRole("dialog", { name: "Delete saved crawl?" });
	await remove.click();
	await question.getByRole("button", { name: "Cancel" }).click();
	await remove.click();
	await question.getByRole("button", { name: "Delete" }).click();
	await second.getByText("No resumable crawls found.").waitFor();

	await first.bringToFront();
	await first.getByRole("button", { name: "Resume crawl" }).click();
	await notification(first, "Crawl not found").waitFor();
	await first.getByText("Crawl was stopped").waitFor();
	expect(await first.getByRole("button", { name: "Resume crawl" }).count()).toBe(0);
	expect(await first.getByRole("button", { name: /^Export/ }).isDisabled()).toBe(true);
	// The server has nothing left to read, search or export. What the tab has already shown stays.
	expect(await mapNode(first, START).count()).toBe(1);
	expect(await totals(first)).toBe("6 saved 0 failed 0 skipped");
});
