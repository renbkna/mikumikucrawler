import type { Browser, Page } from "playwright";
import { normalizeCanonicalHttpUrl } from "../../../shared/url.js";
import type { Logger } from "../../config/logging.js";
import { DYNAMIC_RENDERER_CONSTANTS, TIMEOUT_CONSTANTS } from "../../constants.js";
import type { HttpClient } from "../../outbound/HttpClient.js";
import { onAbort } from "../../utils/abort.js";
import { getErrorMessage } from "../../utils/helpers.js";
import { disposeResponseBody } from "../../utils/responseBody.js";
import { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import { requiresStrictConsentBypass } from "./consent.js";
import { BrowserHost } from "./rendering/BrowserHost.js";
import {
	extractRenderedSnapshot,
	isClosedBrowserTargetError,
	isDocumentLoaded,
	isRecoverableBrowserError,
	openBrowserPageWithRetry,
	waitForReadableBody,
} from "./rendering/browserPage.js";
import { dismissConsentPrompt } from "./rendering/consentPrompt.js";
import type {
	CrawlRenderer,
	DocumentNavigation,
	DynamicRenderAttempt,
} from "./rendering/contracts.js";
import { MainDocument } from "./rendering/mainDocument.js";
import {
	configurePinnedBrowserPage,
	createDynamicBrowserContextOptions,
	type DynamicRouteResult,
} from "./rendering/pinnedBrowserNetwork.js";

const RENDERER_UNAVAILABLE: DynamicRenderAttempt = {
	type: "staticFallback",
	reason: "renderer-unavailable",
};

/**
 * Dynamic renderer contract:
 * - leases a shared browser and owns one isolated context per rendered page
 * - drops a page's remaining requests and downloads as soon as its result is decided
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

type RendererState =
	/** Rendering was asked for and nothing has needed the browser yet. */
	| { phase: "idle" }
	| { phase: "open"; release(): Promise<void>; browser: Browser | null }
	/** Rendering was not asked for, failed, or was closed. This is final. */
	| { phase: "off"; released: Promise<void> };

export class DynamicRenderer implements CrawlRenderer {
	private readonly logger: Logger;
	private readonly httpClient: HttpClient;
	private readonly localSeedUrl: string | undefined;
	private readonly host: BrowserHost;
	private state: RendererState;

	constructor(deps: DynamicRendererDependencies) {
		this.state = deps.enabled ? { phase: "idle" } : { phase: "off", released: Promise.resolve() };
		this.logger = deps.logger;
		this.httpClient = deps.httpClient;
		this.localSeedUrl = deps.localSeedUrl;
		this.host = deps.host ?? new BrowserHost(deps.logger);
	}

	isEnabled(): boolean {
		return this.state.phase !== "off";
	}

	async initialize(signal?: AbortSignal): Promise<string | undefined> {
		if (!this.isEnabled()) return undefined;
		signal?.throwIfAborted();

		using _closeOnAbort = onAbort(signal, () => void this.close());
		try {
			await this.connect(signal);
			signal?.throwIfAborted();
			return undefined;
		} catch (err) {
			signal?.throwIfAborted();
			await this.turnOff();
			this.logger.warn(`Failed to launch Playwright: ${getErrorMessage(err)}`);
			return "Falling back to static crawling: dynamic renderer failed to start";
		}
	}

	/** Makes sure that an open renderer has a running browser, launched again if it went away. */
	private async connect(signal?: AbortSignal): Promise<void> {
		if (this.state.phase === "idle")
			this.state = { phase: "open", release: this.host.retain(), browser: null };
		if (this.state.phase === "off" || this.state.browser?.isConnected()) return;
		// A renderer that is turned off meanwhile has let go of this object.
		const { state } = this;
		state.browser = await this.host.connect(signal);
	}

	private async openPage(signal?: AbortSignal): Promise<Page> {
		const { state } = this;
		if (state.phase !== "open" || !state.browser) {
			throw new Error("Cannot open a page without a browser");
		}
		const { browser } = state;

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
				isCurrent: () => this.state === state && state.browser === browser,
				close: (page) => this.closePageSafely(page),
			},
		);
	}

	private async configurePage(
		page: Page,
		url: string,
		pageLifetime: AbortSignal,
		signal?: AbortSignal,
		onDocumentResult?: (result: DynamicRouteResult, url: string) => void,
		navigation?: DocumentNavigation,
		onDocumentStatus?: (statusCode: number) => void,
	): Promise<void> {
		await page.setViewportSize(DYNAMIC_RENDERER_CONSTANTS.VIEWPORT);
		await configurePinnedBrowserPage(page, {
			httpClient: this.httpClient,
			pageLifetime,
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

		try {
			await this.connect(signal);
		} catch (err) {
			signal?.throwIfAborted();
			await this.turnOff();
			this.logger.warn(`Failed to relaunch Playwright: ${getErrorMessage(err)}`);
		}
		if (!this.isEnabled()) return RENDERER_UNAVAILABLE;

		return this.host.withPage(
			signal,
			() => this.openPage(signal),
			(page) => this.renderPage(page, url, signal, navigation, onDocumentStatus),
			navigation?.queued,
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
		// Ends once the result is decided: later route results count for nothing.
		const lifetime = new AbortController();
		const main = new MainDocument(url, navigation, onDocumentStatus);
		const contentUnavailable = (): DynamicRenderAttempt => ({
			type: "staticFallback",
			reason: "content-unavailable",
			targetUrl: main.url,
		});
		// Routes report asynchronously. After every awaited page step, an outcome they
		// settled outranks what the page shows.
		const routeOutcome = () => {
			signal?.throwIfAborted();
			return main.outcome;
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
					lifetime.signal,
					clock.signal,
					(result, routedUrl) => {
						if (
							lifetime.signal.aborted ||
							main.outcome ||
							(result.type === "raw" && clock.signal.aborted)
						) {
							if (result.type === "raw") void disposeResponseBody(result.response);
							return;
						}
						main.report(result, routedUrl);
					},
					navigation &&
						clock.wrap({
							...navigation,
							authorize: (target, targetSignal) => main.authorize(target, targetSignal),
							onRedirect: (target) => main.reportRedirect(target),
						}),
					(status) => {
						if (!lifetime.signal.aborted) main.reportStatus(status);
					},
				);
				signal?.throwIfAborted();

				const refused = await Promise.race([
					page.goto(url, { waitUntil: "domcontentloaded", timeout: 0 }).then(() => false),
					main.nextRefusal().then(() => true),
				]);
				// Chromium stops loading a document as soon as the page starts to leave it, so one that
				// is refused to leave too early is cut short and never reports that it was loaded.
				if (refused && !(await isDocumentLoaded(page))) return contentUnavailable();
				clock.signal.throwIfAborted();
			}
			const navigationOutcome = routeOutcome();
			if (navigationOutcome) return navigationOutcome;

			await waitForReadableBody(page, "navigation", signal);
			const readinessOutcome = routeOutcome();
			if (readinessOutcome) return readinessOutcome;

			const consent = await dismissConsentPrompt(page, {
				url: main.url,
				logger: this.logger,
				nextRefusal: () => main.nextRefusal(),
				signal,
			});
			const consentOutcome = routeOutcome();
			if (consentOutcome) return consentOutcome;
			if (consent === "dismissed") {
				await waitForReadableBody(page, "consent", signal);
				const reloadOutcome = routeOutcome();
				if (reloadOutcome) return reloadOutcome;
			}
			if (consent === "unresolved" && requiresStrictConsentBypass(main.url)) {
				return {
					type: "consentBlocked",
					message: `Consent wall could not be bypassed for ${main.url}`,
					statusCode: main.response?.statusCode ?? 0,
				};
			}

			const finalDocumentResponse = main.response;
			const extracted = page.isClosed() ? null : await extractRenderedSnapshot(page, signal);
			const extractionOutcome = routeOutcome();
			if (extractionOutcome) return extractionOutcome;
			if (extracted === "tooLarge")
				return { type: "tooLarge", statusCode: finalDocumentResponse?.statusCode ?? 0 };
			// Without its response the document is unknown, as after a navigation during the snapshot.
			if (!extracted || !finalDocumentResponse || finalDocumentResponse !== main.response) {
				return contentUnavailable();
			}

			const normalizedEffectiveUrl = normalizeCanonicalHttpUrl(extracted.effectiveUrl);
			if ("error" in normalizedEffectiveUrl) return contentUnavailable();

			return {
				type: "success",
				result: {
					...extracted,
					effectiveUrl: normalizedEffectiveUrl.url,
					statusCode: finalDocumentResponse.statusCode,
					contentType: finalDocumentResponse.contentType,
					xRobotsTag: finalDocumentResponse.xRobotsTag,
					retryAfter: finalDocumentResponse.retryAfter,
				},
			};
		} catch (err) {
			const outcome = routeOutcome();
			if (outcome) return outcome;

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
			lifetime.abort();
			await (abortCleanup ?? this.closePageSafely(page));
			if (signal?.aborted && main.outcome?.type === "raw")
				await disposeResponseBody(main.outcome.response);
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
		await this.turnOff();
	}

	/** Ends rendering for this crawl at once, and settles when the browser was released. */
	private turnOff(): Promise<void> {
		if (this.state.phase !== "off") {
			const released = this.state.phase === "open" ? this.state.release() : Promise.resolve();
			this.state = { phase: "off", released };
		}
		return this.state.released;
	}
}
