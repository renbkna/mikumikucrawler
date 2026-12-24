import type { DocumentLink } from "../shared/links.js";
import type { WorkLease } from "./utils/WorkPermitPool.js";

/** The body of a page in the form in which its kind is read. */
export type AcquiredDocument =
	| {
			kind: "html";
			source: string;
			/** The source without the text that the page's styles hide, if they hide any. */
			analysisHtml?: string;
			/** Written in XML syntax, where a slash closes any element. */
			xhtml: boolean;
	  }
	| { kind: "json"; source: string }
	| {
			kind: "pdf";
			bytes: Uint8Array;
			/** Gives up the place among the PDFs that are held in memory. The receiver owes this call. */
			release: WorkLease;
	  };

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
