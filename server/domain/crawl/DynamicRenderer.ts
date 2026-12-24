import type { Browser, Page } from "playwright";
import { normalizeCanonicalHttpUrl } from "../../../shared/url.js";
import type { Logger } from "../../config/logging.js";
import { TIMEOUT_CONSTANTS } from "../../constants.js";
import type { HttpClient } from "../../outbound/HttpClient.js";
import { onAbort } from "../../utils/abort.js";
import { getErrorMessage } from "../../utils/helpers.js";
import { disposeResponseBody } from "../../utils/responseBody.js";
import type { AcquisitionDeadline } from "./AcquisitionDeadline.js";
import { requiresStrictConsentBypass } from "./consent.js";
import type { BrowserHost } from "./rendering/BrowserHost.js";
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
import type { PageLoading } from "./rendering/pageBudget.js";
import {
	configurePinnedBrowserPage,
	createDynamicBrowserContextOptions,
} from "./rendering/pinnedBrowserNetwork.js";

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
	host: BrowserHost;
	/**
	 * The browser did not start, or not again, and the rest of the crawl goes on without rendering.
	 * Called at most once, with what to tell the user.
	 */
	onUnavailable?: (warning: string) => void;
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
	private readonly host: BrowserHost;
	private readonly onUnavailable: (warning: string) => void;
	private state: RendererState;

	constructor(deps: DynamicRendererDependencies) {
		this.state = deps.enabled ? { phase: "idle" } : { phase: "off", released: Promise.resolve() };
		this.logger = deps.logger;
		this.httpClient = deps.httpClient;
		this.host = deps.host;
		this.onUnavailable = deps.onUnavailable ?? (() => {});
	}

	isEnabled(): boolean {
		return this.state.phase !== "off";
	}

	async initialize(signal?: AbortSignal): Promise<void> {
		if (!this.isEnabled()) return;
		signal?.throwIfAborted();

		using _closeOnAbort = onAbort(signal, () => void this.close());
		try {
			await this.connect(signal);
			signal?.throwIfAborted();
		} catch (err) {
			signal?.throwIfAborted();
			await this.goOnWithoutBrowser("launch", err);
		}
	}

	private async goOnWithoutBrowser(failed: "launch" | "relaunch", reason: unknown): Promise<void> {
		// Off already if another page found out first, or if the run has closed the renderer.
		const isNews = this.isEnabled();
		const released = this.turnOff();
		if (isNews) {
			this.logger.warn(`Failed to ${failed} Playwright: ${getErrorMessage(reason)}`);
			this.onUnavailable("Falling back to static crawling: dynamic renderer failed to start");
		}
		await released;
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

	async render(
		url: string,
		navigation: DocumentNavigation,
		deadline: AcquisitionDeadline,
		onDocumentStatus: (statusCode: number) => void = () => {},
	): Promise<DynamicRenderAttempt> {
		const { signal } = deadline;
		signal.throwIfAborted();
		if (!this.isEnabled()) return { type: "staticFallback", targetUrl: url };

		try {
			await this.connect(signal);
		} catch (err) {
			signal.throwIfAborted();
			await this.goOnWithoutBrowser("relaunch", err);
		}
		if (!this.isEnabled()) return { type: "staticFallback", targetUrl: url };

		return this.host.withPage(
			signal,
			() => this.openPage(signal),
			(page) => this.renderPage(page, url, navigation, onDocumentStatus, deadline),
			navigation.queued,
		);
	}

	private async renderPage(
		page: Page,
		url: string,
		navigation: DocumentNavigation,
		onDocumentStatus: (statusCode: number) => void,
		deadline: AcquisitionDeadline,
	): Promise<DynamicRenderAttempt> {
		const { signal } = deadline;
		let abortCleanup: Promise<void> | undefined;
		// Ends once the result is decided: later route results count for nothing.
		const lifetime = new AbortController();
		const main = new MainDocument(url, navigation, onDocumentStatus, lifetime.signal);
		const contentUnavailable = (): DynamicRenderAttempt => ({
			type: "staticFallback",
			targetUrl: main.url,
		});
		// Routes report asynchronously. After every awaited page step, an outcome they
		// settled outranks what the page shows.
		const routeOutcome = () => {
			signal.throwIfAborted();
			return main.outcome;
		};

		try {
			using _closeOnAbort = onAbort(signal, () => {
				abortCleanup ??= this.closePageSafely(page);
			});
			let loading: PageLoading;
			{
				using limit = deadline.stage(TIMEOUT_CONSTANTS.DOCUMENT_FETCH);
				using _stopNavigation = onAbort(limit.signal, () => {
					abortCleanup ??= this.closePageSafely(page);
				});
				loading = await configurePinnedBrowserPage(page, {
					httpClient: this.httpClient,
					signal: limit.signal,
					main,
					allowLocalhost: navigation.allowLocalhost,
					logger: this.logger,
				});
				page.on("dialog", (dialog) => {
					dialog.dismiss().catch((err) => {
						this.logger.debug(`Failed to dismiss dialog: ${getErrorMessage(err)}`);
					});
				});
				signal.throwIfAborted();

				// Chromium stops loading a document as soon as the page starts to leave it, so one that
				// leaves too early is cut short and never reports that it was loaded.
				const loaded = await Promise.race([
					page.goto(url, { waitUntil: "domcontentloaded", timeout: 0 }).then(() => true),
					main.nextDecision().then(() => false),
				]);
				const navigationOutcome = routeOutcome();
				if (navigationOutcome) return navigationOutcome;
				if (!loaded && !(await isDocumentLoaded(page))) return contentUnavailable();
				limit.signal.throwIfAborted();
			}

			await waitForReadableBody(page, loading, "navigation", deadline);
			const readinessOutcome = routeOutcome();
			if (readinessOutcome) return readinessOutcome;

			const consent = await dismissConsentPrompt(page, {
				url: main.url,
				logger: this.logger,
				nextDecision: () => main.nextDecision(),
				deadline,
			});
			const consentOutcome = routeOutcome();
			if (consentOutcome) return consentOutcome;
			if (consent === "dismissed") {
				await waitForReadableBody(page, loading, "consent", deadline);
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
			const extracted = page.isClosed() ? null : await extractRenderedSnapshot(page, deadline);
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
			if (signal.aborted && main.outcome?.type === "raw")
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
