import { expect } from "bun:test";
import type { Page } from "playwright";
import {
	exportedUrls,
	html,
	launch,
	links,
	mapNode,
	type Settings,
	type Site,
	type sharedApp,
	totals,
} from "./appFixture.js";

export const START = "http://start.test/";
const OTHERS = Array.from({ length: 8 }, (_, i) => `http://page-${i}.test/`);
const ALL = [START, ...OTHERS];

/** Opens a site whose start page links to eight others. They answer once `release` is called. */
export async function openHeldSite(app: ReturnType<typeof sharedApp>) {
	const released = OTHERS.map(() => Promise.withResolvers<void>());
	const open = new Set<string>();
	const site: Site = { [START]: () => html("Start", links(OTHERS)) };
	for (const [i, url] of OTHERS.entries())
		site[url] = async ({ signal }) => {
			open.add(url);
			signal.addEventListener("abort", () => open.delete(url));
			await released[i]?.promise;
			open.delete(url);
			return html(`Page ${i}`, `<p>Text of page ${i}</p>`);
		};
	const journey = await app.open(site);
	const documents = () => journey.requested().filter((url) => !url.endsWith("/robots.txt"));
	const untilRequested = async (count: number) => {
		while (documents().length < count) await Bun.sleep(10);
	};
	return {
		...journey,
		/** Launches the crawl. The start page is saved then, and the site holds the next five. */
		async launch(settings?: Settings) {
			await launch(journey.page, START, settings);
			await journey.page.getByRole("img", { name: "1 pages saved" }).waitFor();
			await untilRequested(6);
		},
		/** Pauses the crawl and returns once the server knows, while the site still holds the pages. */
		async pause() {
			await journey.page.getByRole("button", { name: "Pause crawl" }).click();
			const pausing = new URL("/api/crawls?status=pausing", journey.page.url()).href;
			while (!(await (await fetch(pausing)).json()).crawls.length) await Bun.sleep(50);
		},
		untilRequested,
		/** The pages that the site was asked for, in order. */
		documents,
		/** Waits until the crawler has no request open, although the site holds its answers. */
		async untilRequestsGivenUp() {
			while (open.size) await Bun.sleep(10);
		},
		/** Lets the first `count` pages answer, or all. */
		release(count = OTHERS.length) {
			for (const { resolve } of released.slice(0, count)) resolve();
		},
		/** The map, the counters and the export of a tab agree that every page was saved, once. */
		async expectEveryPageOnce(tab: Page) {
			for (const url of ALL) expect(await mapNode(tab, url).count(), url).toBe(1);
			expect(await totals(tab)).toBe("9 saved 0 failed 0 skipped");
			expect(await exportedUrls(tab)).toEqual([...ALL].sort());
		},
		expectEveryPageRequestedOnce() {
			expect(documents().sort()).toEqual([...ALL].sort());
		},
	};
}
