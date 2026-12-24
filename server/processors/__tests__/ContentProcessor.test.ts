import { describe, expect, spyOn, test } from "bun:test";
import { silentLogger } from "../../__tests__/runtimeFixture.js";
import type { AcquiredDocument } from "../../types.js";
import { processContent } from "../ContentProcessor.js";
import { maxProcessableDocumentBytes } from "../contentTypes.js";
import * as extraction from "../extractionUtils.js";
import { extractHtml } from "../htmlExtraction.js";

/**
 * CONTRACT: ContentProcessor.processContent
 *
 * Input: a document by its kind, URL and media-counting policy
 * Output: { type: "processed", content } or { type: "failed", message }
 *
 * Dispatch rules:
 *   - html → HTML extraction pipeline (main content, metadata, links, media count, analysis)
 *   - json → JSON processing (lossless document text, decoded string roots)
 *   - pdf → PDF extraction (text extraction, metadata)
 *
 * Error contract:
 *   - processing errors and PDF parse failures → failed with the cause's message
 *   - caller aborts propagate after owned processing resources settle
 */

const html = (source: string, xhtml = false): AcquiredDocument => ({ kind: "html", source, xhtml });
const json = (source: string): AcquiredDocument => ({ kind: "json", source });
const pdf = (bytes: Uint8Array): AcquiredDocument => ({ kind: "pdf", bytes, release() {} });

const processTestContent = (document: AcquiredDocument, url = "https://example.com/") =>
	processContent(document, url, { countMedia: true }, silentLogger);

async function processOk(document: AcquiredDocument, url?: string) {
	const result = await processTestContent(document, url);
	if (result.type !== "processed") throw new Error(`Expected processed content: ${result.message}`);
	return result.content;
}

