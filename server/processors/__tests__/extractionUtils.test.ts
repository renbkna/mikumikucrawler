import { describe, expect, test } from "bun:test";
import * as cheerio from "cheerio";
import { PAGE_TEXT_LIMITS } from "../../../shared/contracts/index.js";
import { MAX_EXTRACTED_LINKS_PER_PAGE } from "../../../shared/links.js";
import {
	extractMainContent,
	extractMediaCount,
	extractMetadata,
	processLinks,
} from "../extractionUtils.js";

describe("page extraction", () => {
	test("extracts the strongest content candidate after removing page chrome", () => {
		const $ = cheerio.load(`
			<body>
				<nav>navigation noise</nav>
				<article>short article</article>
				<main>the focused
					and <b> substantially\t</b> useful&nbsp; page content </main>
			</body>
		`);

		expect(extractMainContent($)).toBe("the focused and substantially useful page content");
	});

	test("preserves inline words and separates lists, cells and paragraph text without changing source", () => {
		const $ = cheerio.load(
			"<main>co<strong>op</strong><ul><li>alpha</li><li>beta</li></ul><table><tr><td>A</td><td>B</td></tr></table>last</main>",
		);
		const before = $.html();
		expect(extractMainContent($)).toBe("coop alpha beta A B last");
		expect($.html()).toBe(before);
	});
	test.each([
		["center", "Schedule<center>Concert</center>Tickets"],
		["dir", "Schedule<dir>Concert</dir>Tickets"],
		["hgroup", "Schedule<hgroup>Concert</hgroup>Tickets"],
		["legend", "<fieldset>Schedule<legend>Concert</legend>Tickets</fieldset>"],
		["listing", "Schedule<listing>Concert</listing>Tickets"],
		["menu", "Schedule<menu>Concert</menu>Tickets"],
		["option", "<select><option>Schedule<option>Concert<option>Tickets</select>"],
		[
			"optgroup",
			"<select><optgroup>Schedule</optgroup><optgroup>Concert</optgroup><optgroup>Tickets</select>",
		],
		["plaintext", "Schedule Concert<plaintext>Tickets"],
		["search", "Schedule<search>Concert</search>Tickets"],
		["xmp", "Schedule<xmp>Concert</xmp>Tickets"],
	])("words around a <%s> block stay separate", (_, html) => {
		expect(extractMainContent(cheerio.load(html))).toBe("Schedule Concert Tickets");
	});
	test("only visible candidate spans compete, with focused content winning ties", () => {
		const $ = cheerio.load(
			'<article>skip me!</article><main>pick<span> me!</span></main><aside><main>invisible candidate with much more text</main></aside><div style="display:none"><article>hidden content</article></div>',
		);
		expect(extractMainContent($)).toBe("pick me!");
	});
	test("counts unique supported media through the document base", () => {
		const $ = cheerio.load(`
			<head><base href="https://cdn.example/assets/"></head>
			<body>
				<img src="miku.png">
				<img src="./miku.png">
				<picture><source srcset="large.webp 2x, small.webp 1x"></picture>
				<video src="clip.mp4"></video>
				<audio><source src="song.ogg"></audio>
				<img src="javascript:alert(1)">
				<img src="http://[">
			</body>
		`);

		expect(extractMediaCount($, "https://example.com/page")).toBe(5);
	});

	test("canonicalizes and bounds links while preserving nofollow admission policy", () => {
		const anchors = Array.from(
			{ length: MAX_EXTRACTED_LINKS_PER_PAGE + 1 },
			(_, index) => `<a href="/${index}">${index}</a>`,
		).join("");
		const $ = cheerio.load(`
			<head><base href="https://example.com/base/"></head>
			<body>
				<a href="same" rel="nofollow">blocked copy</a>
				<a href="same">followed copy</a>
				<a href="mailto:test@example.com">mail</a>
				${anchors}
			</body>
		`);
		const links = processLinks($, "https://fallback.example/page");

		expect(links[0]).toEqual({ url: "https://example.com/base/same", nofollow: false });
		expect(links).toHaveLength(MAX_EXTRACTED_LINKS_PER_PAGE - 2);
		expect(links.every((link) => link.url.startsWith("https://example.com/"))).toBe(true);
	});

	test("projects only bounded metadata used by crawling and page display", () => {
		const $ = cheerio.load(`
			<head>
				<meta property="og:title" content="${"🎵".repeat(PAGE_TEXT_LIMITS.metadataValueBytes)}">
				<meta name="description" content="A page description">
				<meta name="robots" content=" noindex, nofollow ">
				<meta name="author" content="unused author">
			</head>
		`);
		const metadata = extractMetadata($);

		expect(metadata).toEqual({
			title: "🎵".repeat(Math.floor(PAGE_TEXT_LIMITS.metadataValueBytes / 4)),
			description: "A page description",
			robots: { noindex: true, nofollow: true },
		});
	});

	const robotsProjectionCases = [
		{
			name: "unions split mixed-case directives",
			head: '<meta name="RoBoTs" content="NoIndex"><meta name="rObOtS" content="NoFoLlOw">',
			expected: { noindex: true, nofollow: true },
		},
		{
			name: "recognizes the none alias",
			head: '<meta name="robots" content="NONE">',
			expected: { noindex: true, nofollow: true },
		},
		{
			name: "ignores bot-specific tags",
			head: '<meta name="googlebot" content="noindex, nofollow">',
			expected: { noindex: false, nofollow: false },
		},
		{
			name: "finds directives after the metadata bound",
			head: `<meta name="robots" content="${"x".repeat(PAGE_TEXT_LIMITS.metadataValueBytes)}, noindex">`,
			expected: { noindex: true, nofollow: false },
		},
	] as const;
	for (const { name, head, expected } of robotsProjectionCases) {
		test(name, () => {
			const $ = cheerio.load(`<head>${head}</head>`);
			expect(extractMetadata($).robots).toEqual(expected);
		});
	}
});

