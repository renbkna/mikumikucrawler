import { DYNAMIC_RENDERER_CONSTANTS } from "../../../constants.js";
import { disposeResponseBody } from "../../../utils/responseBody.js";
import type { DocumentNavigation, DynamicRenderAttempt } from "./contracts.js";
import { createDynamicRouteBudget, type DynamicRouteBudget } from "./pageBudget.js";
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

/** What the main frame loads next, from its first request through its redirects. */
export interface MainNavigation extends Omit<MainDocumentRoute, "allowLocalhost"> {
	/** Aborts once nobody waits for this navigation: it was replaced, or the page is done. */
	readonly signal: AbortSignal;
	/** What the document may load, itself included, if it is ever shown. */
	readonly budget: DynamicRouteBudget;
}

interface NavigationUnderWay {
	readonly route: MainNavigation;
	readonly ended: AbortController;
	redirectedTo?: string;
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
	/** What the document that is shown may still load. */
	budget = createDynamicRouteBudget();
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
	) {}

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
		const ended = new AbortController();
		const { crawl } = this;
		const leaving = this.response !== undefined;
		const isCurrent = () => this.underWay === navigation && !this.isSettled;
		const navigation: NavigationUnderWay = {
			ended,
			route: {
				signal: AbortSignal.any([this.pageLifetime, ended.signal]),
				budget: createDynamicRouteBudget(),
				leaving,
				// The crawl may refuse to leave a shown document without losing it.
				authorize: leaving ? crawl.authorizeLeaving : crawl.authorize,
				// A redirect away from a shown document counts only once its destination does.
				onRedirect: (url) => {
					if (leaving) navigation.redirectedTo = url;
					else crawl.onRedirect(url);
				},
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
		this.arrive(navigation);
		this.outcome = result.type === "raw" ? result : classifyFailure(result, url);
		this.decision.resolve();
	}

	/** Chromium shows a new document. */
	commit(): void {
		const navigation = this.underWay;
		if (!navigation?.delivered || this.isSettled) return;
		this.underWay = undefined;
		this.response = navigation.delivered;
		this.budget = navigation.route.budget;
		this.url = navigation.delivered.url;
		this.arrive(navigation);
	}

	/** Chromium gave up the navigation under way, for another one or for none. */
	cancel(): void {
		if (this.endNavigation() && this.response && !this.isSettled)
			this.onStatus(this.response.statusCode);
	}

	private endNavigation(): boolean {
		const navigation = this.underWay;
		this.underWay = undefined;
		navigation?.ended.abort();
		return navigation !== undefined;
	}

	private refuse(shown: DynamicDocumentResponse): void {
		this.onStatus(shown.statusCode);
		this.decision.resolve();
		this.decision = Promise.withResolvers();
	}

	private arrive({ redirectedTo }: NavigationUnderWay): void {
		if (redirectedTo !== undefined) this.crawl.onRedirect(redirectedTo);
	}
}
