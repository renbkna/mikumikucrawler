import { expect, test } from "bun:test";
import { decodeDocument } from "../documentDecoding.js";

const SCRIPT = `<script>${"window.dataLayer = [];\n".repeat(80)}</script>`;
const DECLARATION = '<meta charset="Shift_JIS">';
const NIHONGO = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);

const read = (head: string, contentType = "text/html") =>
	decodeDocument(
		Buffer.concat([Buffer.from(`<!DOCTYPE html><html><head>${head}`), NIHONGO]),
		contentType,
		"html",
	).endsWith("日本語");

test.each([
	["a long script", `${SCRIPT}${DECLARATION}`],
	["a long comment", `<!-- <body> ${"note ".repeat(300)} -->${DECLARATION}`],
	["a long style sheet", `<style>${"p > a { color: red }\n".repeat(80)}</style>${DECLARATION}`],
	["a title that mentions a tag", `${SCRIPT}<title>The <body> tag</title>${DECLARATION}`],
	["a description that holds markup", `${SCRIPT}<META content='<p>">' name=x>${DECLARATION}`],
	["a script that holds a tag", `${SCRIPT}<script>if (a<b) x("</p>")</SCRIPT >${DECLARATION}`],
	["an unknown label", `${SCRIPT}<meta charset="no-such-charset">${DECLARATION}`],
	[
		"links, in the older form",
		`${SCRIPT}<link rel="x" href='/a'><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">`,
	],
])("a declaration in the head counts after %s", (_, head) => {
	expect(read(head)).toBe(true);
});

test("a byte order mark and the HTTP charset outrank a late declaration", () => {
	const html = `<html><head>${SCRIPT}${DECLARATION}<title>雪</title>`;
	expect(decodeDocument(Buffer.from(html), "text/html; charset=utf-8", "html")).toBe(html);
	expect(decodeDocument(Buffer.from(`\ufeff${html}`), "text/html", "html")).toBe(html);
});

test.each([
	["in a script", `${SCRIPT}<script>frame.write('<meta charset="windows-1252">')</script>`],
	["in a comment", `${SCRIPT}<!-- <meta charset="windows-1252"> -->`],
	["in a title", `${SCRIPT}<title><meta charset="windows-1252"></title>`],
	["after the head", `${SCRIPT}</head><body><meta charset="windows-1252">`],
	["in a page without a body tag", `${SCRIPT}<p>Hello<textarea><meta charset="windows-1252">`],
	["in an unfinished comment", `${SCRIPT}<!-- <meta charset="windows-1252">`],
	["in an unfinished script", `${SCRIPT}<script><meta charset="windows-1252">`],
	["in an unfinished tag", `${SCRIPT}<link title="<meta charset='windows-1252'>`],
])("a late mention of another charset %s leaves an undeclared page in UTF-8", (_, before) => {
	const html = `<html><head>${before}雪`;
	expect(decodeDocument(Buffer.from(html), "text/html", "html")).toBe(html);
});

test("the search for a late declaration ends after 256 KiB", () => {
	const padding = (bytes: number) => `<script>${"a".repeat(bytes)}</script>`;
	expect(read(`${padding(255 * 1024)}${DECLARATION}`)).toBe(true);
	expect(read(`${padding(256 * 1024)}${DECLARATION}`)).toBe(false);
});

test("JSON that mentions a declaration stays in UTF-8", () => {
	const json = `{"example":"${"-".repeat(1100)}<meta charset=windows-1252>雪"}`;
	expect(decodeDocument(Buffer.from(json), "application/json", "json")).toBe(json);
});

test.each([
	["UTF-16LE", "", "fffe2200ea962200"],
	["UTF-16LE", "; charset=utf-8", "fffe2200ea962200"],
	["UTF-16BE", "; charset=utf-8", "feff002296ea0022"],
	["UTF-8", "; charset=windows-1252", "efbbbf22e99baa22"],
])(
	"a byte order mark for %s decides how JSON sent as application/json%s is read",
	(_, charset, hex) => {
		const bytes = Buffer.from(hex, "hex");
		expect(decodeDocument(bytes, `application/json${charset}`, "json")).toBe('"雪"');
	},
);

test("JSON without a byte order mark is read by its HTTP charset, and by UTF-8 when that is unknown", () => {
	const json = Buffer.from([0x22, 0x90, 0xe1, 0x22]);
	expect(decodeDocument(json, "application/json; charset=Shift_JIS", "json")).toBe('"雪"');
	expect(decodeDocument(Buffer.from('"雪"'), "application/json; charset=none", "json")).toBe(
		'"雪"',
	);
});
