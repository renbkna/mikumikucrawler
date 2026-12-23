import { describe, expect, spyOn, test } from "bun:test";
import { silentLogger } from "../../__tests__/runtimeFixture.js";
import { processContent } from "../ContentProcessor.js";
import { maxProcessableDocumentBytes } from "../contentTypes.js";
import * as extraction from "../extractionUtils.js";
import { extractHtml } from "../htmlExtraction.js";

/**
 * CONTRACT: ContentProcessor.processContent
 *
 * Input: document bytes or text, URL, content type and media-counting policy
 * Output: { type: "processed", content } or { type: "failed", message }
 *
 * Dispatch rules:
 *   - text/html/application/xhtml+xml → HTML extraction pipeline (main content, metadata, links, media count, analysis)
 *   - application/json → JSON processing (lossless document text, decoded string roots)
 *   - application/pdf → PDF extraction (text extraction, metadata)
 *   - other → failed (callers only process supported document types)
 *
 * Error contract:
 *   - processing errors and PDF parse failures → failed with the cause's message
 *   - caller aborts propagate after owned processing resources settle
 */

const processTestContent = (content: string | Buffer, url: string, contentType: string) =>
	processContent(content, url, contentType, { countMedia: true }, silentLogger);

async function processOk(content: string | Buffer, url: string, contentType: string) {
	const result = await processTestContent(content, url, contentType);
	if (result.type !== "processed") throw new Error(`Expected processed content: ${result.message}`);
	return result.content;
}

async function processFailure(content: string | Buffer, url: string, contentType: string) {
	const result = await processTestContent(content, url, contentType);
	if (result.type !== "failed") throw new Error("Expected content processing to fail");
	return result.message;
}

