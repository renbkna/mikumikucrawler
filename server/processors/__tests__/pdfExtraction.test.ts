import { describe, expect, mock, spyOn, test } from "bun:test";
import * as url from "node:url";
import { PAGE_TEXT_LIMITS } from "../../../shared/contracts/index.js";
import { cjkFont, pdfDocument, pdfPage, standardFont } from "../../__tests__/pdfFixture.js";
import { PDF_CONSTANTS } from "../../constants.js";
import { extractPdf, readPdfDocument } from "../pdfExtraction.js";

interface FakeItem {
	str: string;
	hasEOL: boolean;
}
type FakeText = ReadableStream<{ items: FakeItem[] }>;

/** A parsed document whose pages hold the given text items, for limits no small file can reach. */
function read(document: {
	numPages: number;
	getPage?: (number: number) => Promise<{ streamTextContent(): FakeText; cleanup?(): void }>;
	getMetadata?: () => Promise<unknown>;
}) {
	return readPdfDocument({ getMetadata: async () => null, ...document } as never);
}

/** Lines of text as pdf.js delivers them. */
const lines = (...texts: string[]): FakeItem[] => texts.map((str) => ({ str, hasEOL: true }));

function pages(contents: FakeItem[][], cleanup: (number: number) => void) {
	return {
		numPages: contents.length,
		getPage: async (number: number) => ({
			streamTextContent: (): FakeText =>
				new ReadableStream({
					start(controller) {
						controller.enqueue({ items: contents[number - 1] ?? [] });
						controller.close();
					},
				}),
			cleanup: () => cleanup(number),
		}),
	};
}

test("bytes without a PDF header are refused before pdf.js sees them", async () => {
	await expect(extractPdf(Buffer.from("<html>not a PDF</html>"))).rejects.toThrow(
		"Invalid PDF header",
	);
});

// Implementation note on the file header in the PDF Reference: it may begin anywhere in the first 1024 bytes.
test.each([
	["a line break", "\r\n"],
	["the end of a mail header", "Content-Type: application/pdf\r\n\r\n"],
	["as many bytes as viewers skip", "x".repeat(1019)],
])("a PDF behind %s is read", async (_, lead) => {
	const file = Buffer.concat([Buffer.from(lead), pdfDocument([pdfPage("Miku")])]);
	expect((await extractPdf(new Uint8Array(file))).mainContent).toBe("Miku");
});

test("a file that mentions a PDF header further in is refused", async () => {
	const file = Buffer.concat([Buffer.alloc(1024, "x"), pdfDocument([pdfPage("Miku")])]);
	await expect(extractPdf(new Uint8Array(file))).rejects.toThrow("Invalid PDF header");
});

const readFile = (...document: Parameters<typeof pdfDocument>) =>
	extractPdf(new Uint8Array(pdfDocument(...document)));

test.each([
	["90ms-RKSJ-H", "Japan1", "8f8989b9837e834e", "初音ミク"],
	["UniJIS-UCS2-H", "Japan1", "521d97f330df30af", "初音ミク"],
	["GBK-EUC-H", "GB1", "d6d0b9fa", "中国"],
	["Identity-H", "Japan1", "03db03ab", "ミク"],
])("text in the named character map %s of %s is read", async (encoding, ordering, hex, text) => {
	const { mainContent } = await readFile([`BT /F1 12 Tf 72 700 Td <${hex}> Tj ET`], {
		fonts: { F1: cjkFont(encoding, ordering) },
	});
	expect(mainContent).toBe(text);
});

test("a PDF is read where the system separates folders with backslashes", async () => {
	const { fileURLToPath } = url;
	using windows = spyOn(url, "fileURLToPath").mockImplementation((file) =>
		fileURLToPath(file).replaceAll("/", "\\"),
	);
	expect((await readFile(["BT /F1 12 Tf 72 700 Td (Miku) Tj ET"])).mainContent).toBe("Miku");
	expect(windows).toHaveBeenCalled();
});

/** Text in Helvetica (F1) and Helvetica-Bold (F2), 12 points high unless a case says otherwise. */
test.each([
	["a drop cap", "/F2 36 Tf 72 700 Td (O) Tj /F1 12 Tf (nce upon a time) Tj", "Once upon a time"],
	[
		"a drop cap over two lines",
		"/F2 36 Tf 72 676 Td (O) Tj /F1 12 Tf 28 24 Td (nce upon) Tj 0 -14 Td (a time) Tj",
		"Once upon a time",
	],
	["small capitals", "/F1 12 Tf 72 700 Td (I) Tj /F1 9 Tf (NTRODUCTION) Tj", "INTRODUCTION"],
	["a bold syllable", "/F2 12 Tf 72 700 Td (Crypto) Tj /F1 12 Tf (graphy) Tj", "Cryptography"],
	["a kerned font change", "/F1 12 Tf 72 700 Td (T) Tj /F2 12 Tf 6 0 Td (okyo) Tj", "Tokyo"],
	[
		"a lowered digit",
		"/F1 12 Tf 72 700 Td (H) Tj /F1 8 Tf -3 Ts (2) Tj /F1 12 Tf 0 Ts (O) Tj",
		"H2O",
	],
	["a turned page", "/F1 12 Tf 0 1 -1 0 100 100 Tm (Up) Tj /F2 12 Tf (ward) Tj", "Upward"],
])("a word with %s stays whole", async (_, drawing, text) => {
	expect((await readFile([`BT ${drawing} ET`])).mainContent).toBe(text);
});

