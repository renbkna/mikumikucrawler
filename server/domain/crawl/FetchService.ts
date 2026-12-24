import { type DocumentKind, documentKind, isXhtml } from "../../../shared/documentKind.js";
import type { Logger } from "../../config/logging.js";
import { DYNAMIC_RENDER_TIMEOUT_MS, FETCH_HEADERS, TIMEOUT_CONSTANTS } from "../../constants.js";
import {
	type HttpClient,
	isOutboundPolicyError,
	TooManyRedirectsError,
} from "../../outbound/HttpClient.js";
import { maxProcessableDocumentBytes } from "../../processors/contentTypes.js";
import { decodeDocument } from "../../processors/documentDecoding.js";
import type { AcquiredDocument } from "../../types.js";
import { getErrorMessage } from "../../utils/helpers.js";
import { disposeResponseBody, readLimitedResponseBody } from "../../utils/responseBody.js";
import type { AcquireWork, WorkLease } from "../../utils/WorkPermitPool.js";
import { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import {
	isAccessBlockedStatus,
	isRateLimitedStatus,
	isTransientFetchFailureStatus,
} from "./httpStatusPolicy.js";
import type {
	DocumentNavigation,
	DocumentRenderer,
	DynamicRenderAttempt,
} from "./rendering/contracts.js";
import { LATEST_RETRY_AT, parseRetryAfter } from "./retryAfter.js";

export interface FetchSuccess {
	type: "success";
	document: AcquiredDocument;
	effectiveUrl: string;
	statusCode: number;
	/** As the server sent it. `document` already says how to read the page. */
	contentType: string;
	contentLength: number;
	xRobotsTag: string | null;
}

export type FetchFailure =
	| { type: "rateLimited" | "transientFailure"; statusCode: number; retryAfterMs?: number }
	| { type: "permanentFailure" | "tooManyRedirects"; statusCode: number }
	| { type: "unsupported"; statusCode: number; contentType: string }
	| { type: "blocked"; statusCode: number; reason: string };

export type FetchResult = FetchSuccess | FetchFailure;

function interruptedResponse(statusCode: number): FetchFailure {
	return { type: "transientFailure", statusCode };
}

function responseTooLarge(requestUrl: string, statusCode: number): FetchFailure {
	return { type: "blocked", statusCode, reason: `Response too large for ${requestUrl}` };
}

/** Why the final response to a page's request holds no page, whichever transport received it. */
function statusFailure(response: Response, requestUrl: string): FetchFailure | undefined {
	const { status: statusCode } = response;
	const rateLimited = isRateLimitedStatus(statusCode);
	if (rateLimited || isTransientFetchFailureStatus(statusCode)) {
		const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
		// Decline retries beyond the representable date range instead of polling early.
		if (retryAfterMs !== undefined && retryAfterMs > LATEST_RETRY_AT - Date.now()) {
			return {
				type: "blocked",
				statusCode,
				reason: "Retry-After exceeds the supported date range",
			};
		}
		return {
			type: rateLimited ? "rateLimited" : "transientFailure",
			statusCode,
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		};
	}
	if (isAccessBlockedStatus(statusCode)) {
		return { type: "blocked", statusCode, reason: `Access blocked for ${requestUrl}` };
	}
	if (statusCode === 304) {
		return {
			type: "blocked",
			statusCode,
			reason: `Received unexpected 304 for unconditional request to ${requestUrl}`,
		};
	}
	return response.ok ? undefined : { type: "permanentFailure", statusCode };
}

/** Whose response is read, and how long that may take. */
interface ResponseContext {
	requestUrl: string;
	/** Aborts when the time is up or the caller gives up. */
	limit: AbortSignal;
	queued: DocumentNavigation["queued"];
	/** Aborts when the caller gives up. */
	signal: AbortSignal | undefined;
}

export interface FetchServiceDependencies {
	httpClient: HttpClient;
	dynamicRenderer: DocumentRenderer;
	onAcquisition?: (mode: "Browser" | "HTTP", url: string) => void;
	logger: Logger;
	/** Limits how many PDFs are held in memory at once. */
	acquirePdfWork: AcquireWork;
	/** Per-acquisition deadlines; default to the crawler's render and document timeouts. */
	deadlines?: { renderMs: number; documentMs: number };
}

export class FetchService {
	private readonly deadlines: { renderMs: number; documentMs: number };

	constructor(private readonly deps: FetchServiceDependencies) {
		this.deadlines = deps.deadlines ?? {
			renderMs: DYNAMIC_RENDER_TIMEOUT_MS,
			documentMs: TIMEOUT_CONSTANTS.DOCUMENT_FETCH,
		};
	}

	async fetch(
		requestUrl: string,
		navigation: DocumentNavigation,
		signal?: AbortSignal,
	): Promise<FetchResult> {
		if (!this.deps.dynamicRenderer.isEnabled())
			return this.fetchStatic(requestUrl, requestUrl, navigation, signal);
		const rendered = await this.fetchRendered(requestUrl, navigation, signal);
		return rendered.type === "static"
			? this.fetchStatic(rendered.url, requestUrl, navigation, signal)
			: rendered;
	}

	/** The page as a browser shows it, or where to read it without one. */
	private async fetchRendered(
		requestUrl: string,
		navigation: DocumentNavigation,
		signal: AbortSignal | undefined,
	): Promise<FetchResult | { type: "static"; url: string }> {
		this.deps.onAcquisition?.("Browser", requestUrl);
		using clock = new AcquisitionDeadline(this.deadlines.renderMs, signal);
		const limit = clock.signal;
		const limited = clock.wrap(navigation);
		// Headers can arrive before an interrupted body, or before the render deadline.
		let receivedStatus = 0;
		let attempt: DynamicRenderAttempt;
		try {
			attempt = await this.deps.dynamicRenderer.render(requestUrl, limited, limit, (status) => {
				receivedStatus = status;
			});
		} catch (error) {
			signal?.throwIfAborted();
			if (limit.aborted) return interruptedResponse(receivedStatus);
			this.deps.logger.warn(
				`[Fetch] Dynamic render failed for ${requestUrl}; falling back to static crawl: ${getErrorMessage(error)}`,
			);
			return { type: "static", url: requestUrl };
		}
		// A raw document has a body to dispose of first.
		if (limit.aborted && attempt.type !== "raw") {
			signal?.throwIfAborted();
			return interruptedResponse(receivedStatus);
		}
		switch (attempt.type) {
			case "raw": {
				const { queued } = limited;
				const context = { requestUrl, limit, queued, signal };
				return await this.readResponse(attempt.response, attempt.url, context);
			}
			case "staticFallback":
				return { type: "static", url: attempt.targetUrl };
			case "consentBlocked":
				// Without the browser the page would only show its consent wall again.
				this.deps.logger.warn(attempt.message);
				return { type: "blocked", statusCode: attempt.statusCode, reason: attempt.message };
			case "policyBlocked":
				return { type: "blocked", statusCode: 0, reason: attempt.message };
			case "transportFailure":
				this.deps.logger.warn(
					`[Fetch] Dynamic document transport failed for ${requestUrl}: ${attempt.message}`,
				);
				return interruptedResponse(receivedStatus);
			case "tooManyRedirects":
				return { type: "tooManyRedirects", statusCode: 0 };
			case "tooLarge":
				return responseTooLarge(requestUrl, attempt.statusCode);
			case "unsupported":
				return attempt;
			case "success": {
				const { content, analysisHtml, xhtml, effectiveUrl } = attempt.result;
				const { statusCode, contentType, xRobotsTag } = attempt.result;
				return {
					type: "success",
					document: {
						kind: "html",
						source: content,
						...(analysisHtml === undefined ? {} : { analysisHtml }),
						xhtml,
					},
					effectiveUrl,
					statusCode,
					contentType,
					contentLength: Buffer.byteLength(content),
					xRobotsTag,
				};
			}
		}
	}

	private async fetchStatic(
		url: string,
		requestUrl: string,
		navigation: DocumentNavigation,
		signal: AbortSignal | undefined,
	): Promise<FetchResult> {
		this.deps.onAcquisition?.("HTTP", url);
		this.deps.logger.info(`[Fetch] Static crawl for ${url}`);
		using clock = new AcquisitionDeadline(this.deadlines.documentMs, signal);
		const limit = clock.signal;
		const { authorize, onRedirect, queued } = clock.wrap(navigation);
		let response: Response;
		try {
			response = await this.deps.httpClient.fetch({
				url,
				headers: FETCH_HEADERS,
				signal: limit,
				// A browser can have ended up elsewhere, where the grant does not hold.
				allowLocalhostOnInitialRequest: navigation.allowLocalhost && url === requestUrl,
				authorize,
				onRedirect,
			});
		} catch (error) {
			signal?.throwIfAborted();
			if (isOutboundPolicyError(error)) {
				return { type: "blocked", statusCode: 0, reason: error.message };
			}
			if (error instanceof TooManyRedirectsError) {
				return { type: "tooManyRedirects", statusCode: 0 };
			}
			this.deps.logger.warn(
				`[Fetch] Transient fetch failure for ${requestUrl}: ${getErrorMessage(error)}`,
			);
			return interruptedResponse(0);
		}
		return await this.readResponse(response, url, { requestUrl, limit, queued, signal });
	}

	/** Decides what the final response to a page's request is, and reads the document in it. */
	private async readResponse(
		response: Response,
		url: string,
		context: ResponseContext,
	): Promise<FetchResult> {
		const { requestUrl, limit, queued, signal } = context;
		const { status: statusCode } = response;
		if (limit.aborted) {
			await disposeResponseBody(response);
			signal?.throwIfAborted();
			return interruptedResponse(statusCode);
		}

		const contentType = response.headers.get("content-type") ?? "";
		const failure = statusFailure(response, requestUrl);
		const kind = documentKind(contentType);
		if (failure || !kind) {
			await disposeResponseBody(response);
			return failure ?? { type: "unsupported", statusCode, contentType };
		}
		const success = (document: AcquiredDocument, contentLength: number): FetchSuccess => ({
			type: "success",
			document,
			effectiveUrl: response.url || url,
			statusCode,
			contentType,
			contentLength,
			xRobotsTag: response.headers.get("x-robots-tag"),
		});

		if (kind !== "pdf") {
			const body = await this.readBody(response, kind, context);
			if (body.type !== "body") return body;
			const source = decodeDocument(body.bytes, contentType, kind);
			return success(
				kind === "html" ? { kind, source, xhtml: isXhtml(contentType) } : { kind, source },
				body.bytes.byteLength,
			);
		}

		let release: WorkLease;
		try {
			// A body can take 50 MB, so it stays on the wire until its turn. Servers that give up on
			// a reader who pauses, often after a minute, break it off and cost the page a retry.
			release = await queued(() => this.deps.acquirePdfWork(limit));
		} catch (error) {
			await disposeResponseBody(response);
			throw error;
		}
		let body: Awaited<ReturnType<FetchService["readBody"]>> | undefined;
		try {
			body = await this.readBody(response, kind, context);
		} finally {
			if (body?.type !== "body") release();
		}
		if (body.type !== "body") return body;
		return success({ kind, bytes: body.bytes, release }, body.bytes.byteLength);
	}

	/** The body within the limit of its kind, or what becomes of the page without it. */
	private async readBody(
		response: Response,
		kind: DocumentKind,
		{ requestUrl, limit, signal }: ResponseContext,
	): Promise<{ type: "body"; bytes: Uint8Array } | FetchFailure> {
		try {
			const body = await readLimitedResponseBody(
				response,
				maxProcessableDocumentBytes(kind),
				limit,
			);
			return body.type === "body" ? body : responseTooLarge(requestUrl, response.status);
		} catch (error) {
			signal?.throwIfAborted();
			this.deps.logger.warn(
				`[Fetch] Response interrupted for ${requestUrl}: ${getErrorMessage(error)}`,
			);
			return interruptedResponse(response.status);
		}
	}
}
