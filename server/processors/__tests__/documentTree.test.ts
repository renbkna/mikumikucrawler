import { expect, test } from "bun:test";
import { load } from "cheerio";
import { extractMainContent } from "../extractionUtils.js";

const shadow = (content: string, mode = "open") =>
	`<template shadowrootmode="${mode}">${content}</template>`;

// Each text is what Chromium shows for the markup.
test.each([
	["its own text", `<x-a>${shadow("<p>Shadow</p>")}</x-a>`, "Shadow"],
	["a closed root", `<x-a>${shadow("<p>Shadow</p>", "closed")}</x-a>`, "Shadow"],
	[
		"children where the slot is",
		`<x-a>${shadow("<h2>Title</h2><slot></slot><p>End</p>")}<p>One</p>Two</x-a>`,
		"Title One Two End",
	],
	[
		"named slots in the order of the root",
		`<x-a>${shadow('<p><slot name="top"></slot></p><p><slot></slot></p>')}Rest<b slot="top">Top</b></x-a>`,
		"Top Rest",
	],
	["the default of an empty slot", `<x-a>${shadow("<slot>Default</slot>")}</x-a>`, "Default"],
	["no default for a filled slot", `<x-a>${shadow("<slot>Default</slot>")}Own</x-a>`, "Own"],
	[
		"children in the first of two equal slots",
		`<x-a>${shadow("<p><slot></slot></p><p><slot>Default</slot></p>")}Own</x-a>`,
		"Own Default",
	],
	["no child without a slot", `<x-a>${shadow("<p>Shadow</p>")}<p>Unused</p></x-a>`, "Shadow"],
	[
		"a slot passed on to an inner root",
		`<x-a>${shadow(`<x-b>${shadow("<p>Inner <slot></slot></p>")}<slot name="n"></slot></x-b>`)}<b slot="n">Name</b></x-a>`,
		"Inner Name",
	],
	[
		"nothing hidden or kept for later",
		`<x-a>${shadow("<style>p{}</style><p hidden>Hidden</p><template><p>Row</p></template><p>Shadow</p>")}</x-a>`,
		"Shadow",
	],
])("an element with a shadow root shows %s", (_, markup, text) => {
	expect(extractMainContent(load(markup))).toBe(text);
});

test.each([
	["with another mode", `<x-a>${shadow("<p>Row</p>", "none")}Text</x-a>`],
	["after the first one", `<x-a>${shadow("<slot></slot>")}${shadow("<p>Row</p>")}Text</x-a>`],
	["in a list item", `<ul><li>${shadow("<p>Row</p>")}Text</li></ul>`],
	["in a link", `<a href="/">${shadow("<p>Row</p>")}Text</a>`],
	["in a button", `<button>${shadow("<p>Row</p>")}Text</button>`],
	["in a table cell", `<table><tr><td>${shadow("<p>Row</p>")}Text</td></tr></table>`],
])("a template %s stays unseen", (_, markup) => {
	expect(extractMainContent(load(markup))).toBe("Text");
});

test("an article inside a shadow root is the main content of its page", () => {
	const markup = `<x-page>${shadow("<p>Buy tickets</p><main><slot></slot></main>")}<p>The concert is on Friday</p></x-page>`;
	expect(extractMainContent(load(markup))).toBe("The concert is on Friday");
});
