import type { CrawlOptions } from "../../shared/contracts/index.js";
import { documentKind } from "../../shared/documentKind.js";
import type { Logger } from "../config/logging.js";
import type { ContentProcessingResult } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { extractDocument } from "./extractionPool.js";
import type { ExtractionTask } from "./extractionWorker.js";

function extractionTask(
	content: string | Buffer,
	url: string,
	contentType: string,
	countMedia: boolean,
): ExtractionTask {
	const kind = documentKind(contentType);
	switch (kind) {
		case "html":
			return { kind, source: content.toString(), url, contentType, countMedia };
		case "json":
			return { kind, source: content.toString() };
		case "pdf":
			return { kind, bytes: typeof content === "string" ? Buffer.from(content) : content };
		case null:
			throw new Error(`Unsupported content type for processing: ${contentType}`);
	}
}

export async function processContent(
	content: string | Buffer,
	url: string,
	contentType: string,
	{ countMedia }: Pick<CrawlOptions, "countMedia">,
	logger: Logger,
	signal?: AbortSignal,
): Promise<ContentProcessingResult> {
	try {
		signal?.throwIfAborted();
		const task = extractionTask(content, url, contentType, countMedia);
		return { type: "processed", content: await extractDocument(task, signal) };
	} catch (error) {
		signal?.throwIfAborted();
		const message = getErrorMessage(error);
		logger.error(`Content processing error for ${url}: ${message}`);
		return { type: "failed", message };
	}
}
