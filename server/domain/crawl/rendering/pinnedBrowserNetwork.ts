import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContextOptions, Page, Request, WebSocketRoute } from "playwright";
import { documentKind } from "../../../../shared/documentKind.js";
import { isOneOf } from "../../../../shared/isOneOf.js";
import { normalizeHostname } from "../../../../shared/url.js";
import { DYNAMIC_RENDERER_CONSTANTS, FETCH_HEADERS } from "../../../constants.js";
import {
	type BodyMethod,
	type HttpClient,
	isOutboundPolicyError,
	REDIRECT_STATUS_CODES,
} from "../../../outbound/HttpClient.js";
import { maxProcessableDocumentBytes } from "../../../processors/contentTypes.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import { disposeResponseBody, readLimitedResponseBody } from "../../../utils/responseBody.js";
import { type WorkLease, WorkPermitPool } from "../../../utils/WorkPermitPool.js";
import type { DestinationAuthorizer, RawDocument } from "./contracts.js";

type BudgetedBody =
	| { type: "body"; bytes: Uint8Array }
	| { type: "rejected"; reason: "response-budget" | "response-too-large" };

class DynamicRouteBudgetError extends Error {}

/**
 * One document load owns this budget: its main document and every subresource it pulls.
 * Callers cannot replenish it or bypass serialized byte accounting.
 */
export function createDynamicRouteBudget(
	maxRequests: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_REQUESTS_PER_PAGE,
	maxBytes: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_RESPONSE_BYTES_PER_PAGE,
) {
	if (
		!Number.isSafeInteger(maxRequests) ||
		maxRequests < 0 ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 0
	) {
		throw new RangeError("Dynamic route budgets must be non-negative safe integers");
	}
	let remainingRequests = maxRequests;
	let remainingBytes = maxBytes;
	const acquireBodyRead = new WorkPermitPool(1).acquire;
	return {
		chargeRequest(): boolean {
			if (remainingRequests === 0) return false;
			remainingRequests -= 1;
			return true;
		},
		async readBody(
			response: Response,
			contentLimit: number,
			signal?: AbortSignal,
		): Promise<BudgetedBody> {
			let releaseBodyRead: WorkLease;
			try {
				releaseBodyRead = await acquireBodyRead(signal);
			} catch (error) {
				await disposeResponseBody(response);
				throw error;
			}
			try {
				const responseBudgetOwnsLimit = remainingBytes < contentLimit;
				const body = await readLimitedResponseBody(
					response,
					Math.min(contentLimit, remainingBytes),
					signal,
				);
				if (body.type === "tooLarge") {
					if (responseBudgetOwnsLimit) remainingBytes = 0;
					return {
						type: "rejected",
						reason: responseBudgetOwnsLimit ? "response-budget" : "response-too-large",
					};
				}
				remainingBytes -= body.bytes.byteLength;
				return body;
			} finally {
				releaseBodyRead();
			}
		},
	};
}

type DynamicRouteBudget = ReturnType<typeof createDynamicRouteBudget>;

type DynamicSubrequestAdmission = {
	acquire(url: string, signal?: AbortSignal): Promise<WorkLease>;
	waitForDispatch(url: string, signal?: AbortSignal): Promise<void>;
};

export function createDynamicSubrequestAdmission(
	maxConcurrent: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_CONCURRENT_SUBREQUESTS,
	minimumDelayMs: number = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MIN_SUBREQUEST_DELAY_MS,
): DynamicSubrequestAdmission {
	const permits = new WorkPermitPool(maxConcurrent);
	const nextAllowedAt = new Map<string, number>();
	const waitForDispatch = async (url: string, signal?: AbortSignal) => {
		const hostname = normalizeHostname(new URL(url).hostname);
		const now = Date.now();
		const dispatchAt = Math.max(now, nextAllowedAt.get(hostname) ?? 0);
		nextAllowedAt.set(hostname, dispatchAt + minimumDelayMs);
		if (dispatchAt > now) {
			await sleep(dispatchAt - now, undefined, signal ? { signal } : undefined);
		}
	};
	return {
		waitForDispatch,
		async acquire(url, signal) {
			const release = await permits.acquire(signal);
			try {
				await waitForDispatch(url, signal);
				return release;
			} catch (error) {
				release();
				throw error;
			}
		},
	};
}

