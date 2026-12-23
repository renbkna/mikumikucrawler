import { disposeResponseBody } from "../../../utils/responseBody.js";
import type { DocumentNavigation, DynamicRenderAttempt } from "./contracts.js";
import type { DynamicDocumentResponse, DynamicRouteResult } from "./pinnedBrowserNetwork.js";

type AbortedRoute = Extract<DynamicRouteResult, { type: "aborted" }>;

function classifyFailure(result: AbortedRoute, url: string): DynamicRenderAttempt {
	switch (result.reason) {
		case "policy":
		case "unsupported-method":
			return {
				type: "policyBlocked",
				message: result.message ?? `Dynamic document navigation denied for ${url}`,
			};
		case "request-budget":
			return {
				type: "policyBlocked",
				message: result.message ?? `Dynamic document request budget exhausted for ${url}`,
			};
		case "unsupported-content":
			return {
				type: "unsupported",
				contentType: result.contentType,
				statusCode: result.statusCode,
			};
		case "response-budget":
		case "response-too-large":
			return { type: "tooLarge", statusCode: result.statusCode ?? 0 };
		case "transport-failure":
			return {
				type: "transportFailure",
				message: result.message ?? `Dynamic document transport failed for ${url}`,
			};
	}
}

/**
 * What the crawled page's main frame shows, followed through redirects and the page's own
 * navigations. Routes report here while the page is being read.
 *
 * As in any browser, a navigation that is refused or ends in a download leaves the current
 * document in place. Only a navigation that fails, or that leads to a document the crawler reads
 * itself, takes its place.
 */
export class MainDocument {
	/** The response of the document shown last. Null before the first one and during a redirect. */
	response: DynamicDocumentResponse | null = null;
	/** An outcome that settles the page without reading it. */
	outcome: DynamicRenderAttempt | undefined;
	private shown: DynamicDocumentResponse | undefined;
	private redirectedTo: string | undefined;
	private refusal = Promise.withResolvers<void>();

	constructor(
		/** Where the main frame was last sent. */
		public url: string,
		private readonly navigation: DocumentNavigation,
		private readonly onStatus: (statusCode: number) => void,
		/** Reports after its end count for nothing. */
		private readonly pageLifetime: AbortSignal,
	) {}

	private get isSettled(): boolean {
		return this.outcome !== undefined || this.pageLifetime.aborted;
	}

	/** Settles once the page is next refused to leave the document it shows. */
	nextRefusal(): Promise<void> {
		return this.refusal.promise;
	}

	/** Asks the crawl whether the main frame may load `url` next. */
	authorize(url: string, signal?: AbortSignal): Promise<void> | void {
		return this.shown
			? this.navigation.authorizeLeaving(url, signal)
			: this.navigation.authorize(url, signal);
	}

	reportStatus(statusCode: number): void {
		if (!this.isSettled) this.onStatus(statusCode);
	}

	/** A redirect away from a shown document counts only once its destination is not refused. */
	reportRedirect(url: string): void {
		if (this.shown) this.redirectedTo = url;
		else this.navigation.onRedirect(url);
	}

	report(result: DynamicRouteResult, url: string): void {
		if (this.isSettled) {
			if (result.type === "raw") void disposeResponseBody(result.response);
			return;
		}
		if (this.shown && result.type === "aborted" && result.reason !== "transport-failure") {
			this.redirectedTo = undefined;
			this.response = this.shown;
			this.url = this.shown.url;
			this.reportStatus(this.shown.statusCode);
			this.refusal.resolve();
			this.refusal = Promise.withResolvers();
			return;
		}
		this.response = result.type === "fulfilled" ? (result.documentResponse ?? null) : null;
		this.url = this.response?.url ?? url;
		if (result.type === "raw") this.outcome = result;
		if (result.type === "aborted") this.outcome = classifyFailure(result, url);
		if (this.response) this.shown = this.response;
		if (this.redirectedTo !== undefined && (this.response || this.outcome)) {
			this.navigation.onRedirect(this.redirectedTo);
			this.redirectedTo = undefined;
		}
	}
}