test.each([
	["placed apart", "72 700 Td (Hello) Tj 60 0 Td (World) Tj", "Hello World"],
	["in bold", "72 700 Td (some ) Tj /F2 12 Tf (bold) Tj /F1 12 Tf ( text) Tj", "some bold text"],
	["on two lines", "72 700 Td (first) Tj 0 -14 Td (second) Tj", "first second"],
	["under a heading", "/F2 18 Tf 72 700 Td (Title) Tj /F1 12 Tf 0 -20 Td (body) Tj", "Title body"],
	["drawn right to left", "300 700 Td (right) Tj -228 0 Td (left) Tj", "right left"],
	[
		"drawn right to left on a turned page",
		"0 1 -1 0 100 300 Tm (right) Tj 0 1 -1 0 100 100 Tm (left) Tj",
		"right left",
	],
])("words %s stay separate", async (_, drawing, text) => {
	expect((await readFile([`BT /F1 12 Tf ${drawing} ET`])).mainContent).toBe(text);
});

test("vertical text continues down its column, across a change of size, and separates columns", async () => {
	const { mainContent } = await readFile(
		["BT /F1 12 Tf 300 700 Td <8f89> Tj /F1 14 Tf <89b9> Tj /F1 12 Tf -20 0 Td <837e834e> Tj ET"],
		{ fonts: { F1: cjkFont("90ms-RKSJ-V", "Japan1") } },
	);
	expect(mainContent).toBe("初音 ミク");
});

test.each([
	// The page shows two words from right to left, אב and גדהו. The first half of the second is bold.
	["from the left", "72 700 Td (fe) Tj /F2 12 Tf (dc) Tj /F1 12 Tf ( ba) Tj", "אב גדהו"],
	["from the right", "100 700 Td (ba) Tj /F2 12 Tf -30 0 Td (dc) Tj", "אב גד"],
	["from the right, unbroken", "100 700 Td (ba) Tj /F2 12 Tf -13.34 0 Td (dc) Tj", "אבגד"],
])("Hebrew drawn %s joins only what belongs together", async (_, drawing, text) => {
	const letters = "אבגדהו";
	const { mainContent } = await readFile([`BT /F1 12 Tf ${drawing} ET`], {
		fonts: { F1: standardFont("Helvetica", letters), F2: standardFont("Helvetica-Bold", letters) },
	});
	expect(mainContent).toBe(text);
});

/** Marked text, as browsers draw every letter whose shape the font names instead of the letter. */
const marked = (text: string) => `/Span << /ActualText (x) >> BDC (${text}) Tj EMC`;

// Browsers draw every line from left to right. F1 holds the letters of the case, F2 has the Latin ones.
test.each([
	["Arabic letter shapes", "ﺎﺒﺣﺮﻣ", `(.) Tj ${Array.from("abcde", marked).join(" ")}`, "مرحبا."],
	["the shape of two joined letters", "ﻢﻼﺳ", Array.from("abc", marked).join(" "), "سلام"],
	[
		"an English word and a number in Hebrew",
		"אבגד",
		"(.dc) Tj /F2 12 Tf ( CD) Tj /F1 12 Tf ( ) Tj /F2 12 Tf (39) Tj /F1 12 Tf ( ba) Tj",
		"אב CD 39 גד.",
	],
	[
		"two Hebrew words in English",
		"אבגד",
		`/F2 12 Tf (The words [) Tj /F1 12 Tf ${marked("dc")} ( ) Tj ${marked("ba")} /F2 12 Tf (] mean hello) Tj`,
		"The words [אב גד] mean hello",
	],
])("a line with %s is saved in reading order", async (_, letters, drawing, text) => {
	const { mainContent } = await readFile([`BT /F1 12 Tf 72 700 Td ${drawing} ET`], {
		fonts: { F1: standardFont("Helvetica", letters), F2: standardFont("Helvetica-Bold") },
	});
	expect(mainContent).toBe(text);
});

// The Hebrew letters are drawn from "a" onwards, so (dcba) shows them in their order from the right.
test.each([
	[
		"an English page with labels in front of longer Hebrew",
		[
			"/F2 12 Tf 72 700 Td (The label comes first in every entry) Tj",
			"0 -20 Td (Name: ) Tj /F1 12 Tf (hgfe dcba) Tj",
			"/F2 12 Tf 0 -20 Td (1. ) Tj /F1 12 Tf (dcba) Tj",
		],
		"The label comes first in every entry Name: אבגד הוזח 1. אבגד",
	],
	[
		"a Hebrew page with a line that is mostly English",
		[
			"/F1 12 Tf 72 700 Td (dcba hgfe dcba hgfe dcba) Tj",
			"0 -20 Td (hgfe ) Tj /F2 12 Tf (Hatsune Miku) Tj /F1 12 Tf ( dcba) Tj",
		],
		"אבגד הוזח אבגד הוזח אבגד אבגד Hatsune Miku הוזח",
	],
])("the lines of %s all begin on the same side", async (_, drawings, text) => {
	const { mainContent } = await readFile([`BT ${drawings.join(" ")} ET`], {
		fonts: { F1: standardFont("Helvetica", "אבגדהוזח"), F2: standardFont("Helvetica-Bold") },
	});
	expect(mainContent).toBe(text);
});