export interface DynamicDocumentResponse {
	url: string;
	statusCode: number;
	contentType: string;
	xRobotsTag: string | null;
	retryAfter: string | null;
}

export type DynamicRouteResult =
	| { type: "fulfilled"; documentResponse?: DynamicDocumentResponse }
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
				| "request-budget"
				| "response-budget"
				| "response-too-large"
				| "transport-failure";
			message?: string;
			statusCode?: number;
	  };

interface DynamicRouteRequestOptions {
	onDocumentResult?: PinnedBrowserPageOptions["onDocumentResult"];
	onRedirect?: (url: string) => void;
	onDocumentStatus?: (statusCode: number) => void;
	signal?: AbortSignal | undefined;
	allowLocalhostOnInitialRequest?: boolean;
	budget?: DynamicRouteBudget;
	authorizeDocumentRequest?: DestinationAuthorizer | undefined;
	authorizeDocumentRedirect?: DestinationAuthorizer | undefined;
	admitSubrequest?: DynamicSubrequestAdmission;
	isMainDocument?: boolean;
}

function shouldSkipSecurityValidation(url: string): boolean {
	return url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:");
}

/** A browser request paused until the crawler answers it, whichever protocol client paused it. */
export interface PausedRoute {
	request(): Pick<
		Request,
		"url" | "method" | "resourceType" | "headers" | "postDataBuffer" | "frame"
	>;
	/** Several values of one header, such as Set-Cookie, are separated by newlines. */
	fulfill(response: {
		status: number;
		headers: Record<string, string>;
		body?: Buffer;
	}): Promise<void>;
	abort(): Promise<void>;
	continue(): Promise<void>;
}

function createRouteFulfillHeaders(headers: Headers): Record<string, string> {
	const fulfilledHeaders = new Headers(headers);
	fulfilledHeaders.delete("content-encoding");
	fulfilledHeaders.delete("content-length");
	const cookies = fulfilledHeaders.getSetCookie();
	fulfilledHeaders.delete("set-cookie");
	return {
		...Object.fromEntries(fulfilledHeaders),
		...(cookies.length ? { "set-cookie": cookies.join("\n") } : {}),
	};
}

/** Who is asking is always the crawler. What a page asks for, such as Accept, stays its own. */
const IDENTITY_HEADERS = {
	"user-agent": FETCH_HEADERS["User-Agent"],
	"accept-encoding": FETCH_HEADERS["Accept-Encoding"],
	dnt: "1",
};

/** Requests a rendered page's own scripts make; the crawler never initiates these. */
const SCRIPT_RESOURCE_TYPES: ReadonlySet<string> = new Set(["fetch", "xhr"]);
const SCRIPT_BODY_METHODS = ["POST", "PUT"] as const satisfies readonly BodyMethod[];

/**
 * Every browser request may read. Only the page's own scripts may also send POST or PUT,
 * as rendering crawlers allow so script-driven pages can load their data; navigations
 * (including form submissions), beacons, and other methods stay read-only.
 */
function requestMethodPolicy(
	request: ReturnType<PausedRoute["request"]>,
): { method: "GET" | "HEAD" } | { method: BodyMethod; body?: Uint8Array<ArrayBuffer> } | null {
	const method = request.method().toUpperCase();
	if (method === "GET" || method === "HEAD") return { method };
	if (!SCRIPT_RESOURCE_TYPES.has(request.resourceType()) || !isOneOf(SCRIPT_BODY_METHODS, method)) {
		return null;
	}
	const body = request.postDataBuffer();
	return {
		method,
		...(body ? { body: new Uint8Array(body) } : {}),
	};
}