test.each([
	"<main hidden>Hidden</main>",
	"<main aria-busy=true>Fetching</main>",
	"<template><main>Unused skeleton</main></template>",
	'<div role="status">Loading…</div><noscript>Enable javascript</noscript>',
	'<div style="display: none">Hidden</div>',
	"<svg><title>Play icon</title><path/></svg>",
	"<body hidden><main>Hidden</main></body>",
])("ignores inactive content in %s", (html) => {
	expect(extractMainContent(cheerio.load(html))).toBe("");
});

test.each([
	["iframe", '<iframe src="/map"><p>Your browser shows no frames</p></iframe>'],
	["noembed", "<noembed><b>No plug-in</b></noembed>"],
	["noframes", "<noframes><p>No frames</p></noframes>"],
	["video", '<video src="a.mp4">Your browser plays no video</video>'],
	["audio", '<audio src="a.ogg">Your browser plays no sound</audio>'],
	["canvas", "<canvas>Your browser draws nothing</canvas>"],
	["datalist", "<input list=l><datalist id=l><option>Red</option></datalist>"],
	["icon", "<svg><title>Icon</title><desc>A bell</desc><metadata>By Rin</metadata><path/></svg>"],
	["formula source", "<math><semantics><annotation>\\frac</annotation></semantics></math>"],
])("markup that no browser shows stays out of the text: %s", (_, markup) => {
	expect(extractMainContent(cheerio.load(`<p>Before${markup} after</p>`))).toBe("Before after");
});

test("words drawn in a chart, a formula and an element named like a description are text", () => {
	const $ = cheerio.load(
		"<svg><text>Songs per year</text></svg> <math><mi>x</mi></math> <desc>shown</desc>",
	);
	expect(extractMainContent($)).toBe("Songs per year x shown");
});

test("a short teaser yields to a substantially longer body but focused articles stay pinned", () => {
	const rest = "y".repeat(110);
	for (const attribute of [
		'role="main"',
		'class="post-content"',
		'class="entry-content"',
		'class="article-content"',
		'id="content"',
		'id="main"',
		'class="main-content"',
	]) {
		expect(extractMainContent(cheerio.load(`<div ${attribute}>intro</div><p>${rest}</p>`))).toBe(
			"intro",
		);
	}
	const extract = (size: number, tail: number) =>
		extractMainContent(
			cheerio.load(`<article>${"x".repeat(size)}</article><p>${"y".repeat(tail)}</p>`),
		);
	expect(extract(99, 99)).toBe(`${"x".repeat(99)} ${"y".repeat(99)}`);
	expect(extract(99, 98)).toBe("x".repeat(99));
	expect(extract(100, 110)).toBe("x".repeat(100));
});

test("media identity includes kind, normalizes srcset and ignores inert templates", () => {
	const html = `<template><img src="/unused"></template><img srcset=" , a.png, ./a.png 2x, b.png 3x, data:image/png;base64,QQ== 4x">
 <img src="./b.png"><video><source src="a.png"></video><audio src="a.png"></audio>`;
	expect(extractMediaCount(cheerio.load(html), "https://example.com/")).toBe(5);
	const capped = `${'<img src="a">'.repeat(999)}<img src="b" srcset="c 1x"><audio src="d"></audio>`;
	expect(extractMediaCount(cheerio.load(capped), "https://example.com/")).toBe(2);
});

