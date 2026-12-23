import { expect, setDefaultTimeout, test } from "bun:test";
import { crawlOptions, SITE, settled, startScenario } from "./crawlFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

/** Crawls one page. Returns what the crawl saved, and those of the words that find the page. */
async function crawlPage(html: string, words: string[] = [], dynamic = false) {
	await using site = startScenario({
		"/": () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
	});
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ target: `${SITE}/`, dynamic, respectRobots: false }));
	await settled(site.storage, id, "completed", 25_000);
	return {
		saved: [...site.storage.repos.pages.iterateForExport(id)],
		found: words.filter((word) => site.storage.repos.search.search(id, word, 10).count === 1),
	};
}

test("a word with invisible line break marks is saved and found as readers spell it", async () => {
	// A word copied from the page keeps its marks.
	const words = ["Bundesregierung", "Bundeskanzler", "Bundes\u00ADregierung"];
	const { saved, found } = await crawlPage(
		`<title>Bundes&shy;kanzler</title><meta name="description" content="Bundes&shy;tag">
<h1>Aktuell</h1><p>Die Bundes&shy;regierung tagt. Open docs/&#8203;setup&#8288;.md or read&#xFEFF;me.</p>`,
		words,
	);
	expect(saved).toMatchObject([
		{
			title: "Bundeskanzler",
			description: "Bundestag",
			content: "Aktuell Die Bundesregierung tagt. Open docs/setup.md or readme.",
		},
	]);
	expect(found).toEqual(words);
});

// Browsers read such a page to its end. They stop nesting at 512 levels and go on beside them.
test.each([
	["a static", false],
	["a rendered", true],
])("%s crawl saves a guestbook that never closes its font tags", async (_, dynamic) => {
	const entries = Array.from(
		{ length: 600 },
		(_, index) => `<font color="#${1000 + index}">Greetings from visitor${index}<br>`,
	);
	const words = ["visitor0", "visitor599"];
	const { saved, found } = await crawlPage(
		`<title>Guestbook</title>${entries.join("\n")}`,
		words,
		dynamic,
	);
	expect(saved).toMatchObject([{ title: "Guestbook" }]);
	expect(found).toEqual(words);
});

test("the text of a web component that the server rendered is found by search", async () => {
	const { saved, found } = await crawlPage(
		`<title>Shop</title><shop-card><template shadowrootmode="open"><style>p{color:teal}</style>
<h2>Leek</h2><slot></slot><p>In stock</p></template><p>Three per bundle</p></shop-card>`,
		["leek", "stock"],
	);
	expect(saved).toMatchObject([{ content: "Leek Three per bundle In stock" }]);
	expect(found).toEqual(["leek", "stock"]);
});

// Browsers attach no shadow root for a template that a script writes into the page.
test("a rendered page keeps its text beside a template that never became a shadow root", async () => {
	const card = `<shop-card><template shadowrootmode="open"><p>Loading</p></template><p>Leek costs three euro</p></shop-card>`;
	const { saved } = await crawlPage(
		`<title>Shop</title><div id="shop"></div><script>shop.innerHTML = ${JSON.stringify(card).replaceAll("</", "<\\/")}</script>`,
		[],
		true,
	);
	expect(saved).toMatchObject([{ content: "Leek costs three euro" }]);
});
