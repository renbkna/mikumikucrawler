import { expect, test } from "bun:test";
import {
	crawlComplete,
	exportCrawl,
	exportedPages,
	FAST,
	html,
	launch,
	links,
	mapNode,
	searchPages,
	sharedApp,
} from "./appFixture.js";
import { pdfDocument, pdfPage } from "./pdfFixture.js";

// What pages say reaches the reader and the exported file as it was written. See userJourneys for
// what is real here.
const app = sharedApp();

const SITE = "http://site.test";
const START = `${SITE}/`;

/** Reads CSV by the letter of RFC 4180, as a spreadsheet does, and refuses anything else. */
function parseCsv(text: string): string[][] {
	const rows: string[][] = [[]];
	const cell = /"((?:[^"]|"")*)"(,|\r?\n|$)/y;
	while (cell.lastIndex < text.length) {
		const match = cell.exec(text);
		if (!match) throw new Error("Not a CSV file");
		rows.at(-1)?.push((match[1] ?? "").replaceAll('""', '"'));
		if (match[2] !== "," && cell.lastIndex < text.length) rows.push([]);
	}
	return rows;
}

const escaped = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

test("both exports hold every saved page as it was written, and no cell runs as a formula", async () => {
	const pages = [
		{ path: "/quotes", title: 'The "leek", sliced', about: 'Cut, then\nserve "raw"' },
		{ path: "/formula", title: '=HYPERLINK("http://evil.test","Win")', about: "@SUM(1+1)" },
		{ path: "/japanese", title: "初音ミク「世界で一番、おひめさま」", about: "歌、踊り" },
	];
	await using journey = await app.open({
		[START]: () => html("Home", links([...pages.map(({ path }) => path), "/data?a=1,2&b=3"])),
		[`${SITE}/data?a=1,2&b=3`]: () => Response.json({ singer: "Miku" }),
		...Object.fromEntries(
			pages.map(({ path, title, about }) => [
				SITE + path,
				() =>
					html(
						escaped(title),
						`<p>Text of ${escaped(title)}</p>`,
						`<meta name="description" content="${escaped(about)}">`,
					),
			]),
		),
	});
	const { page } = journey;
	await launch(page, START, FAST);
	await crawlComplete(page);

	const json = await exportCrawl(page, "JSON");
	const saved: Record<string, unknown>[] = await json.file.json();
	expect(saved.map(({ url }) => url).sort()).toEqual(
		[START, ...pages.map(({ path }) => SITE + path), `${SITE}/data?a=1,2&b=3`].sort(),
	);
	for (const { path, title, about } of pages) {
		expect(saved.find(({ url }) => url === SITE + path)).toMatchObject({
			title,
			description: about,
			domain: "site.test",
			content: `${title} Text of ${title}`,
		});
	}
	expect(saved.find(({ title }) => title === "")).toMatchObject({ content: '{"singer":"Miku"}' });

	const csv = await exportCrawl(page, "CSV");
	expect(csv.name.replace(".csv", ".json")).toBe(json.name);
	const [columns = [], ...rows] = parseCsv(await csv.file.text());
	expect(columns).toEqual(Object.keys(saved[0] ?? {}).filter((column) => column !== "content"));
	expect(rows).toEqual(
		saved.map((row) =>
			columns.map((column) => String(row[column] ?? "").replace(/^[=@]/, (sign) => `'${sign}`)),
		),
	);
});

test("search finds words in Japanese, Arabic, JSON and PDF pages and opens them", async () => {
	const pdf = new Uint8Array(pdfDocument([pdfPage("Concert programme for Saturday")]));
	await using journey = await app.open({
		[START]: () => html("Home", links(["/ja", "/ar", "/data.json", "/programme.pdf"])),
		[`${SITE}/ja`]: () => html("歌の紹介", "<p>この曲は世界で一番おひめさまという歌声です。</p>"),
		[`${SITE}/ar`]: () => html("أغنية", "<p>هذه أغنية جميلة عن الربيع.</p>"),
		[`${SITE}/data.json`]: () => Response.json({ colour: "turquoise" }),
		[`${SITE}/programme.pdf`]: () =>
			new Response(pdf, { headers: { "content-type": "application/pdf" } }),
	});
	const { page } = journey;
	await launch(page, START, FAST);
	await crawlComplete(page);
	const reader = page.frameLocator("iframe");

	await (await searchPages(page, "歌声")).filter({ hasText: "歌の紹介" }).click();
	await reader.getByText("この曲は世界で一番おひめさまという歌声です。").waitFor();
	await (await searchPages(page, "الربيع")).filter({ hasText: "أغنية" }).click();
	await reader.getByText("هذه أغنية جميلة عن الربيع.").waitFor();
	await (await searchPages(page, "turquoise")).filter({ hasText: "/data.json" }).click();
	await page.locator(".source").getByText('"turquoise"').waitFor();
	await (await searchPages(page, "Saturday"))
		.filter({ hasText: "Concert programme for Saturday" })
		.waitFor();
});

test("a page that tries to be code stays text wherever the monitor shows it", async () => {
	const hostile = `<img src=x onerror="alert(1)">'"</title></script><script>alert(2)</script>`;
	const address = `${SITE}/%3Cimg%20src=x%20onerror=alert(3)%3E?q=%3Cscript%3Ealert(4)%3C/script%3E`;
	await using journey = await app.open({
		[START]: () =>
			html(
				escaped(hostile),
				`<p>needle ${escaped(hostile)}</p><img src=x onerror="alert(5)"><script>alert(6)</script>
				<a href="${address}">1</a> <a href="javascript:alert(7)">2</a>`,
				`<meta name="description" content="${escaped(hostile)}">`,
			),
	});
	const { page } = journey;
	const inspector = page.getByRole("region", { name: "Page inspector" });
	await launch(page, START, FAST);
	await crawlComplete(page);

	const result = await searchPages(page, "needle");
	expect((await result.innerText()).split(hostile)).toHaveLength(3);
	await result.click();
	await inspector.locator(".inspector-title").getByText(hostile, { exact: true }).waitFor();
	await page.frameLocator("iframe").getByText(`needle ${hostile}`).waitFor();
	await page.getByRole("button", { name: "Links (1)" }).click();
	await page.getByRole("link", { name: address }).waitFor();
	await page.getByRole("button", { name: "Source", exact: true }).click();
	await page.locator(".source").getByText("javascript:alert(7)").waitFor();

	await page.getByRole("button", { name: /^Issues/ }).click();
	await page.locator(".issue-list button", { hasText: "404" }).click();
	await inspector.getByText(address, { exact: true }).waitFor();
	await page.getByRole("button", { name: "Activity" }).click();
	await page.getByText(`Page not found (HTTP 404): ${address}`).waitFor();
	await page.getByRole("button", { name: "Explorer" }).click();
	await mapNode(page, address, "failure").waitFor();
	expect(await page.locator("img[src=x]").count()).toBe(0);
	expect((await exportedPages(page)).map(({ title }) => title)).toEqual([hostile]);
});
