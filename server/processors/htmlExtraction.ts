import { load } from "cheerio";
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
	countMedia: boolean;
}

export function extractHtml({ source, url, countMedia }: HtmlTask): ProcessedContent {
	const $ = load(source);
	const mainContent = extractMainContent($);
	return {
		mainContent,
		analysis: analyzeContent(mainContent),
		mediaCount: countMedia ? extractMediaCount($, url) : 0,
		links: processLinks($, url),
		metadata: extractMetadata($),
	};
}
