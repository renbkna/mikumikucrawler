import { expect, mock, test } from "bun:test";
import { PDF_CONSTANTS, REQUEST_CONSTANTS } from "../../../constants.js";
import type { DynamicRenderAttempt } from "../rendering/contracts.js";
import { answering, fetchPage, rendering } from "./fetchFixture.js";

const serving = (
	body: BodyInit | null,
	contentType: string,
	headers: Record<string, string> = {},
) => answering(() => new Response(body, { headers: { "content-type": contentType, ...headers } }));

const rendered = (
	page: { content: string; analysisHtml?: string; xRobotsTag?: string; xhtml?: boolean },
	contentType = "text/html",
): DynamicRenderAttempt => ({
	type: "success",
	result: {
		xhtml: false,
		effectiveUrl: "https://example.com/",
		statusCode: 200,
		contentType,
		xRobotsTag: null,
		...page,
	},
});

test.each([
	["text/html", { kind: "html", source: "<p>Miku</p>", xhtml: false }],
	["application/xhtml+xml; charset=utf-8", { kind: "html", source: "<p>Miku</p>", xhtml: true }],
	["Application/LD+JSON", { kind: "json", source: "<p>Miku</p>" }],
] as const)(
	"the text of a document sent as %s is read by its kind",
	async (contentType, document) => {
		const acquirePdfWork = mock(async () => () => {});
		expect(await fetchPage({ ...serving("<p>Miku</p>", contentType), acquirePdfWork })).toEqual({
			type: "success",
			document,
			effectiveUrl: "https://example.com/",
			statusCode: 200,
			contentType,
			contentLength: 11,
			xRobotsTag: null,
		});
		expect(acquirePdfWork).not.toHaveBeenCalled();
	},
);

test("a rendered page keeps its source, what its styles leave of it, and its robots header apart", async () => {
	// Two bytes for each kana more than a character.
	const content = "<main>ミク</main>";
	const analysisHtml = "<main>Reader</main>";
	const parts = rendering(rendered({ content, analysisHtml, xRobotsTag: "none" }));
	expect(await fetchPage(parts)).toEqual({
		type: "success",
		document: { kind: "html", source: content, analysisHtml, xhtml: false },
		effectiveUrl: "https://example.com/",
		statusCode: 200,
		contentType: "text/html",
		contentLength: 19,
		xRobotsTag: "none",
	});
});

test.each([true, false])(
	"a rendered XHTML page is read in the syntax its source is written in (XML: %s)",
	async (xhtml) => {
		const content = "<main>Miku</main>";
		const parts = rendering(rendered({ content, xhtml }, "application/xhtml+xml"));
		expect(await fetchPage(parts)).toMatchObject({
			document: { kind: "html", source: content, xhtml },
			contentType: "application/xhtml+xml",
		});
	},
);

test("a document that the browser leaves unread is read here, from where it was found", async () => {
	const parts = rendering({
		type: "raw",
		response: new Response('{"source":"raw-json"}', {
			headers: { "content-type": "application/json" },
		}),
		url: "https://example.com/data.json",
	});
	expect(await fetchPage(parts, { url: "https://example.com/landing" })).toMatchObject({
		type: "success",
		document: { kind: "json", source: '{"source":"raw-json"}' },
		effectiveUrl: "https://example.com/data.json",
		contentType: "application/json",
	});
});

test("a PDF arrives as its bytes and with its place among the PDFs in memory", async () => {
	const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0xff, 0x00]);
	const release = mock(() => {});
	const acquirePdfWork = mock(async () => release);
	const parts = serving(pdf, "Application/PDF; charset=binary");
	const result = await fetchPage({ ...parts, acquirePdfWork });
	if (result.type !== "success" || result.document.kind !== "pdf") throw new Error("No PDF");
	expect(Array.from(result.document.bytes)).toEqual(Array.from(pdf));
	expect(result.contentLength).toBe(pdf.length);
	expect(result.document.release).toBe(release);
	expect(acquirePdfWork).toHaveBeenCalledTimes(1);
	expect(release).not.toHaveBeenCalled();
});

