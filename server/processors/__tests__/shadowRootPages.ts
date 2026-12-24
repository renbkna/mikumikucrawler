/** Markup with declarative shadow roots, for the crawler and for the reading copy in the browser. */
export const shadow = (content: string, mode = "open") =>
	`<template shadowrootmode="${mode}">${content}</template>`;

/** What the page shows, its markup, and the text that Chromium shows for it. */
export const shadowRootPages: [name: string, markup: string, text: string][] = [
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
];

/** Pages of which Chromium shows only "Text". */
export const unseenTemplates: [where: string, markup: string][] = [
	["with another mode", `<x-a>${shadow("<p>Row</p>", "none")}Text</x-a>`],
	["after the first one", `<x-a>${shadow("<slot></slot>")}${shadow("<p>Row</p>")}Text</x-a>`],
	["in a list item", `<ul><li>${shadow("<p>Row</p>")}Text</li></ul>`],
	["in a link", `<a href="/">${shadow("<p>Row</p>")}Text</a>`],
	["in a table cell", `<table><tr><td>${shadow("<p>Row</p>")}Text</td></tr></table>`],
	["in a drawing", `<svg><x-a>${shadow("<text>Row</text>")}</x-a></svg>Text`],
];
