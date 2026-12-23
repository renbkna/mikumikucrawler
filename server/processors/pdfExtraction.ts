import { fileURLToPath } from "node:url";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PAGE_TEXT_LIMITS } from "../../shared/contracts/pageData.js";
import { truncateUtf8Text } from "../../shared/text.js";
import type { ProcessedContent } from "../types.js";
import { analyzeContent } from "./analysisUtils.js";
import { readPdfText } from "./pdfText.js";

// pdf.js reads these files by path when a document uses a font without including it. It refuses a
// folder that does not end in a slash, and on Windows the system's own paths end in a backslash.
const pdfjsData = (folder: string) =>
	`${fileURLToPath(new URL(folder, import.meta.resolve("pdfjs-dist/package.json")))}/`;

// Some servers put a few bytes in front of a PDF. Readers accept the header anywhere in this range.
const PDF_HEADER_WINDOW = 1024;

/**
 * Reads text and metadata from a PDF and consumes its bytes. Rejects a document beyond a limit.
 * Only a finished document releases what pdf.js holds. End the process to interrupt the work or
 * after a rejection.
 */
export async function extractPdf(bytes: Uint8Array): Promise<ProcessedContent> {
	if (!Buffer.from(bytes.subarray(0, PDF_HEADER_WINDOW)).includes("%PDF-"))
		throw new Error("Invalid PDF header");
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const loading = getDocument({
		// pdf.js refuses a Buffer, although it is a Uint8Array.
		data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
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
	const mainContent = await readPdfText(document);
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
