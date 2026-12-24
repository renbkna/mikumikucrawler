import { documentKind } from "../../../../shared/documentKind.js";
import {
	type HttpClient,
	isOutboundPolicyError,
	type RedirectChain,
	redirectLocation,
	TooManyRedirectsError,
} from "../../../outbound/HttpClient.js";
import { maxProcessableDocumentBytes } from "../../../processors/contentTypes.js";
import { onAbort } from "../../../utils/abort.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import { disposeResponseBody } from "../../../utils/responseBody.js";
import type { DestinationAuthorizer, RawDocument } from "./contracts.js";
import { declareOpenShadowRoots } from "./openShadowRoots.js";
import type { DynamicRouteBudget, DynamicSubrequestAdmission } from "./pageBudget.js";
import type { PausedRequest, PausedRoute } from "./pausedRoute.js";
import {
	createOutboundHeaders,
	createRouteFulfillHeaders,
	requestMethodPolicy,
} from "./requestShape.js";

class DynamicRouteBudgetError extends Error {}

export interface DynamicDocumentResponse {
	url: string;
	statusCode: number;
	contentType: string;
	xRobotsTag: string | null;
}

export type DynamicRouteResult =
	| {
			type: "fulfilled";
			response: Parameters<PausedRoute["fulfill"]>[0];
			/** Missing for a redirect, and for what is not a document of the main frame. */
			documentResponse?: DynamicDocumentResponse;
	  }
	| { type: "continued" }
	| RawDocument
	| {
			type: "aborted";
			reason: "unsupported-content";
			contentType: string;
			statusCode: number;
	  }
	| {
			type: "aborted";
			reason:
				| "policy"
				| "unsupported-method"
				| "too-many-redirects"
				| "request-budget"
				| "response-budget"
				| "response-too-large"
				| "transport-failure";
			message?: string;
			statusCode?: number;
	  };

/** What the crawl grants the document of the main frame, and what it wants to know about it. */
export interface MainDocumentRoute {
	allowLocalhost: boolean;
	/** Whether another document is shown until this one takes its place. */
	leaving: boolean;
	/** All requests for the document, of which Chromium asks for each redirect by itself. */
	chain: RedirectChain;
	/** Asked right before each request for the document leaves. */
	authorize: DestinationAuthorizer;
	onRedirect: (url: string) => void;
	/** The status of the answer that is not a redirect, before its body arrives. */
	onStatus: (statusCode: number) => void;
	/** Told before the browser hears of it. The receiver owns the body of a raw document. */
	onResult: (result: DynamicRouteResult, url: string) => void;
}

/** Everything a request of the page is answered with. */
export interface PageRequestContext {
	httpClient: HttpClient;
	/** Cancels everything, including a document that was handed over unread. */
	signal: AbortSignal;
	/** Ends once nobody waits for the answer any more. */
	lifetime: AbortSignal;
	budget: DynamicRouteBudget;
	subrequests: DynamicSubrequestAdmission;
	/** Present for the document of the main frame only. Every other request is a subrequest. */
	document?: MainDocumentRoute | undefined;
}

function shouldSkipSecurityValidation(url: string): boolean {
	return url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:");
}

function isAttachment(headers: Headers): boolean {
	return /^\s*attachment\s*(;|$)/i.test(headers.get("content-disposition") ?? "");
}

function describeFailure(error: unknown): DynamicRouteResult {
	if (error instanceof DynamicRouteBudgetError) {
		return { type: "aborted", reason: "request-budget", message: error.message };
	}
	if (isOutboundPolicyError(error)) {
		return { type: "aborted", reason: "policy", message: error.message };
	}
	if (error instanceof TooManyRedirectsError) {
		return { type: "aborted", reason: "too-many-redirects" };
	}
	return { type: "aborted", reason: "transport-failure", message: getErrorMessage(error) };
}

/** Fetches what a paused request asks for through the pinned client, and answers it. */
export async function fulfillRouteWithPinnedHttpClient(
	route: PausedRoute,
	context: PageRequestContext,
): Promise<DynamicRouteResult> {
	const request = route.request();
	const result = await decideAnswer(request, context).catch(describeFailure);
	// An answer can take effect at once: the browser shows the document, whose scripts go on, or
	// rejects page.goto. By then the result must be known.
	context.document?.onResult(result, request.url());
	if (result.type === "fulfilled") await route.fulfill(result.response);
	else if (result.type === "continued") await route.continue();
	else await route.abort(context.document ? "aborted" : "failed");
	return result;
}

