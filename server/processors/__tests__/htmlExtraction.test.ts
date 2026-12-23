import { expect, test } from "bun:test";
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
