import type { ProcessedContent } from "../types.js";
import { analyzeContent } from "./analysisUtils.js";

/** A JSON document is searchable as received. Only a top-level string is decoded. */
export function extractJson(source: string): ProcessedContent {
	// Parsing the rest would lose large numbers and duplicate keys.
	let mainContent = source;
	if (source.trimStart().startsWith('"')) {
		try {
			mainContent = JSON.parse(source);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			// Malformed JSON remains searchable as received.
		}
	}
	return {
		mainContent,
		analysis: analyzeContent(mainContent),
		metadata: { title: "", description: "" },
		robots: { noindex: false, nofollow: false },
		mediaCount: 0,
		links: [],
	};
}
