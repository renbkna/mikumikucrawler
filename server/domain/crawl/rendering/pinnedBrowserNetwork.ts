import type { BrowserContextOptions, Frame, Page, Request, WebSocketRoute } from "playwright";
import type { Logger } from "../../../config/logging.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import type { MainDocument, MainNavigation } from "./mainDocument.js";
import { createDynamicRouteBudget, createDynamicSubrequestAdmission } from "./pageBudget.js";
import { type PausedRoute, pausedByPlaywright, routeRedirectedDocuments } from "./pausedRoute.js";
import { fulfillRouteWithPinnedHttpClient, type PageRequestContext } from "./routeAnswer.js";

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
	extends Pick<PageRequestContext, "httpClient" | "signal" | "lifetime"> {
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
): Promise<void> {
	const { httpClient, signal, lifetime } = options;
	const context = page.context();
	const mainFrame = page.mainFrame();
	await context.addInitScript(() => {
		Object.defineProperties(globalThis, {
			RTCPeerConnection: { value: undefined, writable: false, configurable: false },
			webkitRTCPeerConnection: { value: undefined, writable: false, configurable: false },
			WebTransport: { value: undefined, writable: false, configurable: false },
		});
	});
	let { allowLocalhost } = options;
	// Each main-document load, such as the reload after accepting a consent wall, starts a
	// fresh budget; loops stay bounded by the render deadline and subrequest admission.
	let budget = createDynamicRouteBudget();
	const subrequests = createDynamicSubrequestAdmission();
	const shared = { httpClient, signal, subrequests };

	const answerDocument = async (route: PausedRoute, navigation: MainNavigation | undefined) => {
		if (!navigation) return route.abort("aborted");
		budget = createDynamicRouteBudget();
		const document = { ...navigation, allowLocalhost };
		allowLocalhost = false;
		await fulfillRouteWithPinnedHttpClient(route, {
			...shared,
			lifetime: navigation.signal,
			budget,
			document,
		});
	};
	/** The first request of the main frame's last navigation, which stands for all its redirects. */
	let navigating: Request | undefined;
	const answerRequest = async (route: PausedRoute, request: Request) => {
		const frame = requestingFrame(request, page);
		if (!frame) return route.abort("failed");
		// Documents in other frames are subrequests, not the crawled document.
		if (request.resourceType() !== "document" || frame !== mainFrame) {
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
	await context.routeWebSocket("**/*", abortWebSocketRoute);
}
