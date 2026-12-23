import type { BrowserContextOptions, Frame, Page, WebSocketRoute } from "playwright";
import type { Logger } from "../../../config/logging.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import { createDynamicRouteBudget, createDynamicSubrequestAdmission } from "./pageBudget.js";
import { type PausedRoute, pausedByPlaywright, routeRedirectedDocuments } from "./pausedRoute.js";
import {
	fulfillRouteWithPinnedHttpClient,
	type MainDocumentRoute,
	type PageRequestContext,
} from "./routeAnswer.js";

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
function requestingFrame(request: ReturnType<PausedRoute["request"]>, page: Page) {
	let frame: Frame;
	try {
		frame = request.frame();
	} catch {
		return undefined;
	}
	return frame.page() === page ? frame : undefined;
}

export interface PinnedBrowserPageOptions
	extends Pick<PageRequestContext, "httpClient" | "signal" | "pageLifetime"> {
	/** `allowLocalhost` holds for the first document that the main frame loads, and no other. */
	document: MainDocumentRoute;
	logger: Logger;
}

/**
 * Answers every request of the page through the pinned client. A pop-up gets nothing: its text is
 * never read, and its address was never checked against the crawl's rules.
 */
export async function configurePinnedBrowserPage(
	page: Page,
	{ document, logger, ...shared }: PinnedBrowserPageOptions,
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
	let { allowLocalhost } = document;
	// Each main-document load, such as the reload after accepting a consent wall, starts a
	// fresh budget; loops stay bounded by the render deadline and subrequest admission.
	let budget = createDynamicRouteBudget();
	const subrequests = createDynamicSubrequestAdmission();
	const handle = async (route: PausedRoute): Promise<void> => {
		const request = route.request();
		const frame = requestingFrame(request, page);
		if (!frame) return route.abort("failed");
		// Documents in other frames are subrequests, not the crawled document.
		if (request.resourceType() !== "document" || frame !== mainFrame) {
			await fulfillRouteWithPinnedHttpClient(route, { ...shared, budget, subrequests });
			return;
		}
		budget = createDynamicRouteBudget();
		document.onStatus(0);
		const granted = { ...document, allowLocalhost };
		allowLocalhost = false;
		await fulfillRouteWithPinnedHttpClient(route, {
			...shared,
			budget,
			subrequests,
			document: granted,
		});
	};
	// Nobody awaits a route callback, so whatever it threw would end the whole process.
	const answer = async (route: PausedRoute): Promise<void> => {
		try {
			await handle(route);
		} catch (error) {
			logger.error(`A request of a rendered page was not answered: ${getErrorMessage(error)}`);
			await route.abort("failed");
		}
	};
	await context.route("**/*", (route) => answer(pausedByPlaywright(route)));
	await routeRedirectedDocuments(page, answer);
	await context.routeWebSocket("**/*", abortWebSocketRoute);
}
