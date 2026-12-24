import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { launchCrawl, withMonitor } from "../../__tests__/monitorFixture";

// Another tab deletes the shown crawl, or the server makes room. Any answer can be the first to say so.

const read = (page: Page) => page.getByRole("button", { name: "Page /next" }).click();
const search = (page: Page) => page.getByLabel("Search stored page content").fill("Miku");

test.each([
	["page to read", read],
	["search", search],
])("a %s that finds the crawl deleted takes back what the crawl still offered", async (_, ask) => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		// A pinned inspector reads no other page by itself.
		await page.getByRole("button", { name: "Following" }).click();
		await page.evaluate("addPage('next')");
		await page.getByRole("button", { name: /^Pages/ }).click();
		await page.getByRole("button", { name: "Pause crawl" }).click();
		const resume = page.getByRole("button", { name: "Resume crawl" });
		await resume.waitFor();
		const saved = page.getByRole("button", { name: "Saved crawls" });
		await saved.getByText("1", { exact: true }).waitFor();

		await page.evaluate("server.crawl=null;server.saved=[]");
		await ask(page);
		await page.getByText("Crawl not found").first().waitFor();
		await page.getByText("Crawl was stopped").waitFor();
		expect(await resume.count()).toBe(0);
		expect(await page.getByRole("button", { name: /^Export/ }).isDisabled()).toBe(true);
		expect(await saved.innerText()).toBe("Saved crawls");
	});
});
