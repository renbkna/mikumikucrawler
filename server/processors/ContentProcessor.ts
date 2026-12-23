import type { CrawlOptions } from "../../shared/contracts/index.js";
import { documentKind } from "../../shared/documentKind.js";
import type { Logger } from "../config/logging.js";
import type { ContentProcessingResult, ProcessedContent } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { analyzeContent } from "./analysisUtils.js";
import { extractDocument } from "./extractionPool.js";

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
		let processed: ProcessedContent | null = null;
		const kind = documentKind(contentType);
		if (kind === "html") {
			const source = typeof content === "string" ? content : content.toString();
			processed = await extractDocument({ kind, source, url, contentType, countMedia }, signal);
		} else if (kind === "json") {
			processed = processJson(content);
		} else if (kind === "pdf") {
			const bytes = typeof content === "string" ? Buffer.from(content) : content;
			processed = await extractDocument({ kind, bytes }, signal);
		}
		signal?.throwIfAborted();
		if (!processed) throw new Error(`Unsupported content type for processing: ${contentType}`);
		return { type: "processed", content: processed };
	} catch (error) {
		signal?.throwIfAborted();
		const message = getErrorMessage(error);
		logger.error(`Content processing error for ${url}: ${message}`);
		return { type: "failed", message };
	}
}

function processJson(content: string | Buffer): ProcessedContent {
	const jsonString = typeof content === "string" ? content : content.toString();
	// Keep numeric lexemes and duplicate keys intact. Only string roots need decoding.
	let mainContent = jsonString;
	if (jsonString.trimStart().startsWith('"')) {
		try {
			mainContent = JSON.parse(jsonString);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			// Malformed JSON remains searchable as received.
		}
	}
	return {
		mainContent,
		analysis: analyzeContent(mainContent),
		metadata: {},
		mediaCount: 0,
		links: [],
	};
}