test("text of a separate drawing object does not run into the text of its page", async () => {
	const { mainContent } = await readFile(
		["BT /F1 12 Tf 72 700 Td (Figure) Tj ET /X1 Do BT /F1 12 Tf 72 600 Td (caption) Tj ET /X2 Do"],
		{
			forms: {
				X1: "BT /F1 12 Tf 72 650 Td (axis) Tj ET",
				X2: "BT /F1 12 Tf 200 600 Td (legend) Tj ET",
			},
		},
	);
	expect(mainContent).toBe("Figure axis caption legend");
});

describe("PDF limits", () => {
	test("a document with too many pages is refused before its first page is read", async () => {
		const getPage = mock(async () => {
			throw new Error("page read");
		});
		await expect(read({ numPages: 1001, getPage })).rejects.toThrow(
			"PDF has too many pages (1001)",
		);
		expect(getPage).not.toHaveBeenCalled();
	});

	test("text beyond the byte limit is refused before another chunk is read", async () => {
		let cancelled = false;
		let reads = 0;
		const stream: FakeText = new ReadableStream(
			{
				pull(controller) {
					reads += 1;
					controller.enqueue({
						items: lines("a".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES + 1)),
					});
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		await expect(
			read({ numPages: 1, getPage: async () => ({ streamTextContent: () => stream }) }),
		).rejects.toThrow("PDF extracted text exceeds");
		expect(cancelled).toBe(true);
		expect(reads).toBe(1);
	});

	test("multibyte text and page breaks consume the same byte budget", async () => {
		const half = "é".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES / 4);
		await expect(read(pages([lines(half), lines(half)], () => {}))).rejects.toThrow("byte limit");
		const fits = await read(pages([lines(half), lines(half.slice(1))], () => {}));
		expect(Buffer.byteLength(fits.mainContent)).toBe(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES);
	});

	test.each([0, 1])(
		"empty text items across pages count, with %i over the limit",
		async (extra) => {
			const empty = Array(PDF_CONSTANTS.MAX_TEXT_ITEMS - 1).fill(lines("")[0]);
			const reading = read(pages([empty, lines("last", ...Array(extra).fill(""))], () => {}));
			if (extra) await expect(reading).rejects.toThrow("item limit");
			else expect((await reading).mainContent).toBe("last");
		},
	);

	test("the title is cut at the shared metadata limit without breaking a character", async () => {
		const Title = `  ${"🎵".repeat(PAGE_TEXT_LIMITS.metadataValueBytes)}  `;
		const { metadata } = await read({
			numPages: 0,
			getMetadata: async () => ({ info: { Title } }),
		});
		expect(metadata.title).toBe("🎵".repeat(PAGE_TEXT_LIMITS.metadataValueBytes / 4));
	});
});

// Search takes a word with an invisible mark for two words.
test("a title and a subject lose the invisible marks for line breaks, as in HTML", async () => {
	const { metadata } = await read({
		numPages: 0,
		getMetadata: async () => ({
			info: { Title: "Bundes\u00ADkanzler", Subject: "\uFEFFBundes\u200Btag " },
		}),
	});
	expect(metadata).toEqual({ title: "Bundeskanzler", description: "Bundestag" });
});

test("PDF text keeps page boundaries across empty pages, ignores empty items and releases each page", async () => {
	const released: number[] = [];
	const result = await read({
		...pages([lines("one", "", "two"), [], lines("三", "four")], (number) => released.push(number)),
		getMetadata: async () => ({ info: { Title: " Song ", Subject: " Notes " } }),
	});
	expect(result.mainContent).toBe("one two\n\n三 four");
	expect(result.analysis.wordCount).toBe(4);
	expect(result.metadata).toEqual({ title: "Song", description: "Notes" });
	expect(released).toEqual([1, 2, 3]);
});

test("damaged metadata cannot hide usable text, but a damaged page rejects the document", async () => {
	const damaged = async () => {
		throw new Error("damaged");
	};
	const readable = pages([lines("available")], () => {});
	expect(await read({ ...readable, getMetadata: damaged })).toMatchObject({
		mainContent: "available",
		metadata: { title: "", description: "" },
	});
	await expect(read({ numPages: 1, getPage: damaged })).rejects.toThrow("damaged");
	const torn: FakeText = new ReadableStream({
		start(controller) {
			controller.error(new Error("malformed page stream"));
		},
	});
	await expect(
		read({ numPages: 1, getPage: async () => ({ streamTextContent: () => torn }) }),
	).rejects.toThrow("malformed page stream");
});
