import { expect, test } from "bun:test";
import { load } from "cheerio";
import { extractMainContent } from "../extractionUtils.js";
import { shadow, shadowRootPages, unseenTemplates } from "./shadowRootPages.js";

test.each(shadowRootPages)("an element with a shadow root shows %s", (_, markup, text) => {
	expect(extractMainContent(load(markup))).toBe(text);
});

test.each([...unseenTemplates, ["in a button", `<button>${shadow("<p>Row</p>")}Text</button>`]])(
	"a template %s stays unseen",
	(_, markup) => {
		expect(extractMainContent(load(markup))).toBe("Text");
	},
);

test("an article inside a shadow root is the main content of its page", () => {
	const markup = `<x-page>${shadow("<p>Buy tickets</p><main><slot></slot></main>")}<p>The concert is on Friday</p></x-page>`;
	expect(extractMainContent(load(markup))).toBe("The concert is on Friday");
});
