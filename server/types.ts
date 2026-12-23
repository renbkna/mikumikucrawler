import type { DocumentLink } from "../shared/links.js";

export interface ContentAnalysis {
	wordCount: number;
	readingTime: number;
	/** ISO 639-1 code, or "unknown" when detection is inconclusive. */
	language: string;
}

/** What a page or its server asks of crawlers. */
export interface RobotsDirectives {
	noindex: boolean;
	nofollow: boolean;
}

export interface ProcessedContent {
	mainContent: string;
	/** Empty where the document says nothing, and within the limits of the crawl contract. */
	metadata: { title: string; description: string };
	robots: RobotsDirectives;
	analysis: ContentAnalysis;
	mediaCount: number;
	links: DocumentLink[];
}

export type ContentProcessingResult =
	{ type: "processed"; content: ProcessedContent } | { type: "failed"; message: string };
