import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Page } from "playwright";
import { launch, type Site, startAppFixture } from "./appFixture.js";

// Real browser, frontend, API, event stream, SQLite and page rendering. Only the crawled site is local.
setDefaultTimeout(60_000);

let app: Awaited<ReturnType<typeof startAppFixture>>;
beforeAll(async () => {
	app = await startAppFixture();
});
afterAll(() => app[Symbol.asyncDispose]());

const html = (title: string, body: string) =>
	new Response(`<!doctype html><title>${title}</title><main><h1>${title}</h1>${body}</main>`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});
const links = (urls: string[]) => urls.map((url) => `<a href="${url}">${url}</a>`).join(" ");
const node = (page: Page, url: string, outcome = "success") =>
	page.getByRole("button", { name: `Inspect ${url} · ${outcome}`, exact: true });

async function exportedPages(page: Page): Promise<{ url: string; content: string }[]> {
	await page.getByRole("button", { name: "Export" }).click();
	const download = page.waitForEvent("download");
	await page.getByRole("button", { name: "JSON" }).click();
	return Bun.file(await (await download).path()).json();
}

test("a first crawl shows every page, failure and redirect, finds text and exports it", async () => {
	const START = "http://start.test/";
	const [guide, song, old, gone] = ["guide", "song", "old", "gone"].map((n) => `http://${n}.test/`);
	if (!guide || !song || !old || !gone) throw new Error("Missing fixture URL");
	await using journey = await app.open("first", {
		[START]: () => html("Start", links([guide, song, old, gone])),
		[guide]: () => html("Guide", "<p>Leek recipes for beginners</p>"),
		[song]: () =>
			html("Song", "<p id=lyrics></p><script>lyrics.textContent = '世界で一番おひめさま'</script>"),
		[old]: () => new Response(null, { status: 301, headers: { location: "http://new.test/" } }),
		"http://new.test/": () => html("New address", "<p>We moved</p>"),
	});
	const { page } = journey;
	await launch(page, START);
	await page.getByText("Crawl complete", { exact: true }).waitFor();
	expect(await page.locator(".totals").innerText()).toMatch(/4\s*saved\s*1\s*failed\s*0\s*skipped/);
	for (const url of [START, guide, song, old]) expect(await node(page, url).count()).toBe(1);
	expect(await node(page, gone, "failure").count()).toBe(1);

	await node(page, song).click();
	const inspector = page.getByRole("region", { name: "Page inspector" });
	await inspector.getByText("Song", { exact: true }).waitFor();
	await page.frameLocator("iframe").getByText("世界で一番おひめさま").waitFor();

	await page.getByRole("button", { name: /^Issues/ }).click();
	const issues = page.locator(".issue-list button");
	expect(await issues.count()).toBe(2);
	await issues.filter({ hasText: "gone.test" }).filter({ hasText: "404" }).waitFor();
	await issues.filter({ hasText: "old.test" }).filter({ hasText: "http://new.test/" }).waitFor();

	await page.getByRole("button", { name: /^Pages/ }).click();
	await page.getByLabel("Search stored page content").fill("leek");
	await page.getByText("Showing 1 of 1 matches").waitFor();
	await page.locator(`.page-list button`, { hasText: guide }).waitFor();

	const exported = await exportedPages(page);
	expect(exported.map(({ url }) => url).sort()).toEqual([START, guide, song, old].sort());
	expect(exported.find(({ url }) => url === song)?.content).toContain("世界で一番おひめさま");
});

/** A start page and eight others that answer once `release` is called: five load, three stay queued. */
function heldSite() {
	const START = "http://start.test/";
	const others = Array.from({ length: 8 }, (_, i) => `http://page-${i}.test/`);
	const released = Promise.withResolvers<void>();
	const site: Site = { [START]: () => html("Start", links(others)) };
	for (const [i, url] of others.entries())
		site[url] = async () => {
			await released.promise;
			return html(`Page ${i}`, `<p>Text of page ${i}</p>`);
		};
	return { START, others, site, release: released.resolve };
}

const documents = (urls: readonly string[]) => urls.filter((url) => !url.endsWith("/robots.txt"));

test("a paused crawl survives a closed tab and finishes without asking for a page twice", async () => {
	const { START, others, site, release } = heldSite();
	await using journey = await app.open("pause", site);
	const { page, requested } = journey;
	await launch(page, START);
	await page.getByRole("img", { name: "1 pages saved" }).waitFor();
	while (documents(requested()).length < 6) await Bun.sleep(10);
	await page.getByRole("button", { name: "Pause crawl" }).click();
	release();
	await page.getByText("Crawl is paused").waitFor();
	expect(documents(requested())).toHaveLength(6);

	await page.reload();
	await page.getByRole("button", { name: "Saved crawls" }).click();
	await page.getByRole("button", { name: `Resume session for ${START}` }).click();
	await page.getByText("Crawl complete", { exact: true }).waitFor();
	expect(documents(requested()).sort()).toEqual([START, ...others].sort());
	expect((await exportedPages(page)).map(({ url }) => url).sort()).toEqual(
		[START, ...others].sort(),
	);
});

test("a crawl cut off by a crash comes back as interrupted and finishes", async () => {
	const { START, others, site, release } = heldSite();
	await using journey = await app.open("crash", site);
	const { page, requested } = journey;
	await launch(page, START);
	await page.getByRole("img", { name: "1 pages saved" }).waitFor();
	while (documents(requested()).length < 6) await Bun.sleep(10);
	await journey.kill();
	release();
	await journey.restart();

	await page.getByText("Crawl was interrupted").waitFor({ timeout: 30_000 });
	await page.getByRole("button", { name: "Resume crawl" }).click();
	await page.getByText("Crawl complete", { exact: true }).waitFor({ timeout: 30_000 });
	expect(documents(requested()).filter((url) => url === START)).toHaveLength(1);
	expect((await exportedPages(page)).map(({ url }) => url).sort()).toEqual(
		[START, ...others].sort(),
	);
});
