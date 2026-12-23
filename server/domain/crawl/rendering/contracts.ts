export interface InitializeResult {
	dynamicEnabled: boolean;
	fallbackLog?: string;
}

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

export interface DocumentNavigation {
	/** Asked right before each request on the way to the document. A refusal ends the attempt. */
	authorize: DestinationAuthorizer;
	/** Asked instead once a document is shown and the page itself goes on. A refusal keeps it. */
	authorizeLeaving: DestinationAuthorizer;
	onRedirect(url: string): void;
	/** Waits for something that pages share, such as a browser page, outside every time limit. */
	queued<T>(wait: () => Promise<T>): Promise<T>;
}

/** For a document that belongs to no crawl. */
export const unrestrictedNavigation: DocumentNavigation = {
	authorize() {},
	authorizeLeaving() {},
	onRedirect() {},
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
	initialize(signal?: AbortSignal): Promise<InitializeResult>;
	close(): Promise<void>;
}
