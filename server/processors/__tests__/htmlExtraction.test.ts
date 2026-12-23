import { describe, expect, spyOn, test } from "bun:test";
import { adapter } from "parse5-htmlparser2-tree-adapter";
import { extractHtml } from "../htmlExtraction.js";

// Script-built text can hold half characters, and Chromium hands them over as they are.
test("unpaired surrogates in rendered text don't lose the page", () => {
	const { mainContent, links } = extractHtml({
		source: '<title>Miku</title><p>before \uDC00\uDC00 after</p><a href="/next">next</a>',
		url: "https://site.test/",
		contentType: "text/html",
		countMedia: false,
	});
	expect(mainContent).toStartWith("before ");
	expect(mainContent).toContain(" after");
	expect(links.map(({ url }) => url)).toEqual(["https://site.test/next"]);
});

// Only the HTML parser of a browser knows declared shadow roots.
test("a template in XHTML declares no shadow root", () => {
	const { mainContent, links } = extractHtml({
		source: `<html xmlns="http://www.w3.org/1999/xhtml"><body><x-card><template shadowrootmode="open">
<a href="/row">Row</a></template><p>Leek</p></x-card></body></html>`,
		url: "https://site.test/",
		contentType: "application/xhtml+xml",
		countMedia: false,
	});
	expect({ mainContent, links }).toEqual({ mainContent: "Leek", links: [] });
});

describe("the size of a parsed page", () => {
	const read = (source: string, contentType = "text/html") =>
		extractHtml({ source, url: "https://site.test/", contentType, countMedia: false });
	const formatting = Array.from({ length: 100 }, (_, index) => `<b id="${index}">`).join("");
	const attributes = Array.from({ length: 1000 }, (_, index) => `a${index}`).join(" ");

	// Unlimited, the first of these 60 KB pages becomes 1.5 million elements.
	test.each([
		["open tags", `<p>${formatting}${"<p>x".repeat(15_000)}`, "100000 elements"],
		[
			"open tags of a rendered page",
			`<p>${formatting}${"<p>x</p>".repeat(15_000)}</p>`,
			"100000 elements",
		],
		[
			"an open tag with many attributes",
			`<p><b ${attributes}>${"<p>x".repeat(5000)}`,
			"500000 attributes",
		],
	])("stays limited when every paragraph repeats %s", (_, source, limit) => {
		using created = spyOn(adapter, "createElement");
		expect(() => read(source)).toThrow(`HTML exceeds ${limit}`);
		expect(created.mock.calls.length).toBeLessThanOrEqual(100_000);
		const copied = created.mock.calls.reduce((sum, [, , attrs]) => sum + attrs.length, 0);
		expect(copied).toBeLessThanOrEqual(500_000);
	});

	test("does not count words", () => {
		const prose = "Miku sings ".repeat(60_000).trim();
		expect(read(`<p>${prose}</p>`).mainContent).toBe(prose);
	});

	test("allows as many elements as the text may come from", () => {
		// Each paragraph is an element and its text, and the body counts as well.
		const { mainContent } = read("<p>x".repeat(24_999));
		expect(mainContent).toBe("x ".repeat(24_999).trim());
	});

	test("does not multiply in XHTML, where nothing repeats an open tag", () => {
		const source = `<html><body><p>${formatting}${"<p>x".repeat(15_000)}</body></html>`;
		expect(read(source, "application/xhtml+xml").mainContent).toBe("x ".repeat(15_000).trim());
	});
});
