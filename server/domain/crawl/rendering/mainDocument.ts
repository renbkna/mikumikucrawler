import { DYNAMIC_RENDERER_CONSTANTS } from "../../../constants.js";
import { RedirectChain } from "../../../outbound/HttpClient.js";
import { disposeResponseBody } from "../../../utils/responseBody.js";
import type { DocumentDeparture, DocumentNavigation, DynamicRenderAttempt } from "./contracts.js";
import { createDynamicRouteBudget } from "./pageBudget.js";
import type {
	DynamicDocumentResponse,
	DynamicRouteResult,
	MainDocumentRoute,
} from "./routeAnswer.js";

const { MAX_DEPARTURES_PER_PAGE } = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET;

type AbortedRoute = Extract<DynamicRouteResult, { type: "aborted" }>;

function classifyFailure(result: AbortedRoute, url: string): DynamicRenderAttempt {
	switch (result.reason) {
		case "policy":
		case "unsupported-method":
			return {
				type: "policyBlocked",
				message: result.message ?? `Dynamic document navigation denied for ${url}`,
			};
		case "too-many-redirects":
			return { type: "tooManyRedirects" };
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

/** Everything that one document of the main frame loads, itself included. */
class DocumentLoad {
	readonly budget = createDynamicRouteBudget();
	private readonly ended = new AbortController();
	/** Aborts once nobody waits for any of it: the document was replaced, or the page is done. */
	readonly lifetime: AbortSignal;

	constructor(pageLifetime: AbortSignal) {
		this.lifetime = AbortSignal.any([pageLifetime, this.ended.signal]);
	}

	/** Ends the requests that are left. Each gives its place to the page's next ones as it ends. */
	end(): void {
		this.ended.abort();
	}
}

/** What the main frame loads next, from its first request through its redirects. */
export interface MainNavigation extends Omit<MainDocumentRoute, "allowLocalhost"> {
	readonly load: DocumentLoad;
}

interface NavigationUnderWay {
	readonly route: MainNavigation;
	/** Present if the page was left for it. */
	readonly departure: DocumentDeparture | undefined;
	/** Chromium has this answer and shows it at any moment. */
	delivered?: DynamicDocumentResponse | undefined;
}

/**
 * What the crawled page's main frame shows, and the one navigation that may replace it. Routes
 * and the browser report here while the page is being read.
 *
 * As in any browser, a navigation that is refused, given up or ends in a download leaves the
 * current document in place. Only a document that Chromium shows takes its place, or a
 * navigation that fails or leads to a document the crawler reads itself.
 */
export class MainDocument {
	/** The response of the document that is shown. */
	response: DynamicDocumentResponse | undefined;
	/** What the document that is shown loads. */
	load: DocumentLoad;
	/** An outcome that settles the page without reading it. */
	outcome: DynamicRenderAttempt | undefined;
	private underWay: NavigationUnderWay | undefined;
	private departures = 0;
	private decision = Promise.withResolvers<void>();

	constructor(
		/** The document that is shown. Until there is one, where the main frame was last sent. */
		public url: string,
		private readonly crawl: DocumentNavigation,
		private readonly onStatus: (statusCode: number) => void,
		/** Reports after its end count for nothing. */
		private readonly pageLifetime: AbortSignal,
	) {
		this.load = new DocumentLoad(pageLifetime);
	}

	private get isSettled(): boolean {
		return this.outcome !== undefined || this.pageLifetime.aborted;
	}

	/** Settles once the page is next refused to leave the document it shows, or is settled. */
	nextDecision(): Promise<void> {
		return this.decision.promise;
	}

	/** The navigation that a redirect continues, unless Chromium gave it up. */
	get navigation(): MainNavigation | undefined {
		return this.underWay?.route;
	}

	/**
	 * Starts a navigation, which replaces the one under way. Refused once the page is settled or
	 * has left its documents often enough: waits for a turn cost a page no time, so one that
	 * always starts another navigation would never end.
	 */
	navigate(): MainNavigation | undefined {
		this.endNavigation();
		if (this.isSettled) return undefined;
		if (this.response && ++this.departures > MAX_DEPARTURES_PER_PAGE) {
			this.refuse(this.response);
			return undefined;
		}
		const { crawl } = this;
		const departure = this.response ? crawl.leave() : undefined;
		const { authorize, onRedirect } = departure ?? crawl;
		const isCurrent = () => this.underWay === navigation && !this.isSettled;
		const navigation: NavigationUnderWay = {
			departure,
			route: {
				load: new DocumentLoad(this.pageLifetime),
				leaving: departure !== undefined,
				chain: new RedirectChain(),
				authorize,
				onRedirect,
				onStatus: (statusCode) => {
					if (isCurrent()) this.onStatus(statusCode);
				},
				onResult: (result, url) => {
					if (isCurrent()) this.report(navigation, result, url);
					else if (result.type === "raw") void disposeResponseBody(result.response);
				},
			},
		};
		this.underWay = navigation;
		this.onStatus(0);
		return navigation.route;
	}

	private report(navigation: NavigationUnderWay, result: DynamicRouteResult, url: string): void {
		if (result.type === "continued") return;
		if (result.type === "fulfilled") {
			// Without a document it is a redirect, and the navigation goes on.
			navigation.delivered = result.documentResponse;
			if (!this.response) this.url = url;
			return;
		}
		this.underWay = undefined;
		if (this.response && result.type === "aborted" && result.reason !== "transport-failure") {
			this.refuse(this.response);
			return;
		}
		navigation.departure?.onArrival();
		this.outcome = result.type === "raw" ? result : classifyFailure(result, url);
		this.decision.resolve();
	}

	/** Chromium shows a new document. */
	commit(): void {
		const navigation = this.underWay;
		if (!navigation?.delivered || this.isSettled) return;
		this.underWay = undefined;
		this.response = navigation.delivered;
		this.load.end();
		this.load = navigation.route.load;
		this.url = navigation.delivered.url;
		navigation.departure?.onArrival();
	}

	/** Chromium gave up the navigation under way, for another one or for none. */
	cancel(): void {
		if (this.endNavigation() && this.response && !this.isSettled)
			this.onStatus(this.response.statusCode);
	}

	private endNavigation(): boolean {
		const navigation = this.underWay;
		this.underWay = undefined;
		navigation?.route.load.end();
		return navigation !== undefined;
	}

	private refuse(shown: DynamicDocumentResponse): void {
		this.onStatus(shown.statusCode);
		this.decision.resolve();
		this.decision = Promise.withResolvers();
	}
}
