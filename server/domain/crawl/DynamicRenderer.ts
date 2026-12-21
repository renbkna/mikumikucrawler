import type { Browser, Page } from "playwright";
import { normalizeCanonicalHttpUrl } from "../../../shared/url.js";
import type { Logger } from "../../config/logging.js";
import { DYNAMIC_RENDERER_CONSTANTS, FETCH_HEADERS, TIMEOUT_CONSTANTS } from "../../constants.js";
import type { HttpClient } from "../../outbound/HttpClient.js";
import { onAbort } from "../../utils/abort.js";
import { getErrorMessage } from "../../utils/helpers.js";
import { disposeResponseBody } from "../../utils/responseBody.js";
import { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import { isUnresolvedStrictConsentWall } from "./consent.js";
import { BrowserHost } from "./rendering/BrowserHost.js";
import {
	extractRenderedSnapshot,
	isClosedBrowserTargetError,
	isRecoverableBrowserError,
	openBrowserPageWithRetry,
	waitForReadableBody,
} from "./rendering/browserPage.js";
import { handleConsentModals } from "./rendering/consentInteraction.js";
import type {
	CrawlRenderer,
	DocumentNavigation,
	DynamicRenderAttempt,
	InitializeResult,
} from "./rendering/contracts.js";
import {
	configurePinnedBrowserContext,
	createDynamicBrowserContextOptions,
	type DynamicDocumentResponse,
	type DynamicRouteResult,
} from "./rendering/pinnedBrowserNetwork.js";

function classifyDocumentRouteFailure(
	result: DynamicRouteResult,
	itemUrl: string,
): DynamicRenderAttempt | undefined {
	if (result.type === "raw") return result;
	if (result.type !== "aborted") return undefined;
	if (result.reason === "policy" || result.reason === "unsupported-method") {
		return {
			type: "policyBlocked",
			message: result.message ?? `Dynamic document navigation denied for ${itemUrl}`,
		};
	}
	if (result.reason === "unsupported-content") {
		return {
			type: "unsupported",
			contentType: result.contentType,
			statusCode: result.statusCode,
		};
	}
	if (result.reason === "request-budget") {
		return {
			type: "policyBlocked",
			message: result.message ?? `Dynamic document request budget exhausted for ${itemUrl}`,
		};
	}
	if (result.reason === "response-budget" || result.reason === "response-too-large") {
		return { type: "tooLarge", statusCode: result.statusCode ?? 0 };
	}
	return {
		type: "transportFailure",
		message: result.message ?? `Dynamic document transport failed for ${itemUrl}`,
	};
}

const RENDERER_UNAVAILABLE: DynamicRenderAttempt = {
	type: "staticFallback",
	reason: "renderer-unavailable",
};

/**
 * Dynamic renderer contract:
 * - leases a shared browser and owns one isolated context per rendered page
 * - classifies dynamic fetches as success, consentBlocked, or static fallback
 * - never uses Playwright's native HTTP(S) network path; browser requests are
 *   fulfilled through the same pinned HTTP client used by static crawling
 */
export interface DynamicRendererDependencies {
	/** Whether the crawl requested JS rendering. */
	enabled: boolean;
	logger: Logger;
	httpClient: HttpClient;
	/** The seed URL granted the localhost capability on its first document request, if any. */
	localSeedUrl?: string;
	host?: BrowserHost;
}

export class DynamicRenderer implements CrawlRenderer {
	private readonly logger: Logger;
	private readonly httpClient: HttpClient;
	private readonly localSeedUrl: string | undefined;
	private readonly host: BrowserHost;
	private releaseHost: (() => Promise<void>) | undefined;
	private browser: Browser | null = null;
	private enabled: boolean;

	private closePromise: Promise<void> | null = null;
	private closed = false;

	constructor(deps: DynamicRendererDependencies) {
		this.enabled = deps.enabled;
		this.logger = deps.logger;
		this.httpClient = deps.httpClient;
		this.localSeedUrl = deps.localSeedUrl;
		this.host = deps.host ?? new BrowserHost(deps.logger);
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	private disableDynamic(reason: string): void {
		this.enabled = false;
		this.logger.warn(reason);
	}

	async initialize(signal?: AbortSignal): Promise<InitializeResult> {
		if (this.closed) return { dynamicEnabled: false };
		signal?.throwIfAborted();
		if (!this.isEnabled()) {
			return { dynamicEnabled: false };
		}

		using _closeOnAbort = onAbort(signal, () => void this.close());
		try {
			await this.connect(signal);
			signal?.throwIfAborted();
			return { dynamicEnabled: this.isEnabled() };
		} catch (err) {
			signal?.throwIfAborted();
			await this.closeResources();
			this.disableDynamic(`Failed to launch Playwright: ${getErrorMessage(err)}`);
			return {
				dynamicEnabled: false,
				fallbackLog: "Falling back to static crawling: dynamic renderer failed to start",
			};
		}
	}

	private async connect(signal?: AbortSignal) {
		this.releaseHost ??= this.host.retain();
		const browser = await this.host.connect(signal);
		if (!this.closed) this.browser = browser;
	}

	private async openPage(signal?: AbortSignal): Promise<Page> {
		const browser = this.browser;
		if (!browser) {
			throw new Error("Cannot open a page before the browser is initialized");
		}

		const createPage = async () => {
			const context = await browser.newContext(createDynamicBrowserContextOptions());
			let closePromise: Promise<void> | undefined;
			const closeContext = () => (closePromise ??= context.close().catch(() => undefined));
			using _closeOnAbort = onAbort(signal, () => void closeContext());
			try {
				signal?.throwIfAborted();
				const page = await context.newPage();
				signal?.throwIfAborted();
				return page;
			} catch (error) {
				await closeContext();
				throw error;
			}
		};

		return openBrowserPageWithRetry(
			createPage,
			(error) => {
				this.logger.debug(
					`Browser page acquisition failed; retrying with a fresh context: ${getErrorMessage(error)}`,
				);
			},
			signal,
			{
				isCurrent: () => !this.closed && this.browser === browser,
				close: (page) => this.closePageSafely(page),
			},
		);
	}

	private async configurePage(
		page: Page,
		url: string,
		signal?: AbortSignal,
		onDocumentResult?: (result: DynamicRouteResult, url: string) => void,
		navigation?: DocumentNavigation,
		onDocumentStatus?: (statusCode: number) => void,
	): Promise<void> {
		await page.setViewportSize(DYNAMIC_RENDERER_CONSTANTS.VIEWPORT);
		await page.setExtraHTTPHeaders({
			Accept: FETCH_HEADERS.Accept,
			"Accept-Language": FETCH_HEADERS["Accept-Language"],
			"Accept-Encoding": FETCH_HEADERS["Accept-Encoding"],
			"User-Agent": FETCH_HEADERS["User-Agent"],
			DNT: "1",
		});

		await configurePinnedBrowserContext(page.context(), {
			httpClient: this.httpClient,
			mainFrame: page.mainFrame(),
			...(signal ? { signal } : {}),
			...(url === this.localSeedUrl ? { seedUrl: url } : {}),
			...(onDocumentResult ? { onDocumentResult } : {}),
			...(onDocumentStatus ? { onDocumentStatus } : {}),
			...(navigation
				? { authorizeDocumentDestination: navigation.authorize, onRedirect: navigation.onRedirect }
				: {}),
		});

		page.on("dialog", (dialog) => {
			dialog.dismiss().catch((err) => {
				this.logger.debug(`Failed to dismiss dialog: ${getErrorMessage(err)}`);
			});
		});
	}

	async render(
		url: string,
		signal?: AbortSignal,
		navigation?: DocumentNavigation,
		onDocumentStatus?: (statusCode: number) => void,
	): Promise<DynamicRenderAttempt> {
		signal?.throwIfAborted();
		if (!this.isEnabled()) return RENDERER_UNAVAILABLE;

		if (!this.browser?.isConnected()) {
			try {
				await this.connect(signal);
			} catch (err) {
				signal?.throwIfAborted();
				await this.closeResources();
				this.disableDynamic(`Failed to relaunch Playwright: ${getErrorMessage(err)}`);
				return RENDERER_UNAVAILABLE;
			}
		}
		if (!this.browser) return RENDERER_UNAVAILABLE;

		return this.host.withPage(
			signal,
			() => this.openPage(signal),
			(page) => this.renderPage(page, url, signal, navigation, onDocumentStatus),
		);
	}

	private async renderPage(
		page: Page,
		url: string,
		signal?: AbortSignal,
		navigation?: DocumentNavigation,
		onDocumentStatus?: (statusCode: number) => void,
	): Promise<DynamicRenderAttempt> {
		let abortCleanup: Promise<void> | undefined;
		let documentRouteFailure: DynamicRenderAttempt | undefined;
		let acceptingRoutes = true;
		const documentState: { response: DynamicDocumentResponse | null; url: string } = {
			response: null,
			url,
		};
		const contentUnavailable = (): DynamicRenderAttempt => ({
			type: "staticFallback",
			reason: "content-unavailable",
			targetUrl: documentState.url,
		});
		// The route handler records document failures asynchronously; after every
		// awaited page step, a recorded failure outranks what the page shows.
		const routeFailure = () => {
			signal?.throwIfAborted();
			return documentRouteFailure;
		};

		try {
			using _closeOnAbort = onAbort(signal, () => {
				abortCleanup ??= this.closePageSafely(page);
			});
			{
				using clock = new AcquisitionDeadline(TIMEOUT_CONSTANTS.DOCUMENT_FETCH, signal);
				using _stopNavigation = onAbort(clock.signal, () => {
					abortCleanup ??= this.closePageSafely(page);
				});
				await this.configurePage(
					page,
					url,
					clock.signal,
					(result, routedUrl) => {
						if (
							!acceptingRoutes ||
							documentRouteFailure ||
							(result.type === "raw" && clock.signal.aborted)
						) {
							if (result.type === "raw") void disposeResponseBody(result.response);
							return;
						}
						documentState.response =
							result.type === "fulfilled" ? (result.documentResponse ?? null) : null;
						documentState.url = documentState.response?.url ?? routedUrl;
						documentRouteFailure = classifyDocumentRouteFailure(result, routedUrl);
					},
					clock.wrap(navigation),
					(status) => {
						if (acceptingRoutes && !documentRouteFailure) onDocumentStatus?.(status);
					},
				);
				signal?.throwIfAborted();

				await page.goto(url, {
					waitUntil: "domcontentloaded",
					timeout: 0,
				});
				clock.signal.throwIfAborted();
			}
			const navigationFailure = routeFailure();
			if (navigationFailure) return navigationFailure;

			await waitForReadableBody(page, "navigation", signal);
			const readinessFailure = routeFailure();
			if (readinessFailure) return readinessFailure;

			const consentBypass = await handleConsentModals(page, documentState.url, this.logger, signal);
			const consentFailure = routeFailure();
			if (consentFailure) return consentFailure;
			if (consentBypass.bypassed) {
				await waitForReadableBody(page, "consent", signal);
				const reloadFailure = routeFailure();
				if (reloadFailure) return reloadFailure;
			}
			if (isUnresolvedStrictConsentWall(consentBypass, documentState.url)) {
				return {
					type: "consentBlocked",
					message: `Consent wall could not be bypassed for ${documentState.url}`,
					statusCode: documentState.response?.statusCode ?? 0,
				};
			}

			const finalDocumentResponse = documentState.response;
			const extracted = page.isClosed() ? null : await extractRenderedSnapshot(page, signal);
			const extractionFailure = routeFailure();
			if (extractionFailure) return extractionFailure;
			if (extracted === "tooLarge")
				return { type: "tooLarge", statusCode: finalDocumentResponse?.statusCode ?? 0 };
			// A navigation after the snapshot began makes the snapshot's document unknown.
			if (!extracted || finalDocumentResponse !== documentState.response) {
				return contentUnavailable();
			}

			const normalizedEffectiveUrl = normalizeCanonicalHttpUrl(extracted.effectiveUrl);
			if ("error" in normalizedEffectiveUrl) return contentUnavailable();

			return {
				type: "success",
				result: {
					...extracted,
					effectiveUrl: normalizedEffectiveUrl.url,
					statusCode: finalDocumentResponse?.statusCode ?? 200,
					contentType: finalDocumentResponse?.contentType ?? "text/html",
					xRobotsTag: finalDocumentResponse?.xRobotsTag ?? null,
					retryAfter: finalDocumentResponse?.retryAfter ?? null,
				},
			};
		} catch (err) {
			const failure = routeFailure();
			if (failure) return failure;

			if (isRecoverableBrowserError(err)) {
				this.logger.debug(
					`Recoverable browser error for ${url}, falling back to static crawling: ${getErrorMessage(err)}`,
				);
			} else {
				this.logger.warn(
					`Unexpected error during dynamic rendering of ${url}: ${getErrorMessage(err)}`,
				);
			}
			return contentUnavailable();
		} finally {
			// Routes can still finish during context.close. The selected result is already fixed.
			acceptingRoutes = false;
			await (abortCleanup ?? this.closePageSafely(page));
			if (signal?.aborted && documentRouteFailure?.type === "raw")
				await disposeResponseBody(documentRouteFailure.response);
		}
	}

	private async closePageSafely(page: Page): Promise<void> {
		try {
			await page.context().close();
		} catch (error) {
			if (!isClosedBrowserTargetError(error)) {
				this.logger.debug(`Error closing page: ${getErrorMessage(error)}`);
			}
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		this.enabled = false;
		this.closePromise ??= this.closeResources();
		return this.closePromise;
	}

	private async closeResources(): Promise<void> {
		this.browser = null;
		const release = this.releaseHost;
		this.releaseHost = undefined;
		await release?.();
	}
}
