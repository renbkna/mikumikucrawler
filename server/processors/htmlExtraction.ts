import { type CheerioAPI, load } from "cheerio";
import { isXhtml } from "../../shared/documentKind.js";
import type { ProcessedContent } from "../types.js";
import { analyzeContent } from "./analysisUtils.js";
import {
	extractMainContent,
	extractMediaCount,
	extractMetadata,
	processLinks,
} from "./extractionUtils.js";

export interface HtmlTask {
	source: string;
	url: string;
	contentType: string;
	countMedia: boolean;
}

function parse(source: string, contentType: string): CheerioAPI {
	if (isXhtml(contentType)) {
		// Strict XML mode would leave named entities such as &nbsp; undecoded.
		const $ = load(source, {
			xml: { xmlMode: false, recognizeSelfClosing: true, recognizeCDATA: true },
		});
		// Only the HTML parser adds a missing body, as pages with a wrong media type need.
		if ($("body").length > 0) return $;
	}
	return load(source);
}

export function extractHtml({ source, url, contentType, countMedia }: HtmlTask): ProcessedContent {
	const $ = parse(source, contentType);
	const mainContent = extractMainContent($);
	return {
		mainContent,
		analysis: analyzeContent(mainContent),
		mediaCount: countMedia ? extractMediaCount($, url) : 0,
		links: processLinks($, url),
		metadata: extractMetadata($),
	};
}
