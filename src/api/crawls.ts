import type {
	CrawlEventEnvelope,
	CrawlExportFormat,
	CrawlOptions,
	CrawlRecoverySnapshot,
	CrawlSummary,
	ResumableSessionSummary,
	StopCrawlMode,
} from "../../shared/contracts/index.js";
import {
	CrawlEventTypeValues,
	isCrawlRecoverySnapshot,
	isCrawlSummary,
	isDeleteCrawlResponse,
	isResumableCrawlListResponse,
} from "../../shared/contracts/index.js";
import { parseCrawlEventEnvelope } from "../../shared/contracts/validation.js";
import { api, createCrawlEventSource, getCrawlExportUrl } from "./client";
import { getApiErrorMessage } from "./errors";
import { createRequestSignal } from "./requestLifetime";
import { type ApiResult, mapApiResult, unwrapApiResponse } from "./result";

const CRAWL_RESPONSE_MESSAGES = {
	invalid: "Unexpected crawl response",
	mismatch: "Crawl response identity mismatch",
};

const CRAWL_RECOVERY_RESPONSE_MESSAGES = {
	invalid: "Unexpected crawl recovery response",
	mismatch: "Crawl recovery response identity mismatch",
};

function crawlSummaryContract(crawlId: string) {
	return {
		isValid: isCrawlSummary,
		invalidMessage: CRAWL_RESPONSE_MESSAGES.invalid,
		identity: {
			matches: (crawl: CrawlSummary) => crawl.id === crawlId,
			message: CRAWL_RESPONSE_MESSAGES.mismatch,
		},
	};
}

function crawlRecoverySnapshotContract(
	crawlId: string,
	messages: { invalid: string; mismatch: string },
) {
	return {
		isValid: isCrawlRecoverySnapshot,
		invalidMessage: messages.invalid,
		identity: {
			matches: (snapshot: CrawlRecoverySnapshot) => snapshot.crawl.id === crawlId,
			message: messages.mismatch,
		},
	};
}

export async function createCrawl(
	crawlId: string,
	options: CrawlOptions,
	lifetimeSignal?: AbortSignal,
): Promise<ApiResult<CrawlSummary>> {
	const signal = createRequestSignal(lifetimeSignal);
	const response = await api.api.crawls.post({ id: crawlId, options }, { fetch: { signal } });
	return unwrapApiResponse(response, crawlSummaryContract(crawlId));
}

async function requestSnapshot(
	crawlId: string,
	action: "snapshot" | "resume" | StopCrawlMode,
	lifetimeSignal?: AbortSignal,
): Promise<ApiResult<CrawlRecoverySnapshot>> {
	const crawl = api.api.crawls({ id: crawlId });
	const options = { fetch: { signal: createRequestSignal(lifetimeSignal) } };
	const response =
		action === "snapshot"
			? await crawl.snapshot.get(options)
			: action === "resume"
				? await crawl.resume.post(undefined, options)
				: await crawl.stop.post({ mode: action }, options);
	return unwrapApiResponse(
		response,
		crawlRecoverySnapshotContract(
			crawlId,
			action === "snapshot" ? CRAWL_RECOVERY_RESPONSE_MESSAGES : CRAWL_RESPONSE_MESSAGES,
		),
	);
}

export function getCrawlRecoverySnapshot(crawlId: string, lifetimeSignal?: AbortSignal) {
	return requestSnapshot(crawlId, "snapshot", lifetimeSignal);
}

export function stopCrawl(
	crawlId: string,
	mode: StopCrawlMode = "pause",
	lifetimeSignal?: AbortSignal,
) {
	return requestSnapshot(crawlId, mode, lifetimeSignal);
}

export function resumeCrawl(crawlId: string, lifetimeSignal?: AbortSignal) {
	return requestSnapshot(crawlId, "resume", lifetimeSignal);
}

export async function listResumableCrawls(
	lifetimeSignal?: AbortSignal,
): Promise<ApiResult<ResumableSessionSummary[]>> {
	const signal = createRequestSignal(lifetimeSignal);
	const response = await api.api.crawls.resumable.get({ fetch: { signal } });
	return mapApiResult(
		unwrapApiResponse(response, {
			isValid: isResumableCrawlListResponse,
			invalidMessage: "Unexpected crawl list response",
		}),
		(list) => list.crawls,
	);
}

export async function deleteCrawl(
	crawlId: string,
	lifetimeSignal?: AbortSignal,
): Promise<ApiResult<void>> {
	const signal = createRequestSignal(lifetimeSignal);
	const response = await api.api.crawls({ id: crawlId }).delete(undefined, { fetch: { signal } });
	return mapApiResult(
		unwrapApiResponse(response, {
			isValid: isDeleteCrawlResponse,
			invalidMessage: "Unexpected delete response",
		}),
		() => undefined,
	);
}

export async function downloadCrawlExport(
	crawlId: string,
	format: CrawlExportFormat,
	signal?: AbortSignal,
): Promise<ApiResult<{ blob: Blob; filename: string }>> {
	const response = await fetch(getCrawlExportUrl(crawlId, format), { signal: signal ?? null });
	if (!response.ok) {
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			// The status still identifies non-JSON failures.
		}
		return {
			ok: false,
			error: getApiErrorMessage(body, `Export failed (${response.status})`),
			status: response.status,
		};
	}

	const filename = response.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1];
	return {
		ok: true,
		data: {
			blob: await response.blob(),
			filename: filename ?? `crawl-export.${format}`,
		},
	};
}

function createEnvelopeListener(
	handler: (event: CrawlEventEnvelope) => void,
	onInvalidEvent: () => void,
): EventListener {
	return (event) => {
		if (!(event instanceof MessageEvent) || typeof event.data !== "string") {
			onInvalidEvent();
			return;
		}

		const envelope = parseCrawlEventEnvelope(event.data);
		if (envelope) {
			handler(envelope);
		} else {
			onInvalidEvent();
		}
	};
}

export function subscribeToCrawlEvents(
	crawlId: string,
	handlers: {
		onOpen: () => void;
		onError: () => void;
		onInvalidEvent: () => void;
		onEvent: (event: CrawlEventEnvelope) => void;
	},
) {
	const source = createCrawlEventSource(crawlId);
	const handleEnvelope = createEnvelopeListener(handlers.onEvent, handlers.onInvalidEvent);

	source.addEventListener("open", handlers.onOpen);
	source.addEventListener("error", handlers.onError);

	for (const type of CrawlEventTypeValues) {
		source.addEventListener(type, handleEnvelope);
	}

	return { close: () => source.close() };
}
