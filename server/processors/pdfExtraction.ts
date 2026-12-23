import { fileURLToPath } from "node:url";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api.js";
import { PAGE_TEXT_LIMITS } from "../../shared/contracts/pageData.js";
import { truncateUtf8Text } from "../../shared/text.js";
import { PDF_CONSTANTS } from "../constants.js";
import type { ProcessedContent } from "../types.js";
import { analyzeContent } from "./analysisUtils.js";

// pdf.js reads these files by path when a document uses a font without including it. It refuses a
// folder that does not end in a slash, and on Windows the system's own paths end in a backslash.
const pdfjsData = (folder: string) =>
	`${fileURLToPath(new URL(folder, import.meta.resolve("pdfjs-dist/package.json")))}/`;

// Some servers put a few bytes in front of a PDF. Readers accept the header anywhere in this range.
const PDF_HEADER_WINDOW = 1024;

/**
 * Reads text and metadata from a PDF and consumes its bytes. Rejects a document beyond a limit.
 * Only a finished document releases what pdf.js holds. End the thread to interrupt the work or
 * after a rejection.
 */
export async function extractPdf(bytes: Uint8Array): Promise<ProcessedContent> {
	if (!Buffer.from(bytes.subarray(0, PDF_HEADER_WINDOW)).includes("%PDF-"))
		throw new Error("Invalid PDF header");
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const loading = getDocument({
		data: bytes,
		cMapUrl: pdfjsData("cmaps"),
		cMapPacked: true,
		standardFontDataUrl: pdfjsData("standard_fonts"),
	});
	const processed = await readPdfDocument(await loading.promise);
	await loading.destroy();
	return processed;
}

export async function readPdfDocument(
	document: Pick<PDFDocumentProxy, "numPages" | "getPage" | "getMetadata">,
): Promise<ProcessedContent> {
	const mainContent = await readText(document);
	// Damaged metadata does not make the text unusable.
	const metadata = await document.getMetadata().catch(() => null);
	const info: { Title?: unknown; Subject?: unknown } = metadata?.info ?? {};
	return {
		mainContent,
		analysis: analyzeContent(mainContent),
		metadata: { title: cleanMetadata(info.Title), description: cleanMetadata(info.Subject) },
		mediaCount: 0,
		links: [],
	};
}

function cleanMetadata(value: unknown): string {
	return typeof value === "string"
		? truncateUtf8Text(value.trim(), PAGE_TEXT_LIMITS.metadataValueBytes)
		: "";
}

/**
 * Whether an item starts where the last one ended, give or take kerning. pdf.js starts a new item
 * at every font change, also inside a word. It reports the gaps and line ends it sees, but not
 * text that jumps back on its line or that comes from another drawing object.
 */
function continuesWord(item: TextItem, last: TextItem): boolean {
	if (item.dir !== last.dir) return false;
	// A right-to-left word grows to the left, so there the new item has to end at the last one.
	const [before, after] = item.dir === "rtl" ? [item, last] : [last, item];
	const [a, b, c, d, x, y] = before.transform;
	const [directionX, directionY, length, fontSize] =
		before.dir === "ttb"
			? [-c, -d, before.height, before.width]
			: [a, b, before.width, before.height];
	const scale = Math.hypot(directionX, directionY);
	const gapX = after.transform[4] - x - (directionX / scale) * length;
	const gapY = after.transform[5] - y - (directionY / scale) * length;
	const along = (gapX * directionX + gapY * directionY) / scale;
	const across = (gapX * directionY - gapY * directionX) / scale;
	return Math.abs(along) <= fontSize * 0.2 && Math.abs(across) <= fontSize;
}

/** The text of each item, with a space in front of it where the page separates words. */
async function* pageText(page: PDFPageProxy): AsyncGenerator<string> {
	const chunks: ReadableStream<TextContent> = page.streamTextContent();
	let last: TextItem | undefined;
	let lineEnded = false;
	for await (const { items } of chunks) {
		for (const item of items) {
			if (!("str" in item)) continue;
			if (item.str) {
				const joined =
					!last ||
					/\s$/.test(last.str) ||
					/^\s/.test(item.str) ||
					(!lineEnded && continuesWord(item, last));
				yield joined ? item.str : ` ${item.str}`;
				last = item;
				lineEnded = false;
			} else yield "";
			// An item without text can still end a line.
			lineEnded ||= item.hasEOL;
		}
	}
}

async function readText(document: Pick<PDFDocumentProxy, "numPages" | "getPage">): Promise<string> {
	if (document.numPages > PDF_CONSTANTS.MAX_PAGES)
		throw new Error(
			`PDF has too many pages (${document.numPages}). Maximum allowed: ${PDF_CONSTANTS.MAX_PAGES}`,
		);
	const parts: string[] = [];
	let textBytes = 0;
	let itemCount = 0;
	for (let number = 1; number <= document.numPages; number++) {
		const page = await document.getPage(number);
		let pageBreak = parts.length === 0 ? "" : "\n\n";
		for await (const text of pageText(page)) {
			itemCount += 1;
			if (itemCount > PDF_CONSTANTS.MAX_TEXT_ITEMS)
				throw new Error(`PDF text exceeds ${PDF_CONSTANTS.MAX_TEXT_ITEMS} item limit`);
			if (!text) continue;
			textBytes += pageBreak.length + Buffer.byteLength(text);
			if (textBytes > PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES)
				throw new Error(
					`PDF extracted text exceeds ${PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES} byte limit`,
				);
			parts.push(pageBreak, text);
			pageBreak = "";
		}
		page.cleanup();
	}
	return parts.join("");
}
