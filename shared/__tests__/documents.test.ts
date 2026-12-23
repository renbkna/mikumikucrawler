import { expect, test } from "bun:test";
import { documentKind, parseContentType } from "../documentKind";
import { documentLinks, resolveDocumentBase } from "../links";
import { hiddenInlineStyle } from "../reading";

test("acquisition, extraction and inspection agree on response media types", () => {
	for (const [type, kind] of [
		["text/html", "html"],
		["application/xhtml+xml", "html"],
		["application/json", "json"],
		["application/ld+json", "json"],
		["application/pdf", "pdf"],
		["text/plain", null],
		["application/xml", null],
		["application/jsonp", null],
		["application/ld+json-seq", null],
		["", null],
	] as const) {
		expect(documentKind(type), type).toBe(kind);
		expect(documentKind(`  ${type.toUpperCase()} ; charset=utf-8`), type).toBe(kind);
	}
});

// Cases from https://fetch.spec.whatwg.org/#concept-header-extract-mime-type and Chromium's reading of quotes.
test.each([
	["text/html;charset=gbk, text/html", "text/html", "gbk"],
	["text/html, TEXT/HTML; Charset=UTF-8", "text/html", "UTF-8"],
	["text/html;charset=gbk, text/html;charset=utf-8", "text/html", "utf-8"],
	["text/plain;charset=gbk, text/html", "text/html", ""],
	["text/html;charset=gbk, */*, , broken", "text/html", "gbk"],
	['text/html; title="a, text/plain; b"; charset="utf-8"', "text/html", "utf-8"],
	["text/html; charset='utf-8'", "text/html", "utf-8"],
	["", "", ""],
])("reads the Content-Type %j", (value, mediaType, charset) => {
	expect(parseContentType(value)).toEqual({ mediaType, charset });
});

const page = "https://example.com/docs/index.html";
function read(
	anchors: { href: string; rel?: string }[],
	base = page,
	onMalformed?: (error: unknown) => void,
) {
	return documentLinks(anchors, base, (anchor, name) => anchor[name], onMalformed);
}

test("document base, malformed links and duplicate rel tokens preserve discovery order", () => {
	const base = resolveDocumentBase(page, "../articles/");
	expect(resolveDocumentBase(page, "http://[")).toBe(page);
	const errors: unknown[] = [];
	const anchors = [
		{ href: "" },
		{ href: "http://[" },
		{ href: "story#first", rel: "ugc" },
		{ href: "next", rel: "noopener\tNoFollow\nexternal" },
		{ href: "story#second", rel: "not-nofollow" },
		{ href: "story#third", rel: "nofollow" },
		{ href: "last", rel: "UGC" },
		{ href: "open", rel: "ugc-link" },
	];
	const expected = [
		{ url: "https://example.com/articles/story", nofollow: false },
		{ url: "https://example.com/articles/next", nofollow: true },
		{ url: "https://example.com/articles/last", nofollow: true },
		{ url: "https://example.com/articles/open", nofollow: false },
	];
	expect(read(anchors, base, (error) => errors.push(error)).links).toEqual(expected);
	expect(errors).toHaveLength(1);
	expect(read(anchors, base).links).toEqual(expected);
});

test("the 1000-anchor cap counts duplicate candidates and signals only actual truncation", () => {
	const anchors = Array.from({ length: 999 }, () => ({ href: "/a" }));
	anchors.push({ href: "/b" });
	const atLimit = read(anchors);
	expect(atLimit.truncated).toBe(false);
	expect(atLimit.links.map((link) => link.url)).toEqual([
		"https://example.com/a",
		"https://example.com/b",
	]);
	expect(read([...anchors, { href: "/c" }])).toEqual({ ...atLimit, truncated: true });
});

test("reading copies exclude hidden declarations with spaces and priority but retain translucent text", () => {
	for (const declaration of [
		"display : none",
		"visibility : hidden",
		"visibility : collapse",
		"opacity : 0",
		"opacity:0.00",
	]) {
		expect(
			hiddenInlineStyle(`color:red; ${declaration.toUpperCase()} ! important ; font-size:12px`),
			declaration,
		).toBe(true);
	}
	for (const visible of [
		"opacity:0.15",
		"opacity:0.01!important",
		"--display:none",
		"visibility:visible",
		"display:none-block",
		"color:transparent",
	]) {
		expect(hiddenInlineStyle(visible), visible).toBe(false);
	}
});