describe("ContentProcessor dispatch contract", () => {
	test("propagates caller aborts instead of serializing a late processing result", async () => {
		const controller = new AbortController();
		controller.abort(new Error("item deadline"));

		await expect(
			processContent(
				"<html><main>late</main></html>",
				"https://example.com/late",
				"text/html",
				{ countMedia: true },
				silentLogger,
				controller.signal,
			),
		).rejects.toThrow("item deadline");
	});

	test.each([false, true])(
		"countMedia=%p controls both scanning and the reported count",
		async (countMedia) => {
			using scan = spyOn(extraction, "extractMediaCount");
			const source = '<main>Article</main><img src="/photo.png"><a href="/more">More</a>';
			const url = "https://example.com/";
			const expected = extractHtml({ source, url, contentType: "text/html", countMedia });
			expect(scan).toHaveBeenCalledTimes(countMedia ? 1 : 0);
			const result = await processContent(source, url, "text/html", { countMedia }, silentLogger);
			expect(result).toEqual({ type: "processed", content: expected });
			expect(result).toMatchObject({
				type: "processed",
				content: {
					mediaCount: countMedia ? 1 : 0,
					links: [{ url: "https://example.com/more", nofollow: false }],
				},
			});
		},
	);
	test("aborting busy HTML workers cannot leak a late reply into queued work", async () => {
		const controller = new AbortController();
		const html = `<main>${"<p>Long catalog entry</p>".repeat(3000)}</main>`;
		const busy = Array.from({ length: 2 }, () =>
			processContent(
				html,
				"https://shop.example/",
				"text/html",
				{ countMedia: false },
				silentLogger,
				controller.signal,
			),
		);
		const queued = processOk("<main>New document</main>", "https://fresh.example/", "text/html");
		// Let permit acquisition and the worker dispatch microtasks run,
		// then cancel before the next task can deliver a message.
		await Promise.resolve();
		await Promise.resolve();
		controller.abort(new Error("stop extraction"));
		for (const result of await Promise.allSettled(busy)) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected") expect(result.reason.message).toBe("stop extraction");
		}
		expect((await queued).mainContent).toBe("New document");
		expect(
			(await processOk("<main>Next</main>", "https://fresh.example/", "text/html")).mainContent,
		).toBe("Next");
	});
	test("HTML → extracts main content and populates analysis", async () => {
		const html = `<html><head><title>Test</title></head>
			<body><main><h1>Hello World</h1><p>Crawler test content here.</p></main></body></html>`;

		const result = await processOk(html, "https://example.com/test", "text/html");

		expect(result.mainContent).toContain("Hello World");
		expect(result.analysis.wordCount).toBeGreaterThan(0);
		expect(Array.isArray(result.links)).toBe(true);
		expect(result.mediaCount).toBe(0);
	});

	test.each(["b", "font", "span", "div"])(
		"a page that never closes its <%s> tags is read to the end",
		async (tag) => {
			const songs = Array.from({ length: 8000 }, (_, index) => `song${index}`);
			const html = `<h1>Songs</h1>${songs.map((song) => `<${tag} class=${song}> ${song}`).join("")} <img src="/cover.png"><a href="/next">next</a>`;

			const result = await processOk(html, "https://example.com/deep", "text/html");

			expect(result.mainContent).toBe(`Songs ${songs.join(" ")} next`);
			expect(result.links).toEqual([{ url: "https://example.com/next", nofollow: false }]);
			expect(result.mediaCount).toBe(1);
			expect(result.metadata.title).toStartWith("Songs");
		},
	);

	// Looking for the drawing or player around each of them would take many times the time limit.
	test("a page is read in time when thousands of elements sit below thousands of others", async () => {
		const inside = "<title></title><desc></desc><source src=/song>".repeat(9_500);
		const html = `<h1>Songs</h1><svg>${"<g>".repeat(20_000)}${inside}`;

		const result = await processOk(html, "https://example.com/deep", "text/html");

		expect(result.mainContent).toBe("Songs");
		expect(result.metadata.title).toBe("Songs");
		expect(result.mediaCount).toBe(0);
	});

	test("XHTML → uses the HTML extraction pipeline", async () => {
		const html = `<html><body><main>XHTML content</main><a href="/next">Next</a></body></html>`;

		const result = await processOk(
			html,
			"https://example.com/page",
			"application/xhtml+xml; charset=utf-8",
		);

		expect(result.mainContent).toBe("XHTML content");
		expect(result.links.map((link) => link.url)).toEqual(["https://example.com/next"]);
		expect(result.analysis.wordCount).toBeGreaterThan(0);
	});

	describe("XHTML is read as the XML it is", () => {
		const url = "https://example.com/manual/";
		const manual = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Manual</title><script src="/menu.js"/></head>
<body><nav><svg><title>Logo</title></svg></nav><h1>Welcome</h1><p>Caf&eacute;&nbsp;guide</p><div/>
<script><![CDATA[ if (a < b) run("hidden"); ]]></script><p><![CDATA[1 < 2]]></p>
<p><a href="chapter">Chapter one</a></p></body></html>`;

		test("self-closing elements end there, and entities and CDATA are text", async () => {
			const result = await processOk(manual, url, "application/xhtml+xml; charset=utf-8");
			expect(result.metadata.title).toBe("Manual");
			expect(result.mainContent).toBe("Welcome Café guide 1 < 2 Chapter one");
			expect(result.links.map((link) => link.url)).toEqual([`${url}chapter`]);
		});

		test("the same source sent as HTML follows the HTML rules", async () => {
			const result = await processOk(manual, url, "text/html");
			// There the slash means nothing, and the script swallows the page up to its next end tag.
			expect(result.mainContent).toBe("Chapter one");
		});

		test("markup without a body falls back to the HTML rules", async () => {
			const soup = "<title>Soup</title><p>One<p>Two <b>three";
			const result = await processOk(soup, url, "application/xhtml+xml");
			expect(result.metadata.title).toBe("Soup");
			expect(result.mainContent).toBe("One Two three");
		});
	});

	test.each(["text/html", "application/xhtml+xml"])(
		"a template supplies no links, media, title or rules to a page sent as %s",
		async (contentType) => {
			const row =
				'<h1>Row</h1><base href="/row/"/><meta name="robots" content="noindex,nofollow"/><meta name="description" content="Row"/><a href="row">Row</a><img src="row.png"/>';
			const page = `<html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=device-width"/></head><body>
<template>${row}<section><div>${row}</div><template><p>${row}</p></template></section></template>
<h1>Songs</h1><a href="chapter">Chapter</a><img src="cover.png"/></body></html>`;
			const result = await processOk(page, "https://example.com/", contentType);
			expect(result.links.map((link) => link.url)).toEqual(["https://example.com/chapter"]);
			expect(result.mediaCount).toBe(1);
			expect(result.metadata).toEqual({ title: "Songs", description: "" });
			expect(result.robots).toEqual({ noindex: false, nofollow: false });
			expect(result.mainContent).toBe("Songs Chapter");
		},
	);

	test("links in a shadow root that the page declares are followed", async () => {
		const page = `<site-menu><template shadowrootmode="open"><a href="songs">Songs</a>
<ul><li><a href="concerts">Concerts</a></li></ul><template><a href="row">Row</a></template></template></site-menu>`;
		const result = await processOk(page, "https://example.com/", "text/html");
		expect(result.links.map((link) => link.url)).toEqual([
			"https://example.com/songs",
			"https://example.com/concerts",
		]);
	});

	test("text and binary acquisitions have separate byte limits", () => {
		for (const kind of ["html", "json", null] as const)
			expect(maxProcessableDocumentBytes(kind)).toBe(2097152);
		expect(maxProcessableDocumentBytes("pdf")).toBe(52428800);
	});

	test("document buffers are decoded before HTML extraction and JSON root-string analysis", async () => {
		const url = "https://example.com/";
		const html = await processOk(Buffer.from("<main>雪</main>"), url, "text/html");
		expect(html.mainContent).toBe("雪");
		const json = await processOk(Buffer.from('  "雪"  '), url, "application/json");
		expect(json.mainContent).toBe("雪");
		expect(json.links).toEqual([]);
	});

	test("JSON → mainContent contains serialized data", async () => {
		const json = JSON.stringify({ key: "value", nested: { data: 123 } });

		const result = await processOk(json, "https://api.example.com/data", "application/json");

		expect(result.mainContent).toContain("value");
		expect(result.analysis.wordCount).toBeGreaterThan(0);
		expect(result.analysis.language).toBeDefined();
	});

	test("JSON dispatch normalizes media type casing and parameters", async () => {
		const result = await processOk(
			JSON.stringify({ key: "mixed-case" }),
			"https://api.example.com/data",
			"Application/JSON; Charset=UTF-8",
		);

		expect(result.mainContent).toContain("mixed-case");
		expect(result.analysis.wordCount).toBeGreaterThan(0);
	});

	test("JSON indexing preserves numeric lexemes, escapes, duplicate keys and long malformed input", async () => {
		for (const source of [
			'{"id":9007199254740993,"n":1e400,"n":0}',
			String.raw`{"value":"\u0041"}`,
			`"${"a".repeat(600)}`,
		]) {
			expect(
				(await processOk(source, "https://example.com/", "application/json")).mainContent,
			).toBe(source);
		}
	});
	test("JSON primitives preserve parsed values instead of truthy fallback", async () => {
		const [zero, bool, nil] = await Promise.all([
			processOk("0", "https://api.example.com/zero", "application/json"),
			processOk("false", "https://api.example.com/false", "application/json"),
			processOk("null", "https://api.example.com/null", "application/json"),
		]);

		expect(zero.mainContent).toBe("0");
		expect(bool.mainContent).toBe("false");
		expect(nil.mainContent).toBe("null");
	});

	test("JSON string roots and invalid JSON fallback do not gain extra quotes", async () => {
		const [stringRoot, invalid] = await Promise.all([
			processOk('"hello"', "https://api.example.com/string", "application/json"),
			processOk("not-json", "https://api.example.com/invalid", "application/json"),
		]);

		expect(stringRoot.mainContent).toBe("hello");
		expect(invalid.mainContent).toBe("not-json");
	});

	test("PDF with invalid data → failed", async () => {
		const message = await processFailure(
			Buffer.from("fake pdf content"),
			"https://example.com/doc.pdf",
			"Application/PDF; charset=binary",
		);

		expect(message).toBe("Invalid PDF header");
	});

	test("unsupported content type → failed", async () => {
		const message = await processFailure(
			"some binary data",
			"https://example.com/file.bin",
			"application/octet-stream",
		);

		expect(message).toContain("Unsupported content type");
	});

	test("PDF with valid minimal structure → extracts without errors", async () => {
		// Minimal valid PDF with text content
		const minimalPdf = Buffer.from(
			`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 12 Tf 100 700 Td (Hello World) Tj ET
endstream endobj
xref
0 5
0000000000 65535 f
0000000009 00000 n
0000000058 00000 n
0000000115 00000 n
0000000214 00000 n
trailer << /Root 1 0 R /Size 5 >>
startxref
308
%%EOF`,
			"binary",
		);

		const result = await processOk(minimalPdf, "https://example.com/test.pdf", "application/pdf");

		expect(result.mainContent).toContain("Hello World");
	}, 30_000);
});
