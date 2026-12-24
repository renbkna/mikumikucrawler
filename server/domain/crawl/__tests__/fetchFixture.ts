import { silentLogger, successfulHtmlHttpClient } from "../../../__tests__/runtimeFixture.js";
import { WorkPermitPool } from "../../../utils/WorkPermitPool.js";
import { AcquisitionDeadline } from "../AcquisitionDeadline.js";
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

/** For work whose time limit is not what a test is about. */
export const ampleTime = (signal?: AbortSignal) => new AcquisitionDeadline(60_000, signal);

/** Renders a page that may go anywhere and has all the time it needs, unless stated otherwise. */
export async function renderPage(
	renderer: DocumentRenderer,
	url: string,
	{
		navigation = {},
		signal,
		onStatus,
	}: {
		navigation?: Partial<DocumentNavigation>;
		signal?: AbortSignal;
		onStatus?: (statusCode: number) => void;
	} = {},
) {
	using deadline = ampleTime(signal);
	return await renderer.render(
		url,
		{ ...unrestrictedNavigation, ...navigation },
		deadline,
		onStatus,
	);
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
