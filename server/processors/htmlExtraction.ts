import { type CheerioAPI, load } from "cheerio";
import { adapter } from "parse5-htmlparser2-tree-adapter";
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

const MAX_ELEMENTS = 100_000;
const MAX_ATTRIBUTES = 500_000;

/**
 * Builds the tree of one document and stops at the limits. The HTML parser opens every unclosed
 * formatting element again in each new block, attributes included, so without limits a page of
 * 100 KB could take gigabytes. Text and comments are never repeated and need no limit here.
 */
function limitedTree(): typeof adapter {
	let elements = 0;
	let attributes = 0;
	return {
		...adapter,
		createElement(name, namespace, attrs) {
			elements += 1;
			attributes += attrs.length;
			if (elements > MAX_ELEMENTS) throw new Error(`HTML exceeds ${MAX_ELEMENTS} elements`);
			if (attributes > MAX_ATTRIBUTES) throw new Error(`HTML exceeds ${MAX_ATTRIBUTES} attributes`);
			return adapter.createElement(name, namespace, attrs);
		},
	};
}

function parse(source: string, contentType: string): CheerioAPI {
	if (isXhtml(contentType)) {
		// This parser creates one element per tag, so the size of the source limits its tree.
		// Strict XML mode would leave named entities such as &nbsp; undecoded.
		const $ = load(source, {
			xml: { xmlMode: false, recognizeSelfClosing: true, recognizeCDATA: true },
		});
		// Only the HTML parser adds a missing body, as pages with a wrong media type need.
		if ($("body").length > 0) return $;
	}
	return load(source, { treeAdapter: limitedTree() });
}

export function extractHtml({ source, url, contentType, countMedia }: HtmlTask): ProcessedContent {
	const $ = parse(source, contentType);
	const mainContent = extractMainContent($);
	const { robots, ...metadata } = extractMetadata($);
	return {
		mainContent,
		analysis: analyzeContent(mainContent),
		mediaCount: countMedia ? extractMediaCount($, url) : 0,
		links: processLinks($, url),
		metadata,
		robots,
	};
}
