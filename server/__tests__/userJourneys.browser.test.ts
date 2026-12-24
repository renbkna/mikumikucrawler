import { expect, test } from "bun:test";
import type { Locator } from "playwright";
import {
	crawlComplete,
	exportedPages,
	html,
	launch,
	links,
	mapNode,
	searchPages,
	sharedApp,
	totals,
} from "./appFixture.js";

// Real browser, frontend, API, event stream, SQLite and page rendering. Only the crawled site is local.
const app = sharedApp();

test("a first crawl shows every page, failure and redirect, finds text and exports it", async () => {
	const START = "http://start.test/";
	const [guide, song, old, gone] = ["guide", "song", "old", "gone"].map((n) => `http://${n}.test/`);
	if (!guide || !song || !old || !gone) throw new Error("Missing fixture URL");
	await using journey = await app.open({
		[START]: () => html("Start", links([guide, song, old, gone])),
		[guide]: () => html("Guide", "<p>Leek recipes for beginners</p>"),
		[song]: () =>
			html("Song", "<p id=lyrics></p><script>lyrics.textContent = '世界で一番おひめさま'</script>"),
		[old]: () => new Response(null, { status: 301, headers: { location: "http://new.test/" } }),
		"http://new.test/": () => html("New address", "<p>We moved</p>"),
	});
	const { page } = journey;
	await launch(page, START);
	await crawlComplete(page);
	expect(await totals(page)).toBe("4 saved 1 failed 0 skipped");
	for (const url of [START, guide, song, old]) expect(await mapNode(page, url).count()).toBe(1);
	expect(await mapNode(page, gone, "failure").count()).toBe(1);

	await mapNode(page, song).click();
	const inspector = page.getByRole("region", { name: "Page inspector" });
	await inspector.getByText("Song", { exact: true }).waitFor();
	await page.frameLocator("iframe").getByText("世界で一番おひめさま").waitFor();

	await page.getByRole("button", { name: /^Issues/ }).click();
	const issues = page.locator(".issue-list button");
	expect(await issues.count()).toBe(2);
	await issues.filter({ hasText: "gone.test" }).filter({ hasText: "404" }).waitFor();
	await issues.filter({ hasText: "old.test" }).filter({ hasText: "http://new.test/" }).waitFor();

	await (await searchPages(page, "leek")).filter({ hasText: guide }).waitFor();

	const exported = await exportedPages(page);
	expect(exported.map(({ url }) => url).sort()).toEqual([START, guide, song, old].sort());
	expect(exported.find(({ url }) => url === song)?.content).toContain("世界で一番おひめさま");
});

test("a crawl can be set up, followed, read and exported with the keyboard alone", async () => {
	const START = "http://start.test/";
	const SONG = "http://start.test/song";
	await using journey = await app.open({
		[START]: () => html("Start", links([SONG, "http://elsewhere.test/"])),
		[SONG]: () => html("Song", "<p>The most beautiful princess in the world</p>"),
		"http://elsewhere.test/": () => html("Elsewhere", "<p>Not asked for</p>"),
	});
	const { page, requested } = journey;
	const { keyboard } = page;
	const tabTo = async (target: Locator) => {
		await target.waitFor();
		const focused = () => target.evaluate((element) => element === document.activeElement);
		for (let presses = 0; !(await focused()); presses++) {
			if (presses > 40) throw new Error(`Tab never reaches ${target}`);
			await keyboard.press("Tab");
		}
	};
	const button = (name: string | RegExp) =>
		page.getByRole("button", { name, exact: typeof name === "string" });

	await tabTo(button("Crawl settings"));
	await keyboard.press("Enter");
	for (const name of ["Follow external links", "Render JavaScript"]) {
		await tabTo(page.getByRole("checkbox", { name }));
		await keyboard.press("Space");
	}
	await tabTo(page.getByRole("slider", { name: "Page delay" }));
	await keyboard.press("Home");
	await tabTo(button("Save settings"));
	await keyboard.press("Enter");
	await page.getByText("Settings saved").waitFor();

	await tabTo(page.getByLabel("Target URL"));
	await keyboard.type("start.test");
	await keyboard.press("Enter");
	await crawlComplete(page);
	expect(requested()).not.toContain("http://elsewhere.test/");

	await tabTo(button(/^Pages/));
	await keyboard.press("Enter");
	await tabTo(page.getByLabel("Search stored page content"));
	await keyboard.type("princess");
	await page.getByText("Showing 1 of 1 matches").waitFor();
	await tabTo(page.locator(".page-list button", { hasText: SONG }));
	await keyboard.press("Enter");
	await page.frameLocator("iframe").getByText("The most beautiful princess in the world").waitFor();
	await tabTo(page.getByRole("link", { name: "Open original page" }));

	await tabTo(button(/^Export/));
	await keyboard.press("Enter");
	const download = page.waitForEvent("download");
	await tabTo(button("JSON Format"));
	await keyboard.press("Enter");
	expect((await download).suggestedFilename()).toEndWith(".json");
});
