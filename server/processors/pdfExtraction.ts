import { fileURLToPath } from "node:url";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PAGE_TEXT_LIMITS } from "../../shared/contracts/pageData.js";
import { truncateUtf8Text } from "../../shared/text.js";
import { PDF_CONSTANTS } from "../constants.js";
import type { ProcessedContent } from "../types.js";
import { analyzeContent } from "./analysisUtils.js";

// pdf.js reads these files by path when a document uses a font without including it.
const pdfjsData = (directory: string) =>
	fileURLToPath(new URL(directory, import.meta.resolve("pdfjs-dist/package.json")));

/**
 * Reads text and metadata from a PDF and consumes its bytes. Rejects a document beyond a limit.
 * Only a finished document releases what pdf.js holds. End the thread to interrupt the work or
 * after a rejection.
 */
export async function extractPdf(bytes: Uint8Array): Promise<ProcessedContent> {
	if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-")
		throw new Error("Invalid PDF header");
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const loading = getDocument({
		data: bytes,
		cMapUrl: pdfjsData("cmaps/"),
		cMapPacked: true,
		standardFontDataUrl: pdfjsData("standard_fonts/"),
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
		let pageHasText = false;
		for await (const chunk of page.streamTextContent()) {
			for (const item of chunk.items) {
				itemCount += 1;
				if (itemCount > PDF_CONSTANTS.MAX_TEXT_ITEMS)
					throw new Error(`PDF text exceeds ${PDF_CONSTANTS.MAX_TEXT_ITEMS} item limit`);
				if (!("str" in item) || item.str.length === 0) continue;

				const separator = parts.length === 0 ? "" : pageHasText ? " " : "\n\n";
				textBytes += Buffer.byteLength(separator) + Buffer.byteLength(item.str);
				if (textBytes > PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES)
					throw new Error(
						`PDF extracted text exceeds ${PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES} byte limit`,
					);
				parts.push(separator, item.str);
				pageHasText = true;
			}
		}
		page.cleanup();
	}
	return parts.join("");
}