async function decideAnswer(
	request: PausedRequest,
	{ httpClient, budget, subrequests, document, ...context }: PageRequestContext,
): Promise<DynamicRouteResult> {
	const requestUrl = request.url();
	if (shouldSkipSecurityValidation(requestUrl)) return { type: "continued" };

	// Null for a host that only Chromium accepts, such as damaged punycode.
	const protocol = URL.parse(requestUrl)?.protocol;
	if (protocol !== "http:" && protocol !== "https:") {
		return { type: "aborted", reason: "policy" };
	}

	if (["image", "font", "media"].includes(request.resourceType())) {
		return { type: "aborted", reason: "policy" };
	}
	if (request.resourceType() === "stylesheet") {
		// No layout is needed, so nothing is downloaded. Bundled apps load the styles of a lazy
		// part before its code and give up the part when they fail, so they must count as loaded.
		return {
			type: "fulfilled",
			response: { status: 200, headers: { "content-type": "text/css" } },
		};
	}

	const requestMethod = requestMethodPolicy(request);
	if (!requestMethod) {
		return { type: "aborted", reason: "unsupported-method" };
	}

	if (!budget.chargeRequest()) {
		return { type: "aborted", reason: "request-budget" };
	}

	// Tied to this request only until this function returns: a raw document outlives its page.
	const loading = new AbortController();
	using _unwanted = onAbort(context.lifetime, () => loading.abort());
	const signal = AbortSignal.any([context.signal, loading.signal]);
	using turn = document ? undefined : subrequests.open();
	let redirected = false;
	const authorizeSubrequest: DestinationAuthorizer = async (url, signal) => {
		// The request itself was charged and admitted above. Its redirects are extra requests.
		if (redirected) {
			if (!budget.chargeRequest()) {
				throw new DynamicRouteBudgetError("Dynamic redirect request budget exhausted");
			}
			await turn?.leaveFor(url, signal);
		}
		redirected = true;
	};
	await turn?.leaveFor(requestUrl, signal);
	const response = await httpClient.fetch({
		url: requestUrl,
		headers: createOutboundHeaders(request),
		...requestMethod,
		signal,
		// Only the main frame follows a fulfilled 3xx; Chromium leaves a subframe that
		// receives one without a document, so subframe redirects are followed here.
		...(document
			? {
					redirect: "manual",
					chain: document.chain,
					allowLocalhostOnInitialRequest: document.allowLocalhost,
					authorize: document.authorize,
					onRedirect: document.onRedirect,
				}
			: { authorize: authorizeSubrequest }),
	});
	const contentType = response.headers.get("content-type") ?? "";
	const isBrowserRedirect = document !== undefined && redirectLocation(response) !== null;
	if (!isBrowserRedirect) document?.onStatus(response.status);
	const isDocument = request.resourceType() === "document";
	const kind = isDocument ? documentKind(contentType) : null;
	if (isDocument && !isBrowserRedirect) {
		const isData = kind === "pdf" || kind === "json";
		// A browser saves an attachment as a file, whatever it holds, and goes on to show the
		// document it has. One that the crawl itself asked for is read like any other.
		const isDownload = document?.leaving && response.ok && isAttachment(response.headers);
		if (document && !isDownload && (!response.ok || isData)) {
			if (signal.aborted) await disposeResponseBody(response);
			signal.throwIfAborted();
			return { type: "raw", url: requestUrl, response };
		}
		if (isDownload || isData || (response.ok && kind === null)) {
			await disposeResponseBody(response);
			return {
				type: "aborted",
				reason: "unsupported-content",
				contentType,
				statusCode: response.status,
			};
		}
	}
	if (isBrowserRedirect) {
		return {
			type: "fulfilled",
			response: { status: response.status, headers: createRouteFulfillHeaders(response.headers) },
		};
	}
	const body = await budget.readBody(
		response,
		isDocument ? maxProcessableDocumentBytes(kind) : Number.POSITIVE_INFINITY,
		signal,
	);
	if (body.type === "rejected") {
		return {
			type: "aborted",
			reason: body.reason,
			...(document ? { statusCode: response.status } : {}),
		};
	}

	return {
		type: "fulfilled",
		response: {
			status: response.status,
			headers: createRouteFulfillHeaders(response.headers),
			body: document ? declareOpenShadowRoots(body.bytes) : body.bytes,
		},
		...(document
			? {
					documentResponse: {
						url: requestUrl,
						statusCode: response.status,
						contentType,
						xRobotsTag: response.headers.get("x-robots-tag"),
					},
				}
			: {}),
	};
}
