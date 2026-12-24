import { expect, test } from "bun:test";
import {
	crawlComplete,
	exportedPages,
	exportedUrls,
	FAST,
	html,
	launch,
	links,
	searchPages,
	sharedApp,
	totals,
} from "./appFixture.js";

// What a user sets in the settings panel holds for the crawled site, and the monitor explains what
// was left out. See userJourneys for what is real here.
const app = sharedApp();

const SITE = "http://site.test";
const START = `${SITE}/`;

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const image = () => new Response("png", { headers: { "content-type": "image/png" } });

test("an address typed while the settings are being saved stays", async () => {
	await using journey = await app.open({});
	const { page } = journey;
	await page.getByRole("button", { name: "Crawl settings", exact: true }).click();
	await page.getByRole("spinbutton", { name: "Max pages" }).fill("7");
	const address = page.getByLabel("Target URL");
	const field = await address.elementHandle();
	// The browser reports a closed dialog a moment later. A fast script types before that.
	await page.getByRole("button", { name: "Save settings" }).evaluate((save: HTMLElement, input) => {
		save.click();
		if (!(input instanceof HTMLInputElement)) throw new Error("Not a field");
		const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value") ?? {};
		set?.call(input, "http://site.test/typed");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}, field);
	await page.getByText("Settings saved").waitFor();
	expect(await address.inputValue()).toBe("http://site.test/typed");
	await page.getByRole("button", { name: "Crawl settings", exact: true }).click();
	expect(await page.getByRole("spinbutton", { name: "Max pages" }).inputValue()).toBe("7");
});

test("a crawl stays on its site, in its depth and out of excluded places, and says what it skipped", async () => {
	await using journey = await app.open({
		[`${SITE}/robots.txt`]: () => new Response("User-agent: *\nDisallow: /private"),
		[START]: () =>
			html(
				"Home",
				links(["/guide", "/private", "/moved", "/away", "/draft", "/logo", "http://other.test/"]),
			),
		[`${SITE}/guide`]: () => html("Guide", `Leek recipes ${links(["/guide/deep"])}`),
		[`${SITE}/guide/deep`]: () => html("Deeper guide", "More recipes"),
		[`${SITE}/private`]: () => html("Private", "Members only"),
		[`${SITE}/moved`]: () => redirect("/private"),
		[`${SITE}/away`]: () => redirect("http://other.test/"),
		[`${SITE}/draft`]: () => html("Draft", "Not ready", '<meta name="robots" content="noindex">'),
		[`${SITE}/logo`]: image,
	});
	const { page, requested } = journey;
	await launch(page, START, {
		...FAST,
		"Crawl depth": 1,
		"Follow external links": false,
		"Skip original source": true,
	});
	await crawlComplete(page);
	expect(await totals(page)).toBe("2 saved 0 failed 4 skipped");
	const asked = ["robots.txt", "", "away", "draft", "guide", "logo", "moved"];
	expect([...requested()].sort()).toEqual(asked.map((path) => `${START}${path}`).sort());

	await page.getByRole("button", { name: /^Issues/ }).click();
	for (const [path, reason] of [
		["/moved", `Document destination is disallowed by robots.txt: ${SITE}/private`],
		["/away", "requires external links enabled: http://other.test/"],
		["/draft", "Page requested noindex"],
		["/logo", "Unsupported content type image/png"],
	] as const) {
		const issue = await page.locator(".issue-list button", { hasText: path }).innerText();
		expect(issue).toContain("Skipped");
		expect(issue).toContain(reason);
	}

	await (await searchPages(page, "leek")).filter({ hasText: "Guide" }).click();
	await page.getByText("No source stored for this page.").waitFor();
	const guide = (await exportedPages(page)).find(({ title }) => title === "Guide");
	expect(guide?.content).toContain("Leek recipes");
});

test("a crawl keeps to its limits on pages, hosts and jobs, and ignores robots.txt when told to", async () => {
	const hosts = ["a", "b", "c", "d"].map((name) => `http://${name}.test/`);
	let open = 0;
	let mostAtOnce = 0;
	const slow = async (title: string) => {
		mostAtOnce = Math.max(mostAtOnce, ++open);
		await Bun.sleep(100);
		open--;
		return html(title, "Text");
	};
	await using journey = await app.open({
		[START]: () =>
			html(
				"Home",
				`<img src="/1.png"><img src="/1.png"><img src="/2.png">${links(["/gone", "/logo", "/1", "/2"])}`,
			),
		[`${SITE}/logo`]: image,
		[`${SITE}/1`]: () =>
			html("One", links(hosts.flatMap((host) => [host, `${host}1`, `${host}2`]))),
		[`${SITE}/2`]: () => html("Two", "Text"),
		"http://a.test/robots.txt": () => new Response("User-agent: *\nDisallow: /1"),
		...Object.fromEntries(
			hosts.flatMap((host) => [host, `${host}1`, `${host}2`]).map((url) => [url, () => slow(url)]),
		),
	});
	const { page } = journey;
	await launch(page, START, { ...FAST, "Max pages": 4, "Count media": true });
	await crawlComplete(page);
	expect(await totals(page)).toBe("2 saved 1 failed 1 skipped");
	await page.getByText("Page limit reached", { exact: true }).waitFor();
	expect(await exportedUrls(page)).toEqual([START, `${SITE}/1`]);
	await page.getByRole("button", { name: "Show stats" }).click();
	expect(await page.getByLabel("Crawl statistics").innerText()).toMatch(/MEDIA\s*2/i);

	await page.getByRole("button", { name: "New crawl" }).click();
	await launch(page, `${SITE}/1`, {
		"Max pages": 50,
		"Per domain": 2,
		"Parallel jobs": 2,
		"Respect robots.txt": false,
	});
	await crawlComplete(page);
	await page.getByText("No more eligible links", { exact: true }).waitFor();
	expect(await exportedUrls(page)).toEqual(
		[...hosts.flatMap((host) => [host, `${host}1`]), `${SITE}/1`].sort(),
	);
	expect(mostAtOnce).toBe(2);
});