test("a source counts only directly in its picture or player, as in the browser", () => {
	const source = (name: string) => `<source src="${name}" srcset="${name}">`;
	const html = ["picture", "video", "audio"].map(
		(tag) => `<${tag}>${source(`/${tag}`)}<div>${source("/unused")}</div></${tag}>`,
	);
	expect(extractMediaCount(cheerio.load(html.join("")), "https://example.com/")).toBe(3);
});

test("metadata falls back from document fields to Open Graph to the first heading", () => {
	const heading = "<h1> first </h1><h1>second</h1>";
	const graph =
		'<meta property="og:title" content=" card "><meta property="og:description" content=" preview ">';
	expect(extractMetadata(cheerio.load(heading)).title).toBe("first");
	expect(extractMetadata(cheerio.load(graph + heading))).toEqual({
		title: "card",
		description: "preview",
		robots: { noindex: false, nofollow: false },
	});
	expect(
		extractMetadata(
			cheerio.load(
				`<title> page </title><meta name="description" content=" full ">${graph}${heading}`,
			),
		),
	).toMatchObject({ title: "page", description: "full" });
});

test.each([
	["<title>Song</title><title>Second</title>", "Song"],
	['<meta property="og:title" content="Card">', "Card"],
	["", "Heading"],
])("only the first HTML title precedes fallback metadata with %s", (head, title) => {
	const $ = cheerio.load(
		`<head>${head}</head><body><svg><title>Play icon</title></svg><h1>Heading</h1></body>`,
	);
	expect(extractMetadata($).title).toBe(title);
});

test.each(["Description", "DESCRIPTION"])("reads <meta name=%s> before Open Graph", (name) => {
	const $ = cheerio.load(
		`<meta property="og:description" content="Card"><meta name="${name}" content="Hand made shoes">`,
	);
	expect(extractMetadata($).description).toBe("Hand made shoes");
});

test("a title is one line as in the browser, and a blank description yields to Open Graph", () => {
	const $ = cheerio.load(
		'<title>\n\tHatsune\n\tMiku\u00a0\u00a039 </title><meta name="description" content=" "><meta property="og:description" content="Card">',
	);
	expect(extractMetadata($)).toMatchObject({
		title: "Hatsune Miku\u00a0\u00a039",
		description: "Card",
	});
});

test("a heading that names the page reads as it is shown", () => {
	const $ = cheerio.load(
		"<h1><svg><title>Logo</title></svg>Hatsune<br>Miku<span hidden>39</span></h1>",
	);
	expect(extractMetadata($).title).toBe("Hatsune Miku");
});

test("a title that the parser moves to the body names the page and stays out of its text", () => {
	const $ = cheerio.load('<img src="logo.png"><title>Shop</title><h1>Shoes</h1>');
	expect($("body title").text()).toBe("Shop");
	expect(extractMetadata($).title).toBe("Shop");
	expect(extractMainContent($)).toBe("Shoes");
});

test("empty media attributes do not resolve to the page or exhaust the candidate budget", () => {
	const html = `${'<img src="  ">'.repeat(1000)}<img src="cover.png"><audio src="track.mp3"></audio>`;
	expect(extractMediaCount(cheerio.load(html), "https://example.com/song")).toBe(2);
});

test("a descriptor-free srcset preserves URL commas and counts only unique candidates", () => {
	const $ = cheerio.load(
		'<img src="http://example.org/a" srcset="a, b, a, data:image/png;base64,QQ== 2x"><audio src="  "></audio><video src="blob:temp"></video>',
	);
	expect(extractMediaCount($, "http://example.org/")).toBe(3);
});

test("candidate length outranks focus, and focus breaks exact ties only", () => {
	for (const markup of [
		"<article>first</article><article>other</article>",
		"<article>first</article><main>tiny</main>",
		"<main>first</main><main>other</main>",
		'<div class="content">first</div><article>tiny</article>',
	]) {
		expect(extractMainContent(cheerio.load(markup))).toBe("first");
	}
	expect(
		extractMainContent(cheerio.load('<div class="content">broad</div><main>focus</main>')),
	).toBe("focus");
});

test("a body inside a hidden document has no text", () => {
	expect(
		extractMainContent(cheerio.load('<html style="display:none"><body>hidden</body></html>')),
	).toBe("");
});

test("a page class on the body does not outrank the article inside", () => {
	const $ = cheerio.load(
		'<body class="content">Buy tickets now<main>The concert is on Friday</main></body>',
	);
	expect(extractMainContent($)).toBe("The concert is on Friday");
});

test("the node budget includes the body and skipped descendants", () => {
	const html = (size: number) => cheerio.load(`<aside>${"<!-- -->".repeat(size)}</aside>`);
	expect(extractMainContent(html(49998))).toBe("");
	expect(() => extractMainContent(html(49999))).toThrow("50000 nodes");
});