export async function fulfillRouteWithPinnedHttpClient(
	route: PausedRoute,
	httpClient: HttpClient,
	options: DynamicRouteRequestOptions = {},
): Promise<DynamicRouteResult> {
	const result = await dispatchRoute(route, httpClient, options);
	// Aborting can reject page.goto immediately. Classify every main-document
	// outcome before that rejection, including refusals and transport failures.
	options.onDocumentResult?.(result, route.request().url());
	if (result.type === "aborted") await route.abort();
	return result;
}

async function dispatchRoute(
	route: PausedRoute,
	httpClient: HttpClient,
	options: DynamicRouteRequestOptions,
): Promise<DynamicRouteResult> {
	const request = route.request();
	const requestUrl = request.url();
	const isDocument = request.resourceType() === "document";
	const isMainDocument = isDocument && (options.isMainDocument ?? true);
	const budget = options.budget ?? createDynamicRouteBudget();
	if (shouldSkipSecurityValidation(requestUrl)) {
		await route.continue();
		return { type: "continued" };
	}

	const parsed = new URL(requestUrl);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { type: "aborted", reason: "policy" };
	}

	if (["image", "stylesheet", "font", "media"].includes(request.resourceType())) {
		return { type: "aborted", reason: "policy" };
	}

	const requestMethod = requestMethodPolicy(request);
	if (!requestMethod) {
		return { type: "aborted", reason: "unsupported-method" };
	}

	if (!budget.chargeRequest()) {
		return { type: "aborted", reason: "request-budget" };
	}

	let releaseSubrequest: WorkLease | undefined;
	try {
		if (!isMainDocument && options.admitSubrequest) {
			releaseSubrequest = await options.admitSubrequest.acquire(requestUrl, options.signal);
		}
		await options.authorizeDocumentRequest?.(requestUrl, options.signal);
		const response = await httpClient.fetch({
			url: requestUrl,
			...(options.onRedirect ? { onRedirect: options.onRedirect } : {}),
			headers: {
				"accept-language": FETCH_HEADERS["Accept-Language"],
				...request.headers(),
				...IDENTITY_HEADERS,
			},
			...requestMethod,
			signal: options.signal,
			// Only the main frame follows a fulfilled 3xx; Chromium leaves a subframe that
			// receives one without a document, so subframe redirects are followed here.
			...(isMainDocument ? { redirect: "manual" as const } : {}),
			...(options.allowLocalhostOnInitialRequest ? { allowLocalhostOnInitialRequest: true } : {}),
			authorizeRedirect: async (hop, redirectSignal) => {
				if (!isMainDocument) {
					if (!budget.chargeRequest()) {
						throw new DynamicRouteBudgetError("Dynamic redirect request budget exhausted");
					}
					await options.admitSubrequest?.waitForDispatch(hop.toUrl, redirectSignal);
				}
				await options.authorizeDocumentRedirect?.(hop.toUrl, redirectSignal);
			},
		});
		const contentType = response.headers.get("content-type") ?? "";
		const isBrowserRedirect =
			isMainDocument &&
			REDIRECT_STATUS_CODES.has(response.status) &&
			response.headers.has("location");
		if (isMainDocument && !isBrowserRedirect) options.onDocumentStatus?.(response.status);
		const kind = isDocument ? documentKind(contentType) : null;
		if (isDocument && !isBrowserRedirect) {
			if (isMainDocument && (!response.ok || kind === "pdf" || kind === "json")) {
				// The context must transfer the response before aborting the navigation.
				return { type: "raw", url: requestUrl, response };
			}
			if ((response.ok && kind === null) || kind === "pdf" || kind === "json") {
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
			await disposeResponseBody(response);
			await route.fulfill({
				status: response.status,
				headers: createRouteFulfillHeaders(response.headers),
			});
			return { type: "fulfilled" };
		}
		const body = await budget.readBody(
			response,
			isDocument ? maxProcessableDocumentBytes(kind) : Number.POSITIVE_INFINITY,
			options.signal,
		);
		if (body.type === "rejected") {
			return {
				type: "aborted",
				reason: body.reason,
				...(isMainDocument ? { statusCode: response.status } : {}),
			};
		}

		await route.fulfill({
			status: response.status,
			headers: createRouteFulfillHeaders(response.headers),
			body: Buffer.from(body.bytes),
		});
		return {
			type: "fulfilled",
			...(isMainDocument
				? {
						documentResponse: {
							url: requestUrl,
							statusCode: response.status,
							contentType,
							xRobotsTag: response.headers.get("x-robots-tag"),
							retryAfter: response.headers.get("retry-after"),
						},
					}
				: {}),
		};
	} catch (error) {
		if (error instanceof DynamicRouteBudgetError) {
			return { type: "aborted", reason: "request-budget", message: error.message };
		}
		if (isOutboundPolicyError(error)) {
			return { type: "aborted", reason: "policy", message: error.message };
		}
		return {
			type: "aborted",
			reason: "transport-failure",
			message: getErrorMessage(error),
		};
	} finally {
		releaseSubrequest?.();
	}
}

