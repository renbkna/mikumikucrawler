import type { AcquisitionDeadline } from "../AcquisitionDeadline.js";

export interface RenderedSnapshot {
	content: string;
	analysisHtml?: string;
	/** Whether both are written in XML syntax. An XHTML page with shadow roots is written as HTML. */
	xhtml: boolean;
	effectiveUrl: string;
}

/** A shown document is always successful HTML. The renderer hands every other answer on unread. */
interface DynamicRenderResult extends RenderedSnapshot {
	statusCode: number;
	contentType: string;
	xRobotsTag: string | null;
}

/** Every render outcome that settles the document, as opposed to falling back to a static fetch. */
export type DynamicDocumentAttempt =
	| { type: "success"; result: DynamicRenderResult }
	| { type: "consentBlocked"; message: string; statusCode: number }
	| { type: "policyBlocked"; message: string }
	| { type: "transportFailure"; message: string }
	| { type: "tooManyRedirects" }
	| { type: "tooLarge"; statusCode: number }
	| { type: "unsupported"; contentType: string; statusCode: number };

export type RawDocument = { type: "raw"; response: Response; url: string };
export type DynamicRenderAttempt =
	| RawDocument
	| DynamicDocumentAttempt
	/** The browser is gone or showed nothing. `targetUrl` is where the page is, as far as known. */
	| { type: "staticFallback"; targetUrl: string };

// The pipeline authorizes crawl destinations; transports invoke this capability.
export type DestinationAuthorizer = (url: string, signal?: AbortSignal) => Promise<void> | void;

/** The requests on the way to one document. */
export interface DocumentRequests {
	/** Asked right before each of them leaves. */
	authorize: DestinationAuthorizer;
	onRedirect(url: string): void;
}

/** The requests of a page that goes on by itself. Until it arrives, the shown document counts. */
export interface DocumentDeparture extends DocumentRequests {
	/** The page is now what its requests led to, be it a document or a failure. */
	onArrival(): void;
}

/**
 * The way to the document of a queued page, and the one authority for its requests: a transport
 * without it could go anywhere. A refusal ends the attempt.
 */
export interface DocumentNavigation extends DocumentRequests {
	/** Lets the request for the queued page itself, and for nothing it leads to, reach localhost. */
	allowLocalhost: boolean;
	/** For the next navigation of a page that shows a document. A refusal keeps the document. */
	leave(): DocumentDeparture;
	/** Waits for something that pages share, such as a browser page, outside every time limit. */
	queued<T>(wait: () => Promise<T>): Promise<T>;
}

export interface DocumentRenderer {
	isEnabled(): boolean;
	/** The waits of `navigation` are already taken out of `deadline`. */
	render(
		url: string,
		navigation: DocumentNavigation,
		deadline: AcquisitionDeadline,
		onDocumentStatus?: (statusCode: number) => void,
	): Promise<DynamicRenderAttempt>;
}

export interface CrawlRenderer extends DocumentRenderer {
	/** Returns what to tell the user when the browser cannot start. */
	initialize(signal?: AbortSignal): Promise<string | undefined>;
	close(): Promise<void>;
}
