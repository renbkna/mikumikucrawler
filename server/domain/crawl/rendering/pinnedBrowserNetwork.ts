import type { BrowserContextOptions, Frame, Page, Request } from "playwright";
import type { Logger } from "../../../config/logging.js";
import { DYNAMIC_RENDERER_CONSTANTS } from "../../../constants.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import type { MainDocument, MainNavigation } from "./mainDocument.js";
import { attachOpenShadowRoots } from "./openShadowRoots.js";
import { createDynamicSubrequestAdmission, type PageLoading } from "./pageBudget.js";
import { type PausedRoute, pausedByPlaywright, routeRedirectedDocuments } from "./pausedRoute.js";
import { fulfillRouteWithPinnedHttpClient, type PageRequestContext } from "./routeAnswer.js";

export function createDynamicBrowserContextOptions(): BrowserContextOptions {
	return {
		acceptDownloads: false,
		serviceWorkers: "block",
		viewport: DYNAMIC_RENDERER_CONSTANTS.VIEWPORT,
	};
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
		// Without this it opens WebSockets, and connects ahead of navigations and preconnect hints,
		// before any destination policy runs, to private addresses and through a configured proxy
		// alike. Playwright's routes don't see the WebSockets that a worker opens.
		"--host-resolver-rules=MAP * ~NOTFOUND",
	];
}

/** Runs in the page before its scripts. WebRTC sends without asking the resolver. */
function removeDatagramNetwork(): void {
	Object.defineProperties(globalThis, {
		RTCPeerConnection: { value: undefined, writable: false, configurable: false },
		webkitRTCPeerConnection: { value: undefined, writable: false, configurable: false },
		WebTransport: { value: undefined, writable: false, configurable: false },
	});
}

/**
 * Runs in the page before its scripts. Stylesheets are answered with an empty one, which matches no
 * hash. Scripts that load the styles of a lazy part with a hash would give up the part. Only links
 * already known as preloads keep theirs: without it Chromium asks for a preloaded script again.
 */
function ignoreStylesheetHashes(): void {
	const integrity = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, "integrity");
	Object.defineProperty(HTMLLinkElement.prototype, "integrity", {
		...integrity,
		set(this: HTMLLinkElement, hash: string) {
			if (["preload", "modulepreload"].includes(this.rel)) integrity?.set?.call(this, hash);
		},
	});
}

/**
 * The crawled page's frame that sent a request. Undefined for a pop-up: Playwright has no page
 * for its first request yet, and another page for the later ones.
 */
function requestingFrame(request: Request, page: Page) {
	let frame: Frame;
	try {
		frame = request.frame();
	} catch {
		return undefined;
	}
	return frame.page() === page ? frame : undefined;
}

export interface PinnedBrowserPageOptions
	extends Pick<PageRequestContext, "httpClient" | "signal"> {
	main: MainDocument;
	/** Holds for the first request of the main frame, and no other. */
	allowLocalhost: boolean;
	logger: Logger;
}

/**
 * Answers every request of the page through the pinned client. A pop-up gets nothing: its text is
 * never read, and its address was never checked against the crawl's rules.
 */
export async function configurePinnedBrowserPage(
	page: Page,
	{ main, logger, ...options }: PinnedBrowserPageOptions,
): Promise<PageLoading> {
	const { httpClient, signal } = options;
	const context = page.context();
	const mainFrame = page.mainFrame();
	const steps = [removeDatagramNetwork, ignoreStylesheetHashes, attachOpenShadowRoots];
	await context.addInitScript({ content: steps.map((step) => `(${step})();`).join("\n") });
	let { allowLocalhost } = options;
	const subrequests = createDynamicSubrequestAdmission({ pageUrl: () => main.url });
	const shared = { httpClient, signal, subrequests };

	const answerDocument = async (route: PausedRoute, navigation: MainNavigation | undefined) => {
		if (!navigation) return route.abort("aborted");
		const { load, ...document } = { ...navigation, allowLocalhost };
		allowLocalhost = false;
		const { lifetime, budget } = load;
		await fulfillRouteWithPinnedHttpClient(route, { ...shared, lifetime, budget, document });
	};
	/** The first request of the main frame's last navigation, which stands for all its redirects. */
	let navigating: Request | undefined;
	/** Ends the answer to a subrequest, so that its place is free for the next. */
	const endAnswer = new WeakMap<Request, () => void>();
	const answerRequest = async (route: PausedRoute, request: Request) => {
		const frame = requestingFrame(request, page);
		if (!frame) return route.abort("failed");
		// Documents in other frames are subrequests, not the crawled document.
		if (request.resourceType() !== "document" || frame !== mainFrame) {
			const { lifetime: load, budget } = main.load;
			const givenUp = new AbortController();
			endAnswer.set(request, () => givenUp.abort());
			const lifetime = AbortSignal.any([load, givenUp.signal]);
			await fulfillRouteWithPinnedHttpClient(route, { ...shared, lifetime, budget });
			return;
		}
		navigating = request;
		await answerDocument(route, main.navigate());
	};
	// Nobody awaits a route callback, so whatever it threw would end the whole process.
	const settle = async (route: PausedRoute, answer: Promise<void>): Promise<void> => {
		try {
			await answer;
		} catch (error) {
			logger.error(`A request of a rendered page was not answered: ${getErrorMessage(error)}`);
			await route.abort("failed");
		}
	};
	page.on("requestfailed", (request) => {
		// The page gave it up, or the frame that asked is gone.
		endAnswer.get(request)?.();
		if (request === navigating) main.cancel();
	});
	page.on("framenavigated", (frame) => {
		if (frame === mainFrame) main.commit();
	});
	await context.route("**/*", (paused) => {
		const route = pausedByPlaywright(paused);
		return settle(route, answerRequest(route, paused.request()));
	});
	await routeRedirectedDocuments(page, (route) =>
		settle(route, answerDocument(route, main.navigation)),
	);
	return subrequests;
}