export function createDynamicBrowserContextOptions(): BrowserContextOptions {
	return { serviceWorkers: "block" };
}

export function createDynamicBrowserLaunchArgs(): string[] {
	return [
		"--disable-dev-shm-usage",
		"--disable-gpu",
		"--disable-blink-features=AutomationControlled",
		"--disable-extensions",
		"--disable-background-networking",
		"--disable-quic",
		// Every response comes from the pinned client, so Chromium needs no network of its own.
		// Without this it connects ahead of navigations and preconnect hints, before any
		// destination policy runs, to private addresses and through a configured proxy alike.
		"--host-resolver-rules=MAP * ~NOTFOUND",
	];
}

async function abortWebSocketRoute(route: WebSocketRoute): Promise<void> {
	await route.close({
		code: 1008,
		reason: "WebSockets are not allowed during crawling",
	});
}

/**
 * Playwright hands a route only the first request of a redirect chain and lets Chromium's own
 * network fetch the rest. This session pauses the redirected requests of the main frame as well.
 */
async function routeRedirectedDocuments(
	page: Page,
	handle: (route: PausedRoute) => Promise<void>,
): Promise<void> {
	const session = await page.context().newCDPSession(page);
	session.on("Fetch.requestPaused", ({ requestId, redirectedRequestId, request, resourceType }) => {
		// Chromium refuses an answer once the request was cancelled or the page closed.
		const settle = (answer: Promise<unknown>) =>
			answer.then(
				() => undefined,
				() => undefined,
			);
		const pass = () => settle(session.send("Fetch.continueRequest", { requestId }));
		if (redirectedRequestId === undefined) {
			void pass();
			return;
		}
		void handle({
			request: () => ({
				url: () => request.url,
				method: () => request.method,
				resourceType: () => resourceType.toLowerCase(),
				headers: () =>
					Object.fromEntries(
						Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
					),
				// Navigations never carry a body here: the method policy admits only reads.
				postDataBuffer: () => null,
				frame: () => page.mainFrame(),
			}),
			fulfill: ({ status, headers, body }) =>
				settle(
					session.send("Fetch.fulfillRequest", {
						requestId,
						responseCode: status,
						responseHeaders: Object.entries(headers).flatMap(([name, values]) =>
							values.split("\n").map((value) => ({ name, value })),
						),
						...(body ? { body: body.toString("base64") } : {}),
					}),
				),
			abort: () => settle(session.send("Fetch.failRequest", { requestId, errorReason: "Failed" })),
			continue: pass,
		});
	});
	await session.send("Fetch.enable", {
		patterns: [{ urlPattern: "*", resourceType: "Document" }],
	});
}