describe("ContentProcessor dispatch contract", () => {
	test("propagates caller aborts instead of serializing a late processing result", async () => {
		const controller = new AbortController();
		controller.abort(new Error("item deadline"));

		await expect(
			processContent(
				html("<html><main>late</main></html>"),
				"https://example.com/late",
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
			const expected = extractHtml({ source, xhtml: false, url, countMedia });
			expect(scan).toHaveBeenCalledTimes(countMedia ? 1 : 0);
			const result = await processContent(html(source), url, { countMedia }, silentLogger);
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
		const catalog = html(`<main>${"<p>Long catalog entry</p>".repeat(3000)}</main>`);
		const busy = Array.from({ length: 2 }, () =>
			processContent(
				catalog,
				"https://shop.example/",
				{ countMedia: false },
				silentLogger,
				controller.signal,
			),
		);
		const queued = processOk(html("<main>New document</main>"));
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
		expect((await processOk(html("<main>Next</main>"))).mainContent).toBe("Next");
	});
	test("HTML → extracts main content and populates analysis", async () => {
		const page = `<html><head><title>Test</title></head>
			<body><main><h1>Hello World</h1><p>Crawler test content here.</p></main></body></html>`;

		const result = await processOk(html(page));

		expect(result.mainContent).toContain("Hello World");
		expect(result.analysis.wordCount).toBeGreaterThan(0);
		expect(Array.isArray(result.links)).toBe(true);
		expect(result.mediaCount).toBe(0);
	});

	test.each(["b", "font", "span", "div"])(
		"a page that never closes its <%s> tags is read to the end",
		async (tag) => {
			const songs = Array.from({ length: 8000 }, (_, index) => `song${index}`);
			const page = `<h1>Songs</h1>${songs.map((song) => `<${tag} class=${song}> ${song}`).join("")} <img src="/cover.png"><a href="/next">next</a>`;

			const result = await processOk(html(page));

			expect(result.mainContent).toBe(`Songs ${songs.join(" ")} next`);
			expect(result.links).toEqual([{ url: "https://example.com/next", nofollow: false }]);
			expect(result.mediaCount).toBe(1);
			expect(result.metadata.title).toStartWith("Songs");
		},
	);

	// Looking for the drawing or player around each of them would take many times the time limit.
	test("a page is read in time when thousands of elements sit below thousands of others", async () => {
		const inside = "<title></title><desc></desc><source src=/song>".repeat(9_500);
		const page = `<h1>Songs</h1><svg>${"<g>".repeat(20_000)}${inside}`;

		const result = await processOk(html(page));

		expect(result.mainContent).toBe("Songs");
		expect(result.metadata.title).toBe("Songs");
		expect(result.mediaCount).toBe(0);
	});

	test("XHTML → uses the HTML extraction pipeline", async () => {
		const page = `<html><body><main>XHTML content</main><a href="/next">Next</a></body></html>`;

		const result = await processOk(html(page, true));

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
			const result = await processOk(html(manual, true), url);
			expect(result.metadata.title).toBe("Manual");
			expect(result.mainContent).toBe("Welcome Café guide 1 < 2 Chapter one");
			expect(result.links.map((link) => link.url)).toEqual([`${url}chapter`]);
		});

		test("the same source sent as HTML follows the HTML rules", async () => {
			const result = await processOk(html(manual), url);
			// There the slash means nothing, and the script swallows the page up to its next end tag.
			expect(result.mainContent).toBe("Chapter one");
		});

		test("markup without a body falls back to the HTML rules", async () => {
			const soup = "<title>Soup</title><p>One<p>Two <b>three";
			const result = await processOk(html(soup, true), url);
			expect(result.metadata.title).toBe("Soup");
			expect(result.mainContent).toBe("One Two three");
		});
	});

	test.each([
		["HTML", false],
		["XHTML", true],
	])(
		"a template supplies no links, media, title or rules to a page sent as %s",
		async (_, xhtml) => {
			const row =
				'<h1>Row</h1><base href="/row/"/><meta name="robots" content="noindex,nofollow"/><meta name="description" content="Row"/><a href="row">Row</a><img src="row.png"/>';
			const page = `<html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=device-width"/></head><body>
<template>${row}<section><div>${row}</div><template><p>${row}</p></template></section></template>
<h1>Songs</h1><a href="chapter">Chapter</a><img src="cover.png"/></body></html>`;
			const result = await processOk(html(page, xhtml));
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
		const result = await processOk(html(page));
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

	test("JSON → mainContent contains serialized data", async () => {
		const result = await processOk(json(JSON.stringify({ key: "value", nested: { data: 123 } })));

		expect(result.mainContent).toContain("value");
		expect(result.analysis.wordCount).toBeGreaterThan(0);
		expect(result.analysis.language).toBeDefined();
	});

	test("JSON indexing preserves numeric lexemes, escapes, duplicate keys and long malformed input", async () => {
		for (const source of [
			'{"id":9007199254740993,"n":1e400,"n":0}',
			String.raw`{"value":"\u0041"}`,
			`"${"a".repeat(600)}`,
		]) {
			expect((await processOk(json(source))).mainContent).toBe(source);
		}
	});
	test("JSON primitives preserve parsed values instead of truthy fallback", async () => {
		const [zero, bool, nil] = await Promise.all([
			processOk(json("0")),
			processOk(json("false")),
			processOk(json("null")),
		]);

		expect(zero.mainContent).toBe("0");
		expect(bool.mainContent).toBe("false");
		expect(nil.mainContent).toBe("null");
	});

	test("JSON string roots and invalid JSON fallback do not gain extra quotes", async () => {
		const [stringRoot, invalid] = await Promise.all([
			processOk(json('  "雪"  ')),
			processOk(json("not-json")),
		]);

		expect(stringRoot.mainContent).toBe("雪");
		expect(invalid.mainContent).toBe("not-json");
	});

	test("PDF with invalid data → failed", async () => {
		expect(await processTestContent(pdf(Buffer.from("fake pdf content")))).toEqual({
			type: "failed",
			message: "Invalid PDF header",
		});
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

		const result = await processOk(pdf(minimalPdf));

		expect(result.mainContent).toContain("Hello World");
	}, 30_000);
});
