import { silentLogger, successfulHtmlHttpClient } from "../../../__tests__/runtimeFixture.js";
import { WorkPermitPool } from "../../../utils/WorkPermitPool.js";
import { FetchService, type FetchServiceDependencies, type FetchSuccess } from "../FetchService.js";
import type {
	DocumentNavigation,
	DocumentRenderer,
	DynamicRenderAttempt,
} from "../rendering/contracts.js";

/** Lets a page go anywhere but to this machine, at once. */
export const unrestrictedNavigation: DocumentNavigation = {
	allowLocalhost: false,
	authorize() {},
	onRedirect() {},
	leave: () => ({ authorize() {}, onRedirect() {}, onArrival() {} }),
	queued: (wait) => wait(),
};

/** An HTML page as the fetch service hands it on. */
export function fetchedHtml(source: string, facts: Partial<FetchSuccess> = {}): FetchSuccess {
	return {
		type: "success",
		document: { kind: "html", source, xhtml: false },
		effectiveUrl: "https://example.com/",
		statusCode: 200,
		contentType: "text/html",
		contentLength: Buffer.byteLength(source),
		xRobotsTag: null,
		...facts,
	};
}

const noRenderer: DocumentRenderer = {
	isEnabled: () => false,
	render: async () => {
		throw new Error("Unexpected browser");
	},
};

/** Fetches a page with the given parts. Without them it is static HTML and may go anywhere. */
export function fetchPage(
	parts: Partial<FetchServiceDependencies> = {},
	{
		url = "https://example.com/",
		navigation = {},
		signal,
	}: { url?: string; navigation?: Partial<DocumentNavigation>; signal?: AbortSignal } = {},
) {
	const service = new FetchService({
		httpClient: successfulHtmlHttpClient,
		dynamicRenderer: noRenderer,
		logger: silentLogger,
		acquirePdfWork: new WorkPermitPool(1).acquire,
		...parts,
	});
	return service.fetch(url, { ...unrestrictedNavigation, ...navigation }, signal);
}

/** What the site answers to a request without a browser. */
export const answering = (response: () => Response) => ({
	httpClient: { fetch: async () => response() },
});

/** What the browser makes of the page. A static request after it is a mistake. */
export const rendering = (render: DocumentRenderer["render"] | DynamicRenderAttempt) => ({
	dynamicRenderer: {
		isEnabled: () => true,
		render: typeof render === "function" ? render : async () => render,
	},
	httpClient: {
		fetch: async () => {
			throw new Error("Unexpected request after the browser's");
		},
	},
});