export interface PinnedBrowserPageOptions {
	onRedirect?: (url: string) => void;
	onDocumentStatus?: (statusCode: number) => void;
	httpClient: HttpClient;
	signal?: AbortSignal;
	/** The one main-document URL granted the localhost capability on its first request. */
	seedUrl?: string;
	onDocumentResult?: (result: DynamicRouteResult, url: string) => void;
	authorizeDocumentDestination?: DestinationAuthorizer;
}

/** Answers every request of the page and its context through the pinned client. */
export async function configurePinnedBrowserPage(
	page: Page,
	{
		httpClient,
		signal,
		seedUrl,
		onDocumentResult,
		onDocumentStatus,
		onRedirect,
		authorizeDocumentDestination,
	}: PinnedBrowserPageOptions,
): Promise<void> {
	const context = page.context();
	const mainFrame = page.mainFrame();
	await context.addInitScript(() => {
		Object.defineProperties(globalThis, {
			RTCPeerConnection: { value: undefined, writable: false, configurable: false },
			webkitRTCPeerConnection: { value: undefined, writable: false, configurable: false },
			WebTransport: { value: undefined, writable: false, configurable: false },
		});
	});
	let seedCapabilityAvailable = seedUrl !== undefined;
	let initialMainDocumentAvailable = true;
	let preauthorizedDocumentUrl: string | undefined;
	// Each main-document load, such as the reload after accepting a consent wall, starts a
	// fresh budget; loops stay bounded by the render deadline and subrequest admission.
	let budget = createDynamicRouteBudget();
	const admitSubrequest = createDynamicSubrequestAdmission();
	const handle = async (route: PausedRoute): Promise<void> => {
		const request = route.request();
		// Documents in other frames are subrequests, not the crawled document.
		let isMainDocument = request.resourceType() === "document";
		if (isMainDocument) {
			try {
				isMainDocument = request.frame() === mainFrame;
			} catch {
				isMainDocument = false;
			}
		}
		if (isMainDocument && !initialMainDocumentAvailable) budget = createDynamicRouteBudget();
		const documentBudget = budget;
		const isInitialMainDocument = isMainDocument && initialMainDocumentAvailable;
		if (isInitialMainDocument) {
			initialMainDocumentAvailable = false;
		}
		const isPreauthorizedDocument = isMainDocument && preauthorizedDocumentUrl === request.url();
		if (isMainDocument) {
			onDocumentStatus?.(0);
			preauthorizedDocumentUrl = undefined;
		}
		const useSeedCapability =
			seedCapabilityAvailable && isMainDocument && request.url() === seedUrl;
		if (useSeedCapability) {
			seedCapabilityAvailable = false;
		}
		const result = await fulfillRouteWithPinnedHttpClient(route, httpClient, {
			signal,
			allowLocalhostOnInitialRequest: useSeedCapability,
			budget: documentBudget,
			...(isMainDocument && onRedirect ? { onRedirect } : {}),
			...(isMainDocument && onDocumentStatus ? { onDocumentStatus } : {}),
			...(isMainDocument && onDocumentResult ? { onDocumentResult } : {}),
			authorizeDocumentRequest:
				isMainDocument && !isInitialMainDocument && !isPreauthorizedDocument
					? authorizeDocumentDestination
					: undefined,
			authorizeDocumentRedirect:
				isMainDocument && authorizeDocumentDestination
					? async (url, redirectSignal) => {
							await authorizeDocumentDestination(url, redirectSignal);
							preauthorizedDocumentUrl = url;
						}
					: undefined,
			admitSubrequest,
			isMainDocument,
		});
		if (result.type === "raw") {
			if (!onDocumentResult) await disposeResponseBody(result.response);
			await route.abort();
		}
	};
	await context.route("**/*", handle);
	await routeRedirectedDocuments(page, handle);
	await context.routeWebSocket("**/*", abortWebSocketRoute);
}