test("a PDF that never gets its turn is cancelled unread, for the reason that ended the wait", async () => {
	const caller = new AbortController();
	for (const ending of ["the caller gave up", "pool unavailable"]) {
		const cancel = mock(() => {});
		const parts = {
			acquirePdfWork: async (signal?: AbortSignal) => {
				if (ending !== "pool unavailable") caller.abort(new Error(ending));
				signal?.throwIfAborted();
				throw new Error(ending);
			},
			...answering(
				() =>
					new Response(new ReadableStream({ cancel }), {
						headers: { "content-type": "application/pdf" },
					}),
			),
		};
		const request = ending === "pool unavailable" ? {} : { signal: caller.signal };
		await expect(fetchPage(parts, request)).rejects.toThrow(ending);
		expect(cancel).toHaveBeenCalledTimes(1);
	}
});

const interrupted = () =>
	new ReadableStream({
		pull: (controller) => controller.error(new Error("body disconnected")),
	});
test.each([
	[
		"is too large",
		() => serving("unused", "application/pdf", { "content-length": String(2 ** 40) }),
		{ type: "blocked", statusCode: 200, reason: "Response too large for https://example.com/" },
	],
	[
		"breaks off",
		() => serving(interrupted(), "application/pdf"),
		{ type: "transientFailure", statusCode: 200 },
	],
] as const)("a PDF that %s gives up its place", async (_, parts, result) => {
	const release = mock(() => {});
	expect(await fetchPage({ ...parts(), acquirePdfWork: async () => release })).toEqual(result);
	expect(release).toHaveBeenCalledTimes(1);
});

test("measures contentLength from the decoded response body instead of the header value", async () => {
	const content =
		"<html><body><main>This body is longer than the compressed header would imply.</main></body></html>";
	const parts = serving(content, "text/html", {
		"content-length": "12",
		"content-encoding": "gzip",
	});
	expect(await fetchPage(parts)).toMatchObject({
		type: "success",
		contentLength: Buffer.byteLength(content),
	});
});

const latin = Buffer.from("<meta charset=windows-1252><main>Café</main>", "latin1");
const utf8 = "<meta charset=windows-1252><main>雪</main>";
const json = '{"example":"<meta charset=windows-1252>雪"}';
test.each([
	[latin, "text/html", latin.toString("latin1")],
	[Buffer.from(utf8), "text/html;charset=UTF-8", utf8],
	[Buffer.from(utf8), "text/html; charset = 'UTF-8'", utf8],
	[Buffer.from(`\ufeff${utf8}`), "text/html;charset=windows-1252", utf8],
	[Buffer.from(json), "application/json", json],
	[
		Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80]),
		'text/html; charset="windows-1252"',
		"Café €",
	],
	[Buffer.from("snowman: ☃"), "text/html; charset=not-a-real-charset", "snowman: ☃"],
])(
	"text follows byte marks, transport charset and declarations in order: %#",
	async (bytes, contentType, source) => {
		expect(await fetchPage(serving(bytes, contentType))).toMatchObject({
			type: "success",
			document: { source },
			contentLength: bytes.length,
		});
	},
);

test("rejects unsupported static response types before buffering", async () => {
	const pull = mock(() => {});
	const cancel = mock(() => {});
	const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
	expect(await fetchPage(serving(body, "application/x-msdownload"))).toEqual({
		type: "unsupported",
		statusCode: 200,
		contentType: "application/x-msdownload",
	});
	expect(pull).not.toHaveBeenCalled();
	expect(cancel).toHaveBeenCalledTimes(1);
});

test("admits script-heavy HTML above 1 MiB without truncating it", async () => {
	const source = `<html><script>${" ".repeat(1536 * 1024)}</script><body>Video details</body></html>`;
	expect(await fetchPage(serving(source, "text/html"))).toMatchObject({
		type: "success",
		document: { source },
	});
});

const textLimit = REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES;
const pdfLimit = PDF_CONSTANTS.MAX_FILE_SIZE_MB * 1024 * 1024;
test.each([
	["text/html", textLimit + 1, "blocked"],
	["application/pdf", textLimit + 1, "success"],
	["application/pdf", pdfLimit + 1, "blocked"],
] as const)("%s that declares %i bytes: %s", async (contentType, length, type) => {
	const pull = mock((controller: ReadableStreamDefaultController) => controller.close());
	const body = new ReadableStream({ pull }, { highWaterMark: 0 });
	const parts = serving(body, contentType, { "content-length": String(length) });
	expect(await fetchPage(parts)).toMatchObject({ type, statusCode: 200 });
	// An oversized document is refused by its header alone.
	expect(pull).toHaveBeenCalledTimes(type === "blocked" ? 0 : 1);
});
