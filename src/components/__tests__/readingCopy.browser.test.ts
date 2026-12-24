import { expect, test } from "bun:test";
import { load } from "cheerio";
import type { Page } from "playwright";
import {
	shadow,
	shadowRootPages,
	unseenTemplates,
} from "../../../server/processors/__tests__/shadowRootPages";
import { processLinks } from "../../../server/processors/extractionUtils";
import { extractHtml } from "../../../server/processors/htmlExtraction";
import type { DocumentLink } from "../../../shared/links";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

// The Reader and the Links of the inspector, made from the saved source of one page.
const ADDRESS = "https://example.com/docs/";
const probe = {
	entry: `
		import {inspectHtml} from ${JSON.stringify(new URL("../pageDocument.ts", import.meta.url).pathname)};
		window.inspect=(source,xhtml=false)=>inspectHtml(source,${JSON.stringify(ADDRESS)},xhtml);
		window.show=async(source,xhtml)=>{
			const frame=document.createElement("iframe");
			frame.srcdoc=inspect(source,xhtml).reader;
			const loaded=new Promise(resolve=>frame.onload=resolve);
			document.getElementById("root").replaceChildren(frame);
			await loaded;
		};
	`,
	resolveDir: import.meta.dir,
	ready: "!!window.inspect",
};

/** Shows the reading copy of a page and returns its text on one line. */
async function readerText(page: Page, source: string, xhtml = false) {
	await page.evaluate(`show(${JSON.stringify(source)},${xhtml})`);
	const text = await page.frameLocator("iframe").locator("body").innerText();
	return text.replace(/\s+/g, " ").trim();
}

const linksOf = (page: Page, source: string, xhtml = false) =>
	page.evaluate<DocumentLink[]>(`inspect(${JSON.stringify(source)},${xhtml}).links`);

/** What the crawler reads in the page, for comparison. */
function crawled(source: string, xhtml = false) {
	const { mainContent, links } = extractHtml({ source, xhtml, url: ADDRESS, countMedia: false });
	return { text: mainContent, links };
}

test("the reading copy keeps the direction and the language that the page gives its text", async () => {
	await withBrowserProbe(probe, async (page) => {
		const text = page.frameLocator("iframe").locator("p");
		const xhtml = (attributes: string, content: string) =>
			`<html xmlns="http://www.w3.org/1999/xhtml" ${attributes}><body>${content}</body></html>`;
		for (const [source, isXhtml] of [
			['<html dir="rtl" lang="ar"><body><p>مرحبا</p></body></html>', false],
			['<html><body dir="rtl" lang="ar"><main><p>مرحبا</p></main></body></html>', false],
			[
				'<html dir="ltr" lang="en"><body><div dir="rtl" lang="ar"><main><p>مرحبا</p></main></div></body></html>',
				false,
			],
			['<main dir="rtl" lang="ar"><p>مرحبا</p></main>', false],
			[xhtml('dir="rtl" xml:lang="ar"', "<p>مرحبا</p>"), true],
			[xhtml('dir="rtl" xml:lang="en"', '<p xml:lang="ar">مرحبا</p>'), true],
			[xhtml('dir="rtl" xml:lang="ar"', "<p>مرحبا</p><br>"), true],
		] as const) {
			await page.evaluate(`show(${JSON.stringify(source)},${isXhtml})`);
			expect(
				await text.evaluate((p) => [getComputedStyle(p).direction, p.matches(":lang(ar)")]),
				source,
			).toEqual(["rtl", true]);
		}
		// The page writes this value, so it must stay a value.
		const hostile = `<html lang='"><h1>Injected</h1>'><body><p>Text</p></body></html>`;
		expect(await readerText(page, hostile)).toBe("Text");
	});
});

test("a page that its author hides until a script has run can be read", async () => {
	await withBrowserProbe(probe, async (page) => {
		expect(await readerText(page, '<body style="opacity:0" hidden><p>Text</p></body>')).toBe(
			"Text",
		);
	});
});

test("an XHTML page is read by the rules of XML", async () => {
	const xhtml = (head: string, body: string) =>
		`<?xml version="1.0" encoding="iso-8859-1"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Manual</title>${head}</head><body>${body}</body></html>`;
	const manual = xhtml(
		'<script src="/menu.js"/>',
		`<p>Début: <a href="chapter">chapter one</a></p><![CDATA[a < b <img src="x"/> ]]><x-a>${shadow("<p>Row</p>")}<p>End</p></x-a>`,
	);
	await withBrowserProbe(probe, async (page) => {
		expect(await readerText(page, manual, true)).toBe(
			'Début: chapter one a < b <img src="x"/> End',
		);
		expect(await linksOf(page, manual, true)).toEqual([
			{ url: `${ADDRESS}chapter`, nofollow: false },
		]);
	});
});

