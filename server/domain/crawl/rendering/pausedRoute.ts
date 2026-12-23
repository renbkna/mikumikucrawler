import { STATUS_CODES } from "node:http";
import type { Page, Request, Route } from "playwright";

/**
 * A browser request paused until the crawler answers it, whichever protocol client paused it.
 * Nobody awaits the callback that answers, so an answer never rejects: see `settleAnswer`.
 */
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
	/** After "aborted" the frame keeps its current document. After "failed" it shows an error. */
	abort(reason: "aborted" | "failed"): Promise<void>;
	continue(): Promise<void>;
}

/** Chromium refuses an answer only once the request was cancelled or its page closed. */
const settleAnswer = (answer: Promise<unknown>): Promise<void> =>
	answer.then(
		() => undefined,
		() => undefined,
	);

export const pausedByPlaywright = (route: Route): PausedRoute => ({
	request: () => route.request(),
	fulfill: (response) => settleAnswer(route.fulfill(response)),
	abort: (reason) => settleAnswer(route.abort(reason)),
	continue: () => settleAnswer(route.continue()),
});

/**
 * Playwright hands a route only the first request of a redirect chain and lets Chromium's own
 * network fetch the rest. This session pauses the redirected requests of the main frame as well.
 */
export async function routeRedirectedDocuments(
	page: Page,
	handle: (route: PausedRoute) => Promise<void>,
): Promise<void> {
	const session = await page.context().newCDPSession(page);
	session.on("Fetch.requestPaused", ({ requestId, redirectedRequestId, request, resourceType }) => {
		const pass = () => settleAnswer(session.send("Fetch.continueRequest", { requestId }));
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
				settleAnswer(
					session.send("Fetch.fulfillRequest", {
						requestId,
						responseCode: status,
						// Without a phrase Chromium refuses statuses it does not know, such as 218.
						responsePhrase: STATUS_CODES[status] ?? "Unknown",
						responseHeaders: Object.entries(headers).flatMap(([name, values]) =>
							values.split("\n").map((value) => ({ name, value })),
						),
						...(body ? { body: body.toString("base64") } : {}),
					}),
				),
			abort: (reason) =>
				settleAnswer(
					session.send("Fetch.failRequest", {
						requestId,
						errorReason: reason === "aborted" ? "Aborted" : "Failed",
					}),
				),
			continue: pass,
		});
	});
	await session.send("Fetch.enable", {
		patterns: [{ urlPattern: "*", resourceType: "Document" }],
	});
}
