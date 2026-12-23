import { type DocumentKind, documentKind } from "../../../shared/documentKind.js";
import type { Logger } from "../../config/logging.js";
import { DYNAMIC_RENDER_TIMEOUT_MS, FETCH_HEADERS, TIMEOUT_CONSTANTS } from "../../constants.js";
import { type HttpClient, isOutboundPolicyError } from "../../outbound/HttpClient.js";
import { maxProcessableDocumentBytes } from "../../processors/contentTypes.js";
import { decodeDocument } from "../../processors/documentDecoding.js";
import { getErrorMessage } from "../../utils/helpers.js";
import { disposeResponseBody, readLimitedResponseBody } from "../../utils/responseBody.js";
import type { AcquireWork, WorkLease } from "../../utils/WorkPermitPool.js";
import { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import {
	isAccessBlockedStatus,
	isRateLimitedStatus,
	isTransientFetchFailureStatus,
} from "./httpStatusPolicy.js";
import {
	type DocumentNavigation,
	type DocumentRenderer,
	type DynamicDocumentAttempt,
	type DynamicRenderAttempt,
	unrestrictedNavigation,
} from "./rendering/contracts.js";
import { LATEST_RETRY_AT, parseRetryAfter } from "./retryAfter.js";

export type FetchResult =
	| {
			type: "success";
			content: string | Buffer;
			analysisHtml?: string;
			effectiveUrl: string;
			statusCode: number;
			contentType: string;
			contentLength: number;
			xRobotsTag: string | null;
			releasePdfWork?: WorkLease;
	  }
	| {
			type: "rateLimited";
			statusCode: number;
			retryAfterMs?: number;
	  }
	| {
			type: "transientFailure";
			statusCode: number;
			retryAfterMs?: number;
	  }
	| {
			type: "permanentFailure";
			statusCode: number;
	  }
	| {
			type: "unsupported";
			statusCode: number;
			contentType: string;
	  }
	| {
			type: "blocked";
			statusCode: number;
			reason?: string;
	  };

async function readResponseContent(
	response: Response,
	kind: DocumentKind,
	contentType: string,
	signal?: AbortSignal,
): Promise<
	{ type: "content"; content: string | Buffer; contentLength: number } | { type: "tooLarge" }
> {
	const body = await readLimitedResponseBody(response, maxProcessableDocumentBytes(kind), signal);
	if (body.type === "tooLarge") {
		return { type: "tooLarge" };
	}

	return {
		type: "content",
		content:
			kind === "pdf"
				? Buffer.from(body.bytes.buffer, body.bytes.byteOffset, body.bytes.byteLength)
				: decodeDocument(body.bytes, contentType, kind),
		contentLength: body.bytes.byteLength,
	};
}

/** Facts about a final document response, whichever transport produced it. */
interface DocumentResponseFacts {
	requestUrl: string;
	statusCode: number;
	contentType: string;
	retryAfter: string | null;
}

type FetchFailure = Exclude<FetchResult, { type: "success" }>;

function interruptedResponse(statusCode: number): FetchFailure {
	return { type: "transientFailure", statusCode };
}

function responseTooLarge(requestUrl: string, statusCode: number): FetchFailure {
	return { type: "blocked", statusCode, reason: `Response too large for ${requestUrl}` };
}

/** The single policy that decides whether a final document response is crawlable content. */
function classifyDocumentResponse(facts: DocumentResponseFacts): DocumentKind | FetchFailure {
	const { requestUrl, statusCode, contentType } = facts;
	const rateLimited = isRateLimitedStatus(statusCode);
	if (rateLimited || isTransientFetchFailureStatus(statusCode)) {
		const retryAfterMs = parseRetryAfter(facts.retryAfter);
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
	if (statusCode < 200 || statusCode >= 300) {
		return { type: "permanentFailure", statusCode };
	}
	return documentKind(contentType) ?? { type: "unsupported", statusCode, contentType };
}

export interface FetchServiceDependencies {
	httpClient: HttpClient;
	dynamicRenderer: DocumentRenderer;
	onAcquisition?: (mode: "Browser" | "HTTP", url: string) => void;
	logger: Logger;
	/** The seed URL granted the localhost capability on its first request, if any. */
	localSeedUrl?: string;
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
		signal?: AbortSignal,
		navigation: DocumentNavigation = unrestrictedNavigation,
	): Promise<FetchResult> {
		let staticUrl = requestUrl;
		if (this.deps.dynamicRenderer.isEnabled()) {
			this.deps.onAcquisition?.("Browser", requestUrl);
			using renderClock = new AcquisitionDeadline(this.deadlines.renderMs, signal);
			const renderSignal = renderClock.signal;
			const renderNavigation = renderClock.wrap(navigation);
			// Headers can arrive before an interrupted body, or before the render deadline.
			let receivedStatus = 0;
			let dynamicResult: DynamicRenderAttempt | undefined;
			try {
				dynamicResult = await this.deps.dynamicRenderer.render(
					requestUrl,
					renderSignal,
					renderNavigation,
					(status) => {
						receivedStatus = status;
					},
				);
			} catch (error) {
				signal?.throwIfAborted();
				if (renderSignal.aborted) return interruptedResponse(receivedStatus);
				this.deps.logger.warn(
					`[Fetch] Dynamic render failed for ${requestUrl}; falling back to static crawl: ${getErrorMessage(error)}`,
				);
			}
			if (dynamicResult?.type === "raw") {
				return await this.consumeResponse(
					dynamicResult.response,
					dynamicResult.url,
					requestUrl,
					renderNavigation.queued,
					renderSignal,
					signal,
				);
			}
			if (renderSignal.aborted) {
				signal?.throwIfAborted();
				return interruptedResponse(receivedStatus);
			}
			if (dynamicResult?.type === "staticFallback") {
				staticUrl = dynamicResult.targetUrl ?? requestUrl;
			} else if (dynamicResult) {
				return this.dynamicFetchResult(requestUrl, dynamicResult, receivedStatus);
			}
		}

		// Consent-sensitive domains should not silently degrade to static junk when
		// the dynamic path already proved access is blocked by an interstitial wall.
		this.deps.onAcquisition?.("HTTP", staticUrl);
		this.deps.logger.info(`[Fetch] Static crawl for ${staticUrl}`);
		using clock = new AcquisitionDeadline(this.deadlines.documentMs, signal);
		const documentSignal = clock.signal;
		const { authorize, onRedirect, queued } = clock.wrap(navigation);
		let response: Response;
		try {
			response = await this.deps.httpClient.fetch({
				url: staticUrl,
				headers: FETCH_HEADERS,
				signal: documentSignal,
				allowLocalhostOnInitialRequest: staticUrl === this.deps.localSeedUrl,
				authorize,
				onRedirect,
			});
		} catch (error) {
			signal?.throwIfAborted();
			if (isOutboundPolicyError(error)) {
				return { type: "blocked", statusCode: 0, reason: error.message };
			}
			this.deps.logger.warn(
				`[Fetch] Transient fetch failure for ${requestUrl}: ${getErrorMessage(error)}`,
			);
			return interruptedResponse(0);
		}
		return await this.consumeResponse(
			response,
			staticUrl,
			requestUrl,
			queued,
			documentSignal,
			signal,
		);
	}

	private async consumeResponse(
		response: Response,
		staticUrl: string,
		requestUrl: string,
		queued: DocumentNavigation["queued"],
		documentSignal: AbortSignal,
		signal?: AbortSignal,
	): Promise<FetchResult> {
		if (documentSignal.aborted) {
			await disposeResponseBody(response);
			signal?.throwIfAborted();
			return interruptedResponse(response.status);
		}

		const contentType = response.headers.get("content-type") ?? "";
		const kind = classifyDocumentResponse({
			requestUrl,
			statusCode: response.status,
			contentType,
			retryAfter: response.headers.get("retry-after"),
		});
		if (typeof kind !== "string") {
			await disposeResponseBody(response);
			return kind;
		}

		let releasePdfWork: WorkLease | undefined;
		try {
			if (kind === "pdf") {
				// A body can take 50 MB, so it stays on the wire until its turn. Servers that give up on
				// a reader who pauses, often after a minute, break it off and cost the page a retry.
				releasePdfWork = await queued(() => this.deps.acquirePdfWork(documentSignal));
			}
		} catch (error) {
			await disposeResponseBody(response);
			throw error;
		}
		let readContent: Awaited<ReturnType<typeof readResponseContent>>;
		try {
			readContent = await readResponseContent(response, kind, contentType, documentSignal);
		} catch (error) {
			releasePdfWork?.();
			signal?.throwIfAborted();
			this.deps.logger.warn(
				`[Fetch] Response interrupted for ${requestUrl}: ${getErrorMessage(error)}`,
			);
			return interruptedResponse(response.status);
		}
		if (readContent.type === "tooLarge") {
			releasePdfWork?.();
			return responseTooLarge(requestUrl, response.status);
		}
		return {
			type: "success",
			content: readContent.content,
			effectiveUrl: response.url || staticUrl,
			statusCode: response.status,
			contentType,
			contentLength: readContent.contentLength,
			xRobotsTag: response.headers.get("x-robots-tag"),
			...(releasePdfWork ? { releasePdfWork } : {}),
		};
	}

	private dynamicFetchResult(
		requestUrl: string,
		attempt: DynamicDocumentAttempt,
		receivedStatus: number,
	): FetchResult {
		switch (attempt.type) {
			case "consentBlocked":
				this.deps.logger.warn(attempt.message);
				return { type: "blocked", statusCode: attempt.statusCode, reason: attempt.message };
			case "policyBlocked":
				return { type: "blocked", statusCode: 0, reason: attempt.message };
			case "transportFailure":
				this.deps.logger.warn(
					`[Fetch] Dynamic document transport failed for ${requestUrl}: ${attempt.message}`,
				);
				return interruptedResponse(receivedStatus);
			case "tooLarge":
				return responseTooLarge(requestUrl, attempt.statusCode);
			case "unsupported":
				return {
					type: "unsupported",
					statusCode: attempt.statusCode,
					contentType: attempt.contentType,
				};
			case "success": {
				const page = attempt.result;
				const kind = classifyDocumentResponse({
					requestUrl,
					statusCode: page.statusCode,
					contentType: page.contentType,
					retryAfter: page.retryAfter,
				});
				if (typeof kind !== "string") return kind;
				return {
					type: "success",
					content: page.content,
					...(page.analysisHtml !== undefined ? { analysisHtml: page.analysisHtml } : {}),
					effectiveUrl: page.effectiveUrl,
					statusCode: page.statusCode,
					contentType: page.contentType,
					contentLength: Buffer.byteLength(page.content, "utf8"),
					xRobotsTag: page.xRobotsTag,
				};
			}
		}
	}
}
