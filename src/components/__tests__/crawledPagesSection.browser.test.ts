import { expect, test } from "bun:test";
import { CRAWL_OPTION_BOUNDS } from "../../../shared/crawl.js";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { CrawledPagesSection } from ${JSON.stringify(new URL("../CrawledPagesSection.tsx", import.meta.url).pathname)};
const root = createRoot(document.getElementById("root"));
// Drawing a row reads the title of its page or the reason of its issue. React's development build
// compares every enumerable property, which is no drawing.
window.drawn = 0;
const counted = (item, key) => {
	const value = item[key];
	return Object.defineProperty(item, key, { enumerable: false, get() { window.drawn++; return value; } });
};
let crawledPages = [];
let results = [];
let logs = [];
const clearLogs = () => {};
const onSearchChange = () => {};
const searchResults = [];
const show = () => root.render(React.createElement(CrawledPagesSection, {
	target: "https://example.com/", results, crawlId: "crawl", finished: false, logs, clearLogs,
	crawledPages, searchResults, searchQuery: "", searchResultCount: 0, isSearching: false,
	searchError: null, onSearchChange,
}));
window.save = () => {
	const id = crawledPages.length + 1;
	const url = "https://example.com/" + id;
	crawledPages = [counted({ id, url, title: "Page " + id, details: {} }, "title"), ...crawledPages];
	show();
};
window.fail = () => {
	const url = "https://example.com/broken/" + results.length;
	results = [...results, counted({ url, parentUrl: null, depth: 1, outcome: "failure", statusCode: 404,
		redirectUrl: null, responseMs: 1, effectiveUrl: url, reason: "Not found", retries: 0, linksFound: 0 }, "reason")];
	show();
};
window.log = (message) => {
	logs = [{ id: logs.length + 1, level: "error", message }, ...logs];
	show();
};
show();
`;
const contents = `
export async function getPageContent() { return { ok: true, data: { content: null, effectiveUrl: "https://example.com/" } }; }
`;
const probe = {
	entry,
	resolveDir: new URL("..", import.meta.url).pathname,
	replacements: [{ filter: /\/src\/api\/pages\.ts$/, contents }],
	ready: "!!document.querySelector('.library')",
};

test("Pages lists every page of the largest crawl and nothing else", async () => {
	await withBrowserProbe(probe, async (page) => {
		const { max } = CRAWL_OPTION_BOUNDS.maxPages;
		await page.evaluate(`for (let i = 0; i < ${max}; i++) save()`);
		await page.getByRole("button", { name: `Pages ${max}` }).click();
		const list = page.locator(".page-list");
		await list
			.getByRole("button")
			.nth(max - 1)
			.waitFor();
		expect(await list.locator("> :not(button)").allTextContents()).toEqual([]);
	});
});

for (const [list, add] of [
	["Pages", "save()"],
	["Issues", "fail()"],
] as const) {
	test(`a log line redraws no row of the ${list} list, and a new row leaves the others alone`, async () => {
		await withBrowserProbe(probe, async (page) => {
			await page.evaluate(`for (let i = 0; i < 40; i++) ${add}`);
			const tabs = page.getByRole("region", { name: "Crawl explorer" });
			await tabs.getByRole("button", { name: new RegExp(`^${list}`) }).click();
			const rows = page.locator(".page-list button");
			await rows.nth(39).waitFor();
			// A pinned row keeps the inspector on its page.
			await rows.last().click();
			await page.locator('.page-list button[aria-pressed="true"]').waitFor();
			const drawnBy = async (action: string) => {
				await page.evaluate(`drawn = 0; ${action}`);
				await page.evaluate(
					() => new Promise((next) => requestAnimationFrame(() => requestAnimationFrame(next))),
				);
				return page.evaluate<number>("drawn");
			};
			// The inspector shows the pinned one and may look at it again.
			expect(await drawnBy("log('Fetched')")).toBeLessThan(5);

			const added = await drawnBy(add);
			expect(await rows.count()).toBe(41);
			expect(added).toBeGreaterThan(0);
			expect(added).toBeLessThan(5);
		});
	});
}
