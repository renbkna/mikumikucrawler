import { describe, expect, mock, test } from "bun:test";
import { PAGE_TEXT_LIMITS } from "../../../shared/contracts/index.js";
import { cjkFont, pdfDocument } from "../../__tests__/pdfFixture.js";
import { PDF_CONSTANTS } from "../../constants.js";
import { extractPdf, readPdfDocument } from "../pdfExtraction.js";

type FakeText = ReadableStream<{ items: Array<{ str: string }> }>;

/** A parsed document whose pages hold the given text items, for limits no small file can reach. */
function read(document: {
	numPages: number;
	getPage?: (number: number) => Promise<{ streamTextContent(): FakeText; cleanup?(): void }>;
	getMetadata?: () => Promise<unknown>;
}) {
	return readPdfDocument({ getMetadata: async () => null, ...document } as never);
}

const items = (...texts: string[]) => texts.map((str) => ({ str }));

function pages(contents: Array<Array<{ str: string }>>, cleanup: (number: number) => void) {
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

const readFile = (...document: Parameters<typeof pdfDocument>) =>
	extractPdf(new Uint8Array(pdfDocument(...document)));

test.each([
	["90ms-RKSJ-H", "Japan1", "8f8989b9837e834e", "初音ミク"],
	["UniJIS-UCS2-H", "Japan1", "521d97f330df30af", "初音ミク"],
	["GBK-EUC-H", "GB1", "d6d0b9fa", "中国"],
	["Identity-H", "Japan1", "03db03ab", "ミク"],
])("text in the named character map %s of %s is read", async (encoding, ordering, hex, text) => {
	const { mainContent } = await readFile([`BT /F1 12 Tf 72 700 Td <${hex}> Tj ET`], {
		F1: cjkFont(encoding, ordering),
	});
	expect(mainContent).toBe(text);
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
						items: items("a".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES + 1)),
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
		await expect(read(pages([items(half), items(half)], () => {}))).rejects.toThrow("byte limit");
		const fits = await read(pages([items(half), items(half.slice(1))], () => {}));
		expect(Buffer.byteLength(fits.mainContent)).toBe(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES);
	});

	test.each([0, 1])(
		"empty text items across pages count, with %i over the limit",
		async (extra) => {
			const empty = Array(PDF_CONSTANTS.MAX_TEXT_ITEMS - 1).fill({ str: "" });
			const reading = read(pages([empty, items("last", ...Array(extra).fill(""))], () => {}));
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

test("PDF text keeps page boundaries across empty pages, ignores empty items and releases each page", async () => {
	const released: number[] = [];
	const result = await read({
		...pages([items("one", "", "two"), [], items("三", "four")], (number) => released.push(number)),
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
	const readable = pages([items("available")], () => {});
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
