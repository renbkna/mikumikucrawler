import type { CrawlOptions } from "../../shared/contracts/index.js";
import type { Logger } from "../config/logging.js";
import type { AcquiredDocument, ContentProcessingResult } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { extractDocument } from "./extractionPool.js";
import type { ExtractionTask } from "./extractionWorker.js";

/** The part of a document that a worker reads. */
function extractionTask(
	document: AcquiredDocument,
	url: string,
	countMedia: boolean,
): ExtractionTask {
	switch (document.kind) {
		case "html": {
			const { kind, source, analysisHtml, xhtml } = document;
			return { kind, source: analysisHtml ?? source, xhtml, url, countMedia };
		}
		case "json":
			return document;
		case "pdf":
			return { kind: document.kind, bytes: document.bytes };
	}
}

export async function processContent(
	document: AcquiredDocument,
	url: string,
	{ countMedia }: Pick<CrawlOptions, "countMedia">,
	logger: Logger,
	signal?: AbortSignal,
): Promise<ContentProcessingResult> {
	try {
		signal?.throwIfAborted();
		const content = await extractDocument(extractionTask(document, url, countMedia), signal);
		return { type: "processed", content };
	} catch (error) {
		signal?.throwIfAborted();
		const message = getErrorMessage(error);
		logger.error(`Content processing error for ${url}: ${message}`);
		return { type: "failed", message };
	}
}
