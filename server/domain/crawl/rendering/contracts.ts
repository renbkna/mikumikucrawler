export interface RenderedSnapshot {
	content: string;
	analysisHtml?: string;
	effectiveUrl: string;
}

interface DynamicRenderResult extends RenderedSnapshot {
	statusCode: number;
	contentType: string;
	xRobotsTag: string | null;
	retryAfter: string | null;
}

/** Every render outcome that settles the document, as opposed to falling back to a static fetch. */
export type DynamicDocumentAttempt =
	| { type: "success"; result: DynamicRenderResult }
	| { type: "consentBlocked"; message: string; statusCode: number }
	| { type: "policyBlocked"; message: string }
	| { type: "transportFailure"; message: string }
	| { type: "tooLarge"; statusCode: number }
	| { type: "unsupported"; contentType: string; statusCode: number };

export type RawDocument = { type: "raw"; response: Response; url: string };
export type DynamicRenderAttempt =
	| RawDocument
	| DynamicDocumentAttempt
	| {
			type: "staticFallback";
			reason: "renderer-unavailable" | "content-unavailable";
			targetUrl?: string;
	  };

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

/** The way to the document of a queued page. A refusal ends the attempt. */
export interface DocumentNavigation extends DocumentRequests {
	/** For the next navigation of a page that shows a document. A refusal keeps the document. */
	leave(): DocumentDeparture;
	/** Waits for something that pages share, such as a browser page, outside every time limit. */
	queued<T>(wait: () => Promise<T>): Promise<T>;
}

/** For a document that belongs to no crawl. */
export const unrestrictedNavigation: DocumentNavigation = {
	authorize() {},
	onRedirect() {},
	leave: () => ({ authorize() {}, onRedirect() {}, onArrival() {} }),
	queued: (wait) => wait(),
};

export interface DocumentRenderer {
	isEnabled(): boolean;
	render(
		url: string,
		signal?: AbortSignal,
		navigation?: DocumentNavigation,
		onDocumentStatus?: (statusCode: number) => void,
	): Promise<DynamicRenderAttempt>;
}

export interface CrawlRenderer extends DocumentRenderer {
	/** Returns what to tell the user when the browser cannot start. */
	initialize(signal?: AbortSignal): Promise<string | undefined>;
	close(): Promise<void>;
}
