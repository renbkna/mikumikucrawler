import type { DocumentKind } from "../../shared/documentKind.js";
import { PDF_CONSTANTS, REQUEST_CONSTANTS } from "../constants.js";

export function maxProcessableDocumentBytes(kind: DocumentKind | null): number {
	return kind === "pdf"
		? PDF_CONSTANTS.MAX_FILE_SIZE_MB * 1024 * 1024
		: REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES;
}