test("an XHTML page that breaks the syntax of XML shows what the crawler reads in it", async () => {
	const xhtml = (body: string) =>
		`<html xmlns="http://www.w3.org/1999/xhtml"><head><title/><script type="text/javascript" src="/menu.js"/></head><body><p>First <a href="chapter/">chapter</a></p>${body}<p>Last</p></body></html>`;
	await withBrowserProbe(probe, async (page) => {
		for (const [source, text] of [
			[xhtml("<br>"), "First chapter Last"],
			[xhtml("One&nbsp;two"), "First chapter One two Last"],
			[xhtml('One & two <a href="b?c=1&d=2">b</a>'), "First chapter One & two b Last"],
			[xhtml('<video src="a.mp4" controls/>'), "First chapter Last"],
			[xhtml("<a href=next/>next</a>"), "First chapter next Last"],
			[xhtml(`<br><x-a>${shadow("<p>Row</p>")}</x-a>`), "First chapter Last"],
			[`\n<?xml version="1.0"?>${xhtml("One<br/>two")}`, "First chapter One two Last"],
		] as const) {
			const crawler = crawled(source, true);
			expect(crawler.text, source).toBe(text);
			expect(await readerText(page, source, true), source).toBe(text);
			expect(await linksOf(page, source, true), source).toEqual(crawler.links);
		}
	});
});

test("a page keeps out what it holds for browsers without scripts", async () => {
	const notice = '<div>Please enable JavaScript <a href="help">Help</a></div>';
	const page = (head: string, body = "") =>
		`<html><head><title>Title</title>${head}</head><body>${body}<p>Text <a href="a">a</a></p></body></html>`;
	const quoted = '<noscript><img src="count.gif"></noscript>';
	await withBrowserProbe(probe, async (browser) => {
		for (const [source, text] of [
			[page(`<noscript>${notice}</noscript>`), "Text a"],
			[page("", `<noscript>${notice}</noscript>`), "Text a"],
			[page("", "<NoScript class='x'><p>Please enable JavaScript</NoScript >"), "Text a"],
			[page("", `<textarea>${quoted}</textarea>`), `${quoted} Text a`],
		] as const) {
			const crawler = crawled(source);
			expect(crawler.text, source).toBe(text);
			expect(await readerText(browser, source), source).toBe(text);
			expect(await linksOf(browser, source), source).toEqual(crawler.links);
		}
	});
});

test("the reading copy shows shadow roots as the browser and the crawler read them", async () => {
	await withBrowserProbe(probe, async (page) => {
		for (const [name, markup, text] of shadowRootPages)
			expect(await readerText(page, markup), name).toBe(text);
		for (const [where, markup] of unseenTemplates)
			expect(await readerText(page, markup), where).toBe("Text");
		const nested = `<x-a>${shadow(`${shadow("<p>Row</p>")}<main><x-b>${shadow("<p>Inner</p><slot></slot>")}<x-c>${shadow("<slot></slot>")}Deep</x-c></x-b><slot></slot></main>`)}<x-d>${shadow("<p>Own</p>")}</x-d></x-a>`;
		expect(await readerText(page, nested)).toBe("Inner Deep Own");
	});
});

test("Links has the anchors that the crawler follows out of shadow roots", async () => {
	const a = (name: string) => `<a href="${name}">${name}</a>`;
	const source = `${a("before")}<x-a>${shadow(`${a("root")}<x-b>${shadow(a("inner"))}</x-b><template>${a("inert")}</template>`)}${a("unslotted")}</x-a><template>${a("kept")}</template><svg><x-a>${shadow(a("drawn"))}</x-a></svg>${a("after")}`;
	await withBrowserProbe(probe, async (page) => {
		const links = await linksOf(page, source);
		expect(links.map(({ url }) => url.replace(ADDRESS, ""))).toEqual([
			"before",
			"root",
			"inner",
			"unslotted",
			"after",
		]);
		expect(links).toEqual(processLinks(load(source), ADDRESS));
	});
});
