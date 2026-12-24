import { describe, expect, type Mock, mock, spyOn, test, vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Browser, BrowserContext, Frame, Page, Route } from "playwright";
import { silentLogger } from "../../../__tests__/runtimeFixture.js";
import { config } from "../../../config/env.js";
import { DYNAMIC_RENDERER_CONSTANTS, REQUEST_CONSTANTS } from "../../../constants.js";
import {
	type HttpClient,
	OutboundPolicyError,
	RedirectChain,
} from "../../../outbound/HttpClient.js";
import { OperationTimeoutError } from "../../../utils/timeout.js";
import { DynamicRenderer } from "../DynamicRenderer.js";
import { BrowserHost } from "../rendering/BrowserHost.js";
import {
	extractRenderedSnapshot,
	openBrowserPageWithRetry,
	readVisibleText,
	waitForReadableBody,
} from "../rendering/browserPage.js";
import type { DocumentNavigation } from "../rendering/contracts.js";
import { MainDocument } from "../rendering/mainDocument.js";
import {
	createDynamicRouteBudget,
	createDynamicSubrequestAdmission,
} from "../rendering/pageBudget.js";
import {
	configurePinnedBrowserPage,
	createDynamicBrowserContextOptions,
	createDynamicBrowserLaunchArgs,
} from "../rendering/pinnedBrowserNetwork.js";
import {
	fulfillRouteWithPinnedHttpClient,
	type MainDocumentRoute,
} from "../rendering/routeAnswer.js";
import { unrestrictedNavigation } from "./fetchFixture.js";

const pageUrl = () => "https://page.example/";

type Listener = (event: unknown) => unknown;

/**
 * Chromium's half of a page: hands requests to the crawler's routes, follows a redirect in the
 * session that sees them, and shows a document once it was delivered.
 */
function simulatedPage<Fakes extends object>(fakes: Fakes = {} as Fakes) {
	const listeners = new Map<string, Listener>();
	const on = mock((event: string, listener: Listener) => void listeners.set(event, listener));
	let handle: ((route: Route) => Promise<void>) | undefined;
	const mainFrame = { page: () => page } as unknown as Frame;
	const context = {
		addInitScript: async () => {},
		route: async (_pattern: string, next: (route: Route) => Promise<void>) => {
			handle = next;
		},
		newCDPSession: async () => ({ on, send }),
	};
	const page = { mainFrame: () => mainFrame, context: () => context, on, ...fakes };
	const answered = new Map<string, (answer: { responseCode?: number }) => void>();
	const send = async (command: string, answer: { requestId?: string; responseCode?: number }) => {
		if (command !== "Fetch.enable") answered.get(answer.requestId ?? "")?.(answer);
	};
	const show = (status: number | undefined) => {
		if (status && !(status >= 300 && status < 400)) listeners.get("framenavigated")?.(mainFrame);
	};
	return {
		page,
		context,
		mainFrame,
		listeners,
		/** Sends a request of the main frame, unless its input says otherwise. */
		async request(input: Parameters<typeof createRoute>[0]) {
			if (!handle) throw new Error("Expected browser route handler");
			const { route, calls } = createRoute({ frame: () => mainFrame, ...input });
			await handle(route);
			if ((input.resourceType ?? "document") === "document")
				show(calls.fulfill.mock.calls[0]?.[0]?.status);
			return calls;
		},
		/** Goes on to where the last document request was redirected. */
		async redirect(url: string) {
			const answer = await new Promise<{ responseCode?: number }>((resolve) => {
				answered.set(url, resolve);
				listeners.get("Fetch.requestPaused")?.({
					requestId: url,
					redirectedRequestId: "first",
					request: { url, method: "GET", headers: {} },
					resourceType: "Document",
				});
			});
			show(answer.responseCode);
		},
	};
}

const documentRoute = (overrides: Partial<MainDocumentRoute> = {}): MainDocumentRoute => ({
	allowLocalhost: false,
	leaving: false,
	authorize: () => {},
	onRedirect: () => {},
	onStatus: () => {},
	onResult: () => {},
	chain: new RedirectChain(),
	...overrides,
});

/** Answers one route by itself. A document is the crawled one unless stated otherwise. */
const answerRoute = (
	route: Route,
	httpClient: HttpClient,
	overrides: Partial<Parameters<typeof fulfillRouteWithPinnedHttpClient>[1]> = {},
) =>
	fulfillRouteWithPinnedHttpClient(route, {
		httpClient,
		signal: new AbortController().signal,
		lifetime: new AbortController().signal,
		budget: createDynamicRouteBudget(),
		subrequests: createDynamicSubrequestAdmission({ pageUrl, delayMs: 0 }),
		document: route.request().resourceType() === "document" ? documentRoute() : undefined,
		...overrides,
	});

/** A page whose requests the crawler answers, together with what it makes of its documents. */
async function routedPage(
	httpClient: HttpClient,
	navigation: Partial<DocumentNavigation> = {},
	{ allowLocalhost = false, browser = simulatedPage() } = {},
) {
	const main = new MainDocument(
		"https://example.com/",
		{ ...unrestrictedNavigation, ...navigation },
		() => {},
		new AbortController().signal,
	);
	await configurePinnedBrowserPage(browser.page as unknown as Page, {
		httpClient,
		signal: new AbortController().signal,
		lifetime: new AbortController().signal,
		main,
		allowLocalhost,
		logger: silentLogger,
	});
	return { ...browser, main };
}

type RouteFulfillOptions = Parameters<Route["fulfill"]>[0];

function createRoute(input: {
	url: string;
	method?: string;
	resourceType?: string;
	headers?: Record<string, string>;
	postData?: Buffer;
	frame?: () => Frame;
	abort?: Mock<() => Promise<void>>;
}) {
	const calls = {
		abort: input.abort ?? mock(async () => {}),
		continue: mock(async () => undefined),
		fulfill: mock(async (_options: RouteFulfillOptions) => undefined),
	};
	const route = {
		request: () => ({
			url: () => input.url,
			method: () => input.method ?? "GET",
			resourceType: () => input.resourceType ?? "document",
			headers: () => input.headers ?? {},
			postDataBuffer: () => input.postData ?? null,
			frame: input.frame,
		}),
		abort: calls.abort,
		continue: calls.continue,
		fulfill: calls.fulfill,
	} as unknown as Route;

	return { route, calls };
}

/** Runs `work` on a clock that jumps to the next timer whenever the work waits for one. */
async function onVirtualClock(work: () => Promise<unknown>): Promise<void> {
	vi.useFakeTimers();
	try {
		let done = false;
		const finished = work().finally(() => (done = true));
		for (;;) {
			await eventLoopTurn();
			if (done) break;
			if (vi.getTimerCount() > 0) vi.advanceTimersToNextTimer();
		}
		await finished;
	} finally {
		vi.useRealTimers();
	}
}

describe("dynamic renderer network contract", () => {
	test("leaves process lifecycle ownership with the server runtime", async () => {
		const listenerCounts = {
			beforeExit: process.listenerCount("beforeExit"),
			exit: process.listenerCount("exit"),
		};
		const httpClient: HttpClient = {
			fetch: mock(async () => new Response("unused")),
		};
		const renderer = new DynamicRenderer({
			enabled: false,
			logger: silentLogger,
			httpClient,
			host: new BrowserHost(silentLogger),
		});

		expect(process.listenerCount("beforeExit")).toBe(listenerCounts.beforeExit);
		expect(process.listenerCount("exit")).toBe(listenerCounts.exit);
		await renderer.close();
	});

	test("captures rendered content and effective URL in one document observation", async () => {
		const snapshot = {
			content: "<html><title>Final document</title></html>",
			xhtml: false,
			effectiveUrl: "https://www.youtube.com/shorts/final-id",
		};
		const evaluate = mock(async (_callback: unknown, _limits: object) => snapshot);
		const page = { evaluate } as unknown as Page;

		await expect(extractRenderedSnapshot(page)).resolves.toEqual(snapshot);
		expect(evaluate).toHaveBeenCalledTimes(1);
		expect(evaluate.mock.calls[0]?.[1]).toEqual({
			maxBytes: REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES,
			maxNodes: 50_000,
		});
	});

	test("checks serialized UTF-8 bytes at the exact limit, without charging escaped markup twice", async () => {
		const outerHTML = "<html>界😀&amp;&quot;é</html>";
		const bytes = Buffer.byteLength(outerHTML);
		for (const maxBytes of [bytes - 1, bytes]) {
			const page = {
				evaluate: async (callback: (arg: unknown) => unknown) =>
					runInNewContext(`(${callback.toString()})({maxBytes:${maxBytes},maxNodes:1})`, {
						document: {
							documentElement: {
								nodeType: 1,
								tagName: "HTML",
								attributes: [],
								childNodes: [],
								outerHTML,
							},
						},
						window: { location: { href: "https://example.com/" } },
						Node: { ELEMENT_NODE: 1, COMMENT_NODE: 8 },
					}),
			} as unknown as Page;
			const result = await extractRenderedSnapshot(page);
			if (maxBytes < bytes) expect(result).toBe("tooLarge");
			else expect(result).toMatchObject({ content: outerHTML });
		}
	});

	test("rejects oversized UTF-8 markup before materializing outerHTML", async () => {
		let serialized = false;
		const root = {
			nodeType: 1,
			tagName: "HTML",
			attributes: [{ name: "界".repeat(20), value: "" }],
			childNodes: [],
			get outerHTML() {
				serialized = true;
				throw new Error("outerHTML must not be materialized");
			},
		};
		const evaluate = mock(async (callback: (limits: object) => unknown) =>
			runInNewContext(`(${callback.toString()})({ maxBytes: 64, maxNodes: 50_000 })`, {
				document: { documentElement: root },
				window: { location: { href: "https://example.com/" } },
				Node: { ELEMENT_NODE: 1, COMMENT_NODE: 8 },
			}),
		);

		await expect(extractRenderedSnapshot({ evaluate } as unknown as Page)).resolves.toBe(
			"tooLarge",
		);
		expect(serialized).toBe(false);
	});

	test.each([
		["characters", { maxChars: 12, maxNodes: 100 }, "abcdefghijkl"],
		["nodes", { maxChars: 100, maxNodes: 3 }, "abcdefghijklmnop"],
	])("a readiness sample stops at its limit of %s", (_, limits, sample) => {
		const getRootNode = () => document;
		const documentElement = {
			nodeType: 1,
			childNodes: [
				{ nodeType: 3, nodeValue: "abcdefgh", getRootNode },
				{ nodeType: 3, nodeValue: "ijklmnop", getRootNode },
				{
					nodeType: 3,
					getRootNode,
					get nodeValue() {
						throw new Error("must not be read");
					},
				},
			],
			matches: () => false,
			checkVisibility: () => true,
		};
		const document = { documentElement, body: {} };
		const text = runInNewContext(
			`(${readVisibleText.toString()})(${JSON.stringify({ ...limits, exclude: "nav" })})`,
			{
				document,
				getComputedStyle: () => ({ display: "block", visibility: "visible" }),
				HTMLSlotElement: class {},
				Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
			},
		);
		expect(text).toEqual({ document: sample, shadowRoots: "" });
	});

	test("retires the page and settles evaluation before an abort escapes", async () => {
		const evaluation = Promise.withResolvers<never>();
		const evaluationStarted = Promise.withResolvers<void>();
		let pageClosed = false;
		const page = {
			evaluate: mock(() => {
				evaluationStarted.resolve();
				return evaluation.promise;
			}),
			close: mock(async () => {
				pageClosed = true;
				evaluation.reject(new Error("page closed"));
			}),
		} as unknown as Page;
		const controller = new AbortController();
		const snapshot = extractRenderedSnapshot(page, controller.signal);

		await evaluationStarted.promise;
		controller.abort(new Error("item deadline"));

		await expect(snapshot).rejects.toThrow("item deadline");
		expect(pageClosed).toBe(true);
		expect(page.close).toHaveBeenCalledTimes(1);
	});

	test("a readable initial document needs only one readiness sample", async () => {
		const evaluate = mock(async () => ({ document: "Already rendered", shadowRoots: "Menu" }));
		const loading = { idleSince: () => undefined };
		await waitForReadableBody({ evaluate } as unknown as Page, loading, "navigation");
		expect(evaluate).toHaveBeenCalledTimes(1);
	});

	test.serial(
		"a page whose text is all in shadow roots is ready once nothing was loading for a while",
		() =>
			onVirtualClock(async () => {
				const evaluate = async () => ({ document: "", shadowRoots: "Leek Shop" });
				const admission = createDynamicSubrequestAdmission({ pageUrl });
				const script = admission.open();
				// What the script asks for once it ran is answered between two samples.
				setTimeout(() => {
					script[Symbol.dispose]();
					setTimeout(() => {
						const article = admission.open();
						setTimeout(() => article[Symbol.dispose](), 40);
					}, 230);
				}, 1_010);
				const startedAt = performance.now();
				await waitForReadableBody({ evaluate } as unknown as Page, admission, "navigation");
				expect(performance.now() - startedAt).toBe(1_600);
			}),
	);

	test.each(["snapshot", "readiness"] as const)(
		"an aborted %s ends once its page is closed, even if Playwright never settles it",
		async (step) => {
			const evaluationStarted = Promise.withResolvers<void>();
			const page = {
				// A frame that never received a document: Playwright leaves this call pending forever.
				evaluate: mock(() => {
					evaluationStarted.resolve();
					return new Promise<never>(() => {});
				}),
				close: mock(async () => undefined),
			} as unknown as Page;
			const controller = new AbortController();
			const operation =
				step === "snapshot"
					? extractRenderedSnapshot(page, controller.signal)
					: waitForReadableBody(page, { idleSince: () => 0 }, "navigation", controller.signal);
			await evaluationStarted.promise;
			controller.abort(new Error("item deadline"));

			await expect(operation).rejects.toThrow("item deadline");
			expect(page.close).toHaveBeenCalledTimes(1);
		},
	);

	test("browser contexts block service workers before pages are created", () => {
		expect(createDynamicBrowserContextOptions()).toMatchObject({ serviceWorkers: "block" });
	});

	test("browser launch disables QUIC channels that bypass request routing", () => {
		expect(createDynamicBrowserLaunchArgs()).toContain("--disable-quic");
	});

	test("blocks direct page networking and routes the remaining browser context", async () => {
		const addInitScript = mock(async (_script: { content: string }) => {});
		const route = mock(async () => undefined);
		const browser = simulatedPage();
		Object.assign(browser.context, { addInitScript, route });
		await routedPage({ fetch: async () => new Response("unused") }, {}, { browser });
		const realm = {
			Element: class {},
			HTMLLinkElement: class {},
			RTCPeerConnection: class {},
			webkitRTCPeerConnection: class {},
			WebTransport: class {},
		};
		for (const [{ content }] of addInitScript.mock.calls) runInNewContext(content, realm);

		for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"] as const) {
			expect(Object.getOwnPropertyDescriptor(realm, name)).toMatchObject({
				value: undefined,
				writable: false,
				configurable: false,
			});
		}
		expect(route).toHaveBeenCalledWith("**/*", expect.any(Function));
	});

	test("grants localhost capability only to the first document of the page", async () => {
		const fetch = mock<HttpClient["fetch"]>(async () => htmlResponse());
		const page = await routedPage({ fetch }, {}, { allowLocalhost: true });

		await page.request({ url: "http://localhost:3000/" });
		await page.request({ url: "http://localhost:3000/app.js", resourceType: "script" });
		await page.request({ url: "http://localhost:3000/" });

		expect(
			fetch.mock.calls.map(([request]) => request.allowLocalhostOnInitialRequest ?? false),
		).toEqual([true, false, false]);
	});

	test("asks for a page's own navigation before dispatch, and keeps the page when it is refused", async () => {
		const sent: string[] = [];
		const fetch: HttpClient["fetch"] = async ({ url, authorize }) => {
			await authorize?.(url);
			sent.push(url);
			return new Response("<html>ok</html>", { headers: { "content-type": "text/html" } });
		};
		const authorize = mock(async (_url: string) => {});
		const onArrival = mock(() => {});
		const authorizeLeaving = mock(async (_url: string) => {
			throw new OutboundPolicyError("destination denied");
		});
		const page = await routedPage(
			{ fetch },
			{
				authorize,
				leave: () => ({ authorize: authorizeLeaving, onRedirect: () => {}, onArrival }),
			},
		);

		await page.request({ url: "https://source.example/start" });
		const blocked = await page.request({ url: "https://blocked.example/final" });

		expect(authorize.mock.calls.map(([url]) => url)).toEqual(["https://source.example/start"]);
		expect(authorizeLeaving.mock.calls.map(([url]) => url)).toEqual([
			"https://blocked.example/final",
		]);
		expect(sent).toEqual(["https://source.example/start"]);
		expect(blocked.abort).toHaveBeenCalledWith("aborted");
		expect(onArrival).not.toHaveBeenCalled();
		expect(page.main.outcome).toBeUndefined();
		expect(page.main.response?.url).toBe("https://source.example/start");
	});

	test("asks once for every document request, also when the browser follows a redirect", async () => {
		const finalResponse = new Response("<html>final</html>", {
			status: 451,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"x-robots-tag": "noindex, nofollow",
			},
		});
		const fetch = mock(async (request: Parameters<HttpClient["fetch"]>[0]) => {
			await request.authorize?.(request.url);
			if (request.url === "https://source.example/start") {
				return new Response(null, {
					status: 302,
					headers: { location: "https://final.example/page" },
				});
			}
			return finalResponse;
		});
		const authorize = mock(async (_url: string) => undefined);
		const page = await routedPage({ fetch }, { authorize });

		await page.request({ url: "https://source.example/start" });
		await page.redirect("https://final.example/page");

		expect(authorize.mock.calls.map(([url]) => url)).toEqual([
			"https://source.example/start",
			"https://final.example/page",
		]);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(page.main.outcome).toEqual({
			type: "raw",
			url: "https://final.example/page",
			response: finalResponse,
		});
		expect(finalResponse.status).toBe(451);
		expect(finalResponse.headers.get("x-robots-tag")).toBe("noindex, nofollow");
		expect(finalResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(await finalResponse.text()).toBe("<html>final</html>");
	});

	test("only a document that is shown, such as a reload after consent, gets a fresh resource budget", async () => {
		const httpClient: HttpClient = {
			fetch: async ({ url }) => {
				const type = url.endsWith(".zip") ? "application/zip" : "text/html";
				return new Response("<main>ok</main>", { headers: { "content-type": type } });
			},
		};
		const page = await routedPage(httpClient);
		const load = (url: string, resourceType: string) => page.request({ url, resourceType });
		// Distinct hosts keep same-host dispatch spacing out of this budget check.
		const loadSubresources = (prefix: string, count: number) =>
			Promise.all(
				Array.from({ length: count }, (_, index) =>
					load(`https://${prefix}${index}.example/app.js`, "script"),
				),
			);
		const maxRequests = DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_REQUESTS_PER_PAGE;

		expect((await load("https://site.example/", "document")).fulfill).toHaveBeenCalledTimes(1);
		await loadSubresources("first", maxRequests - 1);
		expect((await load("https://over.example/app.js", "script")).abort).toHaveBeenCalledTimes(1);

		// The page stays when it starts a download, and what it has spent stays spent.
		expect((await load("https://site.example/setup.zip", "document")).abort).toHaveBeenCalled();
		expect((await load("https://still.example/app.js", "script")).abort).toHaveBeenCalledTimes(1);

		expect((await load("https://site.example/", "document")).fulfill).toHaveBeenCalledTimes(1);
		expect((await load("https://after.example/app.js", "script")).fulfill).toHaveBeenCalledTimes(1);
	});

	test("a pop-up is refused, and a browser that is already gone cannot fail the refusal", async () => {
		const fetch = mock(async () => new Response("must not run"));
		const page = await routedPage({ fetch });
		const otherPage = { page: () => ({}) } as unknown as Frame;
		const frames = [
			() => otherPage,
			// Playwright throws for the first request of a pop-up, whose page does not exist yet.
			() => {
				throw new Error("Frame for this navigation request is not available");
			},
		];
		for (const frame of frames) {
			const abort = mock(async () => {
				throw new Error("Target page, context or browser has been closed");
			});
			// Playwright ignores what the callback returns, so a rejection would end the process.
			await page.request({ url: "https://example.com/popup", frame, abort });
			expect(abort).toHaveBeenCalledTimes(1);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	test("a request that cannot be answered fails in the browser instead of ending the process", async () => {
		const page = await routedPage({ fetch: async () => new Response("ok") });
		const { abort } = await page.request({
			url: "https://example.com/",
			frame: () =>
				({
					page: () => {
						throw new Error("an unforeseen error");
					},
				}) as unknown as Frame,
		});
		expect(abort).toHaveBeenCalledWith("failed");
	});

	test("keeps iframe documents out of main-document policy and result ownership", async () => {
		const fetch = mock(async (request: Parameters<HttpClient["fetch"]>[0]) => {
			await request.authorize?.(request.url);
			return new Response("<html>frame</html>", { headers: { "content-type": "text/html" } });
		});
		const authorize = mock(async () => undefined);
		const page = await routedPage({ fetch }, { authorize });
		const childFrame = { page: () => page.page } as unknown as Frame;

		const { fulfill } = await page.request({
			url: "https://frame.example/embed",
			frame: () => childFrame,
		});

		expect(fulfill).toHaveBeenCalledTimes(1);
		expect(authorize).not.toHaveBeenCalled();
		expect(page.main).toMatchObject({ response: undefined, outcome: undefined });
		// Chromium leaves a subframe without a document when it receives a fulfilled 3xx,
		// so iframe redirects are followed by the pinned client instead of the browser.
		expect(fetch.mock.calls[0]?.[0]).not.toHaveProperty("redirect");
	});

	test("fulfills HTTP browser requests through the pinned HTTP client", async () => {
		const { route, calls } = createRoute({
			url: "https://example.com/app",
			headers: { accept: "text/html" },
		});
		const fetch = mock(async () => {
			return new Response("<html><main>pinned</main></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
		});
		const httpClient: HttpClient = { fetch };

		const result = await answerRoute(route, httpClient);

		expect(fetch).toHaveBeenCalledWith(
			expect.objectContaining({
				url: "https://example.com/app",
				headers: expect.objectContaining({ accept: "text/html" }),
				method: "GET",
				redirect: "manual",
			}),
		);
		expect(calls.continue).not.toHaveBeenCalled();
		expect(calls.abort).not.toHaveBeenCalled();
		expect(calls.fulfill).toHaveBeenCalledWith(
			expect.objectContaining({
				status: 200,
				headers: expect.objectContaining({ "content-type": "text/html" }),
			}),
		);
		expect(result).toMatchObject({
			type: "fulfilled",
			documentResponse: {
				url: "https://example.com/app",
				statusCode: 200,
				contentType: "text/html",
				xRobotsTag: null,
			},
		});
	});

	test("forwards the browser cancellation signal to the pinned HTTP client", async () => {
		const { route } = createRoute({ url: "https://example.com/app" });
		const controller = new AbortController();
		const fetch = mock<HttpClient["fetch"]>(async () => new Response("ok"));

		await answerRoute(route, { fetch }, { signal: controller.signal });

		const forwarded = fetch.mock.calls[0]?.[0].signal;
		expect(forwarded?.aborted).toBe(false);
		controller.abort(new Error("crawl stopped"));
		expect(forwarded?.reason).toEqual(new Error("crawl stopped"));
	});

	test("the end of a page cancels its requests but not a document that was handed over", async () => {
		const page = new AbortController();
		const signals: (AbortSignal | undefined)[] = [];
		const load = (resourceType: string, fetch: () => Promise<Response>) =>
			answerRoute(
				createRoute({ url: "https://example.com/data", resourceType }).route,
				{
					fetch: ({ signal }) => {
						signals.push(signal);
						return fetch();
					},
				},
				{ lifetime: page.signal },
			);
		const document = await load("document", async () => Response.json({ title: "Song" }));
		const asked = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<Response>();
		const pending = load("fetch", () => {
			asked.resolve();
			return waiting.promise;
		});
		await asked.promise;
		page.abort();

		expect(signals.map((signal) => signal?.aborted)).toEqual([false, true]);
		if (document.type !== "raw") throw new Error("Expected the unread document");
		expect(await document.response.json()).toEqual({ title: "Song" });
		waiting.reject(new Error("aborted"));
		expect(await pending).toMatchObject({ type: "aborted" });
	});

	test("returns authorized document redirects to the browser navigation owner", async () => {
		const { route, calls } = createRoute({ url: "https://example.com/start" });
		const httpClient: HttpClient = {
			fetch: mock(
				async () =>
					new Response(null, {
						status: 302,
						headers: {
							"content-type": "application/json",
							location: "https://example.com/final",
						},
					}),
			),
		};

		const result = await answerRoute(route, httpClient);
		if (result.type !== "fulfilled") throw new Error("Expected the redirect");
		expect(result.documentResponse).toBeUndefined();
		expect(httpClient.fetch).toHaveBeenCalledWith(expect.objectContaining({ redirect: "manual" }));
		expect(calls.fulfill).toHaveBeenCalledWith(
			expect.objectContaining({
				status: 302,
				headers: expect.objectContaining({ location: "https://example.com/final" }),
			}),
		);
	});

	test("strips stale compression metadata from decoded fulfilled responses", async () => {
		const { route, calls } = createRoute({
			url: "https://example.com/app",
			headers: { accept: "text/html", "accept-encoding": "gzip, br" },
		});
		const decodedBody =
			"<html><main>decoded response body larger than compressed bytes</main></html>";
		const fetch = mock(async () => {
			return new Response(decodedBody, {
				status: 200,
				headers: {
					"cache-control": "max-age=60",
					"content-encoding": "br",
					"content-length": "19",
					"content-type": "text/html",
				},
			});
		});
		const httpClient: HttpClient = { fetch };

		await answerRoute(route, httpClient);

		expect(calls.abort).not.toHaveBeenCalled();
		expect(calls.fulfill).toHaveBeenCalledTimes(1);
		const fulfillPayload = calls.fulfill.mock.calls.at(0)?.[0];
		if (!fulfillPayload) {
			throw new Error("Expected dynamic route to be fulfilled");
		}
		expect(fulfillPayload).toMatchObject({
			status: 200,
			headers: {
				"cache-control": "max-age=60",
				"content-type": "text/html",
			},
			body: Buffer.from(decodedBody),
		});
		expect(fulfillPayload.headers).not.toHaveProperty("content-encoding");
		expect(fulfillPayload.headers).not.toHaveProperty("content-length");
	});

	test("aborts oversized HTTP browser responses before buffering", async () => {
		const { route, calls } = createRoute({
			url: "https://example.com/huge-script.js",
			resourceType: "script",
		});
		const response = new Response("unread", {
			headers: {
				"content-type": "text/html",
				"content-length": String(
					DYNAMIC_RENDERER_CONSTANTS.NETWORK_BUDGET.MAX_RESPONSE_BYTES_PER_PAGE + 1,
				),
			},
		});
		if (!response.body) throw new Error("Missing response body");
		using read = spyOn(response.body, "getReader");
		const fetch = mock(async () => response);
		expect(await answerRoute(route, { fetch })).toMatchObject({
			type: "aborted",
			reason: "response-budget",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(calls.abort).toHaveBeenCalled();
		expect(calls.fulfill).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
	});

	test("admits and snapshots script-heavy HTML above 1 MiB without truncation", async () => {
		const script = " ".repeat(1536 * 1024);
		const html = `<html><script>${script}</script></html>`;
		const { route, calls } = createRoute({ url: "https://example.com/video" });
		const result = await answerRoute(route, {
			fetch: async () => new Response(html, { headers: { "content-type": "text/html" } }),
		});
		expect(result.type).toBe("fulfilled");
		expect(calls.fulfill.mock.calls[0]?.[0]?.body).toEqual(Buffer.from(html));

		// Execute the actual in-page snapshot callback with the production byte limit.
		const root = {
			nodeType: 1,
			tagName: "HTML",
			attributes: [],
			outerHTML: html,
			childNodes: [
				{
					nodeType: 1,
					tagName: "SCRIPT",
					attributes: [],
					childNodes: [{ nodeType: 3, nodeValue: script, childNodes: [] }],
				},
			],
		};
		const page = {
			evaluate: async (callback: (limits: object) => unknown, limits: object) =>
				runInNewContext(`(${callback.toString()})(limits)`, {
					limits,
					document: { documentElement: root },
					window: { location: { href: "https://example.com/video" } },
					Node: { ELEMENT_NODE: 1, COMMENT_NODE: 8 },
				}),
		} as unknown as Page;
		expect(await extractRenderedSnapshot(page)).toMatchObject({ content: html });
	});

	test("applies the parse-safe limit to browser document responses", async () => {
		const { route, calls } = createRoute({
			url: "https://example.com/huge-document",
			resourceType: "document",
		});
		const response = new Response("unread", {
			headers: {
				"content-type": "text/html",
				"content-length": String(REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES + 1),
			},
		});
		if (!response.body) throw new Error("Missing response body");
		using read = spyOn(response.body, "getReader");
		const fetch = mock(async () => response);
		expect(await answerRoute(route, { fetch })).toMatchObject({
			type: "aborted",
			reason: "response-too-large",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(calls.abort).toHaveBeenCalled();
		expect(calls.fulfill).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
	});

	test("classifies successful unsupported documents before browser buffering", async () => {
		const { route, calls } = createRoute({ url: "https://example.com/download" });
		const response = new Response("installer bytes", {
			status: 200,
			headers: { "content-type": "application/octet-stream" },
		});
		const cancel = mock(async () => undefined);
		Object.defineProperty(response.body, "cancel", { value: cancel });
		const httpClient: HttpClient = { fetch: mock(async () => response) };

		const result = await answerRoute(route, httpClient);

		expect(result).toEqual({
			type: "aborted",
			reason: "unsupported-content",
			contentType: "application/octet-stream",
			statusCode: 200,
		});
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(calls.abort).toHaveBeenCalledTimes(1);
		expect(calls.fulfill).not.toHaveBeenCalled();
	});

	test.each(["application/json", "application/problem+json", "application/pdf; charset=binary"])(
		"hands %s to raw static acquisition before browser buffering",
		async (contentType) => {
			const { route, calls } = createRoute({ url: "https://example.com/data.json" });
			const response = new Response('{"value":1}', {
				status: 200,
				headers: { "content-type": contentType },
			});
			const cancel = mock(async () => undefined);
			Object.defineProperty(response.body, "cancel", { value: cancel });
			const httpClient: HttpClient = { fetch: mock(async () => response) };

			const onDocumentResult = mock(() => {
				expect(calls.abort).not.toHaveBeenCalled();
			});
			await answerRoute(route, httpClient, {
				document: documentRoute({ onResult: onDocumentResult }),
			});
			expect(onDocumentResult).toHaveBeenCalledWith(
				{ type: "raw", response, url: "https://example.com/data.json" },
				"https://example.com/data.json",
			);
			expect(cancel).not.toHaveBeenCalled();
			expect(await response.text()).toBe('{"value":1}');
			expect(calls.abort).toHaveBeenCalledTimes(1);
			expect(calls.fulfill).not.toHaveBeenCalled();
		},
	);

	test("only the page's own scripts may send POST or PUT; other writes never reach the HTTP client", async () => {
		for (const [resourceType, method] of [
			["document", "POST"], // form submission or POST navigation
			["ping", "POST"], // navigator.sendBeacon
			["fetch", "DELETE"],
			["xhr", "PATCH"],
		] as const) {
			const { route, calls } = createRoute({
				url: "https://example.com/account",
				method,
				resourceType,
				postData: Buffer.from("action=delete"),
			});
			const httpClient: HttpClient = { fetch: mock(async () => new Response("must not run")) };

			const result = await answerRoute(route, httpClient);

			expect({ resourceType, method, result }).toEqual({
				resourceType,
				method,
				result: { type: "aborted", reason: "unsupported-method" },
			});
			expect(httpClient.fetch).not.toHaveBeenCalled();
			expect(calls.abort).toHaveBeenCalledTimes(1);
		}

		for (const [resourceType, method] of [
			["fetch", "POST"],
			["xhr", "PUT"],
		] as const) {
			const { route, calls } = createRoute({
				url: "https://example.com/api/data",
				method,
				resourceType,
				headers: { "content-type": "application/json" },
				postData: Buffer.from('{"page":2}'),
			});
			const fetch = mock(
				async (_request: Parameters<HttpClient["fetch"]>[0]) =>
					new Response('{"ok":true}', { headers: { "content-type": "application/json" } }),
			);
			const budget = createDynamicRouteBudget(1, 1024);

			await expect(answerRoute(route, { fetch }, { budget })).resolves.toMatchObject({
				type: "fulfilled",
			});
			const request = fetch.mock.calls[0]?.[0];
			expect(request?.method).toBe(method);
			expect(new TextDecoder().decode(request?.body)).toBe('{"page":2}');
			expect(calls.fulfill).toHaveBeenCalledTimes(1);
			// A script write spends the same per-page request budget as a read.
			expect(budget.chargeRequest()).toBe(false);
		}
	});

	test("shares request and byte budgets across dynamic page resources", async () => {
		const budget = createDynamicRouteBudget(2, 5);
		const httpClient: HttpClient = {
			fetch: mock(async () => new Response("1234")),
		};
		const first = createRoute({ url: "https://example.com/app.js", resourceType: "script" });
		const second = createRoute({ url: "https://example.com/data", resourceType: "fetch" });
		const third = createRoute({ url: "https://example.com/extra", resourceType: "fetch" });

		await expect(answerRoute(first.route, httpClient, { budget })).resolves.toMatchObject({
			type: "fulfilled",
		});
		await expect(answerRoute(second.route, httpClient, { budget })).resolves.toEqual({
			type: "aborted",
			reason: "response-budget",
		});
		await expect(answerRoute(third.route, httpClient, { budget })).resolves.toEqual({
			type: "aborted",
			reason: "request-budget",
		});

		expect(first.calls.fulfill).toHaveBeenCalledTimes(1);
		expect(second.calls.abort).toHaveBeenCalledTimes(1);
		expect(third.calls.abort).toHaveBeenCalledTimes(1);
		expect(httpClient.fetch).toHaveBeenCalledTimes(2);
	});

	test("rejects invalid route budgets and denies dispatch when no requests are allocated", async () => {
		for (const invalid of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => createDynamicRouteBudget(invalid, 5)).toThrow(RangeError);
			expect(() => createDynamicRouteBudget(2, invalid)).toThrow(RangeError);
		}
		const httpClient: HttpClient = { fetch: mock(async () => new Response("unused")) };
		const { route } = createRoute({ url: "https://example.com/" });
		await expect(
			answerRoute(route, httpClient, {
				budget: createDynamicRouteBudget(0, 0),
			}),
		).resolves.toEqual({ type: "aborted", reason: "request-budget" });
		expect(httpClient.fetch).not.toHaveBeenCalled();
	});

	test("bodies that arrive together spend one shared byte budget", async () => {
		const budget = createDynamicRouteBudget(2, 5);
		const httpClient: HttpClient = {
			fetch: mock(async () => new Response("1234")),
		};
		const routes = [
			createRoute({ url: "https://example.com/a.js", resourceType: "script" }),
			createRoute({ url: "https://example.com/b.js", resourceType: "script" }),
		];

		const results = await Promise.all(
			routes.map(({ route }) => answerRoute(route, httpClient, { budget })),
		);

		expect(results).toContainEqual(expect.objectContaining({ type: "fulfilled" }));
		expect(results).toContainEqual({ type: "aborted", reason: "response-budget" });
		expect(routes.map(({ calls }) => calls.fulfill.mock.calls.length)).toEqual([1, 0]);
		expect(routes.map(({ calls }) => calls.abort.mock.calls.length)).toEqual([0, 1]);
	});

	test("a body that never ends withholds nothing, and cancelling releases it", async () => {
		const cancelled = mock(() => {});
		const open = new Response(
			new ReadableStream({
				start: (controller) => controller.enqueue(new TextEncoder().encode("12")),
				cancel: cancelled,
			}),
		);
		const budget = createDynamicRouteBudget(5, 5);
		const controller = new AbortController();
		const load = (response: Response, signal?: AbortSignal) =>
			answerRoute(
				createRoute({ url: "https://example.com/data", resourceType: "fetch" }).route,
				{ fetch: async () => response },
				{ budget, ...(signal ? { signal } : {}) },
			);

		const endless = load(open, controller.signal);
		expect(await load(new Response("345"))).toMatchObject({ type: "fulfilled" });
		// What the open body already sent is spent, although it was never delivered.
		expect(await load(new Response("6"))).toMatchObject({ reason: "response-budget" });
		controller.abort(new Error("cancelled"));
		expect(await endless).toMatchObject({ type: "aborted", reason: "transport-failure" });
		expect(cancelled).toHaveBeenCalledTimes(1);
	});

	test("a download refused for its declared size leaves the budget to the rest of the page", async () => {
		const budget = createDynamicRouteBudget(2, 5);
		const load = (response: Response) =>
			answerRoute(
				createRoute({ url: "https://example.com/data", resourceType: "fetch" }).route,
				{ fetch: async () => response },
				{ budget },
			);
		expect(
			await load(new Response("unread", { headers: { "content-length": "6" } })),
		).toMatchObject({ reason: "response-budget" });
		expect(await load(new Response("12345"))).toMatchObject({ type: "fulfilled" });
	});

	test("rejects a successful document without Content-Type before reading its body", async () => {
		const { route, calls } = createRoute({ url: "https://example.com/" });
		const httpClient: HttpClient = {
			fetch: mock(async () => new Response(new Uint8Array([1, 2, 3]))),
		};

		await expect(answerRoute(route, httpClient)).resolves.toEqual({
			type: "aborted",
			reason: "unsupported-content",
			contentType: "",
			statusCode: 200,
		});
		expect(calls.abort).toHaveBeenCalledTimes(1);
		expect(calls.fulfill).not.toHaveBeenCalled();
	});

	/** Asks for all of `urls` at once and lists those that left, up to now. */
	function askTogether(
		admission: ReturnType<typeof createDynamicSubrequestAdmission>,
		urls: string[],
	) {
		const left: string[] = [];
		const turns = urls.map((url) => {
			const turn = admission.open();
			const leaving = turn.leaveFor(url).then(() => void left.push(url));
			return { turn, leaving };
		});
		return { left, turns };
	}

	test("a site answers a few requests at a time, on all its hosts, and holds up no other", async () => {
		const admission = createDynamicSubrequestAdmission({
			pageUrl: () => "https://www.shop.co.uk/",
			perSite: 2,
			foreign: 3,
			delayMs: 0,
		});
		const urls = [
			"https://ads.example/1.js",
			"https://eu.ads.example/2.js",
			"https://us.ads.example/3.js",
			"https://shop.co.uk/app.js",
			"https://93.184.216.34/data.json",
			"https://other.co.uk/late.js",
			"https://cdn.shop.co.uk/style.js",
		];
		const { left, turns } = askTogether(admission, urls);
		await eventLoopTurn();
		// The third request waits for its site. The sixth waits for any foreign site, which the
		// requests to the page's own site never do.
		expect(new Set(left)).toEqual(new Set([0, 1, 3, 4, 6].map((index) => urls[index] ?? "")));
		turns[0]?.turn[Symbol.dispose]();
		await turns[5]?.leaving;
		turns[1]?.turn[Symbol.dispose]();
		await turns[2]?.leaving;
	});

	test("redirects count for the site they lead to and never lock each other out", async () => {
		const admission = createDynamicSubrequestAdmission({
			pageUrl,
			perSite: 1,
			foreign: 2,
			delayMs: 0,
		});
		const { left, turns } = askTogether(admission, [
			"https://short.example/1",
			"https://links.example/2",
			"https://shop.example/app.js",
		]);
		const [first, second, direct] = turns.map(({ turn }) => turn);
		await eventLoopTurn();
		expect(left).toEqual(["https://short.example/1", "https://links.example/2"]);

		const redirected: string[] = [];
		const follow = (turn: typeof first, name: string) =>
			turn?.leaveFor("https://shop.example/").then(() => void redirected.push(name));
		const following = Promise.all([follow(first, "first"), follow(second, "second")]);
		await turns[2]?.leaving;
		await eventLoopTurn();
		expect(redirected).toEqual([]);
		direct?.[Symbol.dispose]();
		await eventLoopTurn();
		expect(redirected).toEqual(["first"]);
		first?.[Symbol.dispose]();
		await following;
	});

	test.serial("spaces requests to one host and leaves other hosts alone", () =>
		onVirtualClock(async () => {
			const admission = createDynamicSubrequestAdmission({
				pageUrl,
				delayMs: 20,
			});
			const startedAt = Date.now();
			const left = async (url: string) => {
				using turn = admission.open();
				await turn.leaveFor(url);
				return Date.now() - startedAt;
			};
			expect(
				await Promise.all([
					left("https://same.example/a.js"),
					left("https://same.example/b.js"),
					left("https://other.example/c.js"),
					left("https://same.example/d.js"),
				]),
			).toEqual([0, 20, 0, 40]);
		}),
	);

	test.serial("applies same-host dispatch spacing to internal subrequest redirects", async () => {
		const admission = createDynamicSubrequestAdmission({
			pageUrl,
			perSite: 1,
			delayMs: 20,
		});
		const dispatchTimes: number[] = [];
		const { route } = createRoute({
			url: "https://same.example/start.js",
			resourceType: "script",
		});
		const httpClient: HttpClient = {
			fetch: async (request) => {
				for (const url of [request.url, "https://same.example/final.js"]) {
					await request.authorize?.(url);
					dispatchTimes.push(Date.now());
				}
				return new Response("ok");
			},
		};

		await onVirtualClock(() => answerRoute(route, httpClient, { subrequests: admission }));

		expect((dispatchTimes[1] ?? 0) - (dispatchTimes[0] ?? 0)).toBe(20);
	});

	test("charges internal redirect hops to the same dynamic request budget", async () => {
		const budget = createDynamicRouteBudget(2, 100);
		const { route, calls } = createRoute({
			url: "https://example.com/start",
			resourceType: "script",
		});
		const httpClient: HttpClient = {
			fetch: async (request) => {
				await request.authorize?.(request.url);
				await request.authorize?.("https://example.com/one");
				await request.authorize?.("https://example.com/two");
				return new Response("must not run");
			},
		};

		await expect(answerRoute(route, httpClient, { budget })).resolves.toMatchObject({
			type: "aborted",
			reason: "request-budget",
		});
		expect(calls.abort).toHaveBeenCalledTimes(1);
		expect(calls.fulfill).not.toHaveBeenCalled();
	});

	test("does not let HTTP subresources continue on Playwright native networking", async () => {
		const { route, calls } = createRoute({
			url: "https://example.com/app.js",
			resourceType: "script",
		});
		const httpClient: HttpClient = {
			fetch: mock(async () => new Response("console.log('ok')")),
		};

		await answerRoute(route, httpClient);

		expect(calls.continue).not.toHaveBeenCalled();
		expect(calls.fulfill).toHaveBeenCalled();
	});

	test("aborts unsupported protocols and bulky resources before fetching", async () => {
		const image = createRoute({
			url: "https://example.com/image.png",
			resourceType: "image",
		});
		const ftp = createRoute({ url: "ftp://example.com/file" });
		const httpClient: HttpClient = {
			fetch: mock(async () => new Response("unused")),
		};

		await answerRoute(image.route, httpClient);
		await answerRoute(ftp.route, httpClient);

		expect(httpClient.fetch).not.toHaveBeenCalled();
		expect(image.calls.abort).toHaveBeenCalled();
		expect(ftp.calls.abort).toHaveBeenCalled();
	});

	test("retries page acquisition once after recoverable browser errors", async () => {
		const errors = [
			new Error(
				"browserController.newPage() failed: stale\nCause: Target page, context or browser has been closed.",
			),
			new OperationTimeoutError("Rendered document snapshot", 10_000),
		];
		for (const error of errors) {
			const page = {} as Page;
			const newPage = mock(async () => {
				if (newPage.mock.calls.length === 1) throw error;
				return page;
			});
			const onRetry = mock(() => undefined);

			await expect(openBrowserPageWithRetry(newPage, onRetry)).resolves.toBe(page);
			expect(newPage).toHaveBeenCalledTimes(2);
			expect(onRetry).toHaveBeenCalledTimes(1);
		}
	});

	test("relaunches before rendering when the crawl browser disconnected", async () => {
		let connected = true;
		let page!: Page;
		const context = {
			newPage: async () => page,
			close: async () => {},
		} as unknown as BrowserContext;
		page = { context: () => context } as Page;
		const browser = {
			isConnected: () => connected,
			newContext: async () => context,
			close: async () => {},
		} as unknown as Browser;
		const launch = mock(async () => {
			if (!connected) throw new Error("replacement browser unavailable");
			return browser;
		});
		const renderer = new DynamicRenderer({
			enabled: true,
			logger: silentLogger,
			httpClient: {
				fetch: mock(async () => new Response("unused")),
			},
			host: new BrowserHost(silentLogger, launch, () => 0),
		});
		try {
			expect(await renderer.initialize()).toBeUndefined();
			connected = false;
			expect(
				await renderer.render("https://www.youtube.com/watch?v=test", unrestrictedNavigation),
			).toEqual({
				type: "staticFallback",
				targetUrl: "https://www.youtube.com/watch?v=test",
			});
			expect(launch).toHaveBeenCalledTimes(2);
		} finally {
			await renderer.close();
		}
	});

	test("shares one browser acquisition across concurrent initialization", async () => {
		const pendingBrowser = Promise.withResolvers<Browser>();
		const launch = mock(async () => pendingBrowser.promise);
		const closeContext = mock(async () => undefined);
		const closeBrowser = mock(async () => undefined);
		let page!: Page;
		const context = {
			newPage: mock(async () => page),
			close: closeContext,
		} as unknown as BrowserContext;
		page = { context: () => context } as unknown as Page;
		const browser = {
			isConnected: () => true,
			newContext: mock(async () => context),
			close: closeBrowser,
		} as unknown as Browser;
		const renderer = new DynamicRenderer({
			enabled: true,
			logger: silentLogger,
			httpClient: { fetch: mock(async () => new Response("unused")) },
			host: new BrowserHost(silentLogger, launch, () => 0),
		});

		const first = renderer.initialize();
		const second = renderer.initialize();
		expect(launch).toHaveBeenCalledTimes(1);
		pendingBrowser.resolve(browser);

		expect(await Promise.all([first, second])).toEqual([undefined, undefined]);
		expect(renderer.isEnabled()).toBe(true);
		expect(browser.newContext).toHaveBeenCalledTimes(1);
		expect(closeContext).toHaveBeenCalledTimes(1);
		await renderer.close();
		expect(closeBrowser).toHaveBeenCalledTimes(1);
	});

	test("a replacement waits for a canceled launch to dispose its browser", async () => {
		const pending = Promise.withResolvers<Browser>();
		const abandoned = { close: mock(async () => undefined) } as unknown as Browser;
		const next = {
			newContext: async () => ({ newPage: async () => ({}), close: async () => {} }),
			close: mock(async () => undefined),
			isConnected: () => true,
		} as unknown as Browser;
		const launch = mock(async () => (launch.mock.calls.length === 1 ? pending.promise : next));
		const host = new BrowserHost(silentLogger, launch, () => 0);
		const old = host.retain();
		const start = host.connect();

		await old();
		const active = host.retain();
		const replacement = host.connect();
		expect(launch).toHaveBeenCalledTimes(1);
		pending.resolve(abandoned);
		await expect(start).rejects.toThrow("closed during startup");
		expect(await replacement).toBe(next);
		expect(abandoned.close).toHaveBeenCalledTimes(1);
		await active();
		expect(next.close).toHaveBeenCalledTimes(1);
	});
	test("a shared host launches once, checks pressure before new contexts, and closes on last release", async () => {
		let bytes = 0;
		const close = mock(async () => undefined);
		const browser = {
			newContext: async () => ({ newPage: async () => ({}), close: async () => {} }),
			close,
			isConnected: () => true,
		} as unknown as Browser;
		const launch = mock(async () => browser);
		const host = new BrowserHost(silentLogger, launch, () => bytes);
		const client = () =>
			new DynamicRenderer({
				enabled: true,
				logger: silentLogger,
				httpClient: { fetch: mock(async () => new Response()) },
				host,
			});
		const first = client(),
			second = client();
		expect(await Promise.all([first.initialize(), second.initialize()])).toEqual([
			undefined,
			undefined,
		]);
		expect(launch).toHaveBeenCalledTimes(1);
		await first.close();
		expect(close).not.toHaveBeenCalled();
		bytes = Number.MAX_SAFE_INTEGER;
		const blocked = client();
		expect(await blocked.initialize()).toContain("static");
		expect(blocked.isEnabled()).toBe(false);
		const open = mock(async () => ({}) as Page);
		await expect(host.withPage(undefined, open, async () => true)).rejects.toThrow(
			"memory threshold",
		);
		expect(open).not.toHaveBeenCalled();
		bytes = 0;
		expect(await host.withPage(undefined, open, async () => true)).toBe(true);
		await second.close();
		expect(close).toHaveBeenCalledTimes(1);
	});
	test("the browser page limit applies across simultaneous render requests", async () => {
		const limit = config.browser.pageLimit;
		const host = new BrowserHost(silentLogger, undefined, () => 0);
		let count = 0,
			peak = 0;
		const gate = Promise.withResolvers<void>();
		const full = Promise.withResolvers<void>();
		const tasks = Array.from({ length: 12 }, () =>
			host.withPage(
				undefined,
				async () => ({}) as Page,
				async () => {
					peak = Math.max(peak, ++count);
					if (count === limit) full.resolve();
					await gate.promise;
					count--;
				},
			),
		);
		await full.promise;
		await Bun.sleep(0);
		gate.resolve();
		await Promise.all(tasks);
		expect(peak).toBe(limit);
		expect(count).toBe(0);
	});
	test("lets shutdown finish during a stalled browser launch", async () => {
		const pendingBrowser = Promise.withResolvers<Browser>();
		const closeBrowser = mock(async () => undefined);
		const lateBrowser = {
			isConnected: () => true,
			close: closeBrowser,
		} as unknown as Browser;
		const renderer = new DynamicRenderer({
			enabled: true,
			logger: silentLogger,
			httpClient: { fetch: mock(async () => new Response("unused")) },
			host: new BrowserHost(
				silentLogger,
				mock(async () => pendingBrowser.promise),
				() => 0,
			),
		});

		const launchAttempt = renderer.initialize();
		const closing = renderer.close();
		const closedPromptly = await Promise.race([
			closing.then(() => true),
			Bun.sleep(50).then(() => false),
		]);
		pendingBrowser.resolve(lateBrowser);

		expect(closedPromptly).toBe(true);
		await launchAttempt;
		expect(renderer.isEnabled()).toBe(false);
		expect(closeBrowser).toHaveBeenCalledTimes(1);
	});

	test("rejects an aborted page acquisition and disposes its late page", async () => {
		const pendingPage = Promise.withResolvers<Page>();
		const disposed = Promise.withResolvers<void>();
		const close = mock(async () => disposed.resolve());
		const controller = new AbortController();
		const host = new BrowserHost(silentLogger, undefined, () => 0);
		const opening = Promise.withResolvers<void>();
		const acquisition = host.withPage(
			controller.signal,
			() =>
				openBrowserPageWithRetry(
					() => {
						opening.resolve();
						return pendingPage.promise;
					},
					mock(() => undefined),
					controller.signal,
					{ isCurrent: () => true, close },
				),
			async () => {
				throw new Error("Cannot render a late page");
			},
		);
		await opening.promise;
		controller.abort(new Error("document deadline"));
		await expect(acquisition).rejects.toThrow("document deadline");
		const next = mock(async () => ({}) as Page);
		const waiting = host.withPage(undefined, next, async () => true);
		await Bun.sleep(0);
		expect(next).not.toHaveBeenCalled();
		pendingPage.resolve({} as Page);
		await disposed.promise;
		await expect(waiting).resolves.toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
	});

	test("disposes a page whose acquisition finishes after renderer ownership ends", async () => {
		let release!: (page: Page) => void;
		let owned = true;
		const page = {} as Page;
		const close = mock(async () => undefined);
		const acquisition = openBrowserPageWithRetry(
			() => new Promise<Page>((resolve) => (release = resolve)),
			mock(() => undefined),
			undefined,
			{ isCurrent: () => owned, close },
		);
		owned = false;
		release(page);

		await expect(acquisition).rejects.toThrow("ownership ended");
		expect(close).toHaveBeenCalledWith(page);
	});
});

test("a replacement browser waits for the retired launch and its asynchronous close", async () => {
	const pending = Promise.withResolvers<Browser>();
	const closing = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const retired = {
		close: async () => {
			closing.resolve();
			await closed.promise;
		},
	} as unknown as Browser;
	const next = {
		newContext: async () => ({ newPage: async () => ({}), close: async () => {} }),
		close: mock(async () => {}),
		isConnected: () => true,
	} as unknown as Browser;
	const launch = mock(async () => next);
	launch.mockImplementationOnce(() => pending.promise);
	const host = new BrowserHost(silentLogger, launch, () => 0);
	await expect(host.connect()).rejects.toThrow("no active crawls");
	const retire = host.retain();
	const previous = host.connect();
	const rejection = previous.catch((error: unknown) => error);
	await retire();
	const release = host.retain();
	const current = host.connect();
	pending.resolve(retired);
	await closing.promise;
	expect(launch).toHaveBeenCalledTimes(1);
	closed.resolve();
	expect(await rejection).toBeInstanceOf(Error);
	expect(await current).toBe(next);
	await retire();
	expect(next.close).not.toHaveBeenCalled();
	await release();
	expect(next.close).toHaveBeenCalledTimes(1);
});

const songUrl = "https://example.com/song";
const songSnapshot = {
	content: "<main>Music</main>",
	xhtml: true,
	effectiveUrl: `${songUrl}#lyrics`,
};

/** Which step of a render asks the page, told by the limits it sends along. */
const stepOf = (limits: object) =>
	"maxBytes" in limits ? "snapshot" : "words" in limits ? "consent" : "readiness";
const readable = (text: string) => ({ document: text, shadowRoots: "" });
/** What an ordinary page answers in each step. */
const pageAnswers = { snapshot: songSnapshot, consent: "none", readiness: readable("Music") };

// Exercise the real renderer and route handler. Only the Playwright page and transport are simulated.
async function routedRenderer(httpClient: HttpClient) {
	const route = async (url: string, method = "GET", abort?: Mock<() => Promise<void>>) => {
		await simulated.request({ url, method, ...(abort ? { abort } : {}) });
	};
	const close = mock(async () => {});
	const simulated = simulatedPage({
		goto: mock(async (target: string, _options: object) => route(target)),
		isClosed: (): boolean => false,
		close: async () => {},
		evaluate: mock(
			async (_cb: unknown, limits: object): Promise<unknown> => pageAnswers[stepOf(limits)],
		),
	});
	const { page, context, redirect, listeners } = simulated;
	Object.assign(page, {
		async evaluateHandle(callback: unknown, limits: object) {
			const answer = await page.evaluate(callback, limits);
			return { asElement: () => (answer === "prompt" ? {} : null), jsonValue: async () => answer };
		},
	});
	Object.assign(context, { close, newPage: async () => page });
	const browser = {
		isConnected: () => true,
		newContext: async () => context,
		close: async () => {},
	} as unknown as Browser;
	const renderer = new DynamicRenderer({
		enabled: true,
		logger: silentLogger,
		httpClient,
		host: new BrowserHost(
			silentLogger,
			async () => browser,
			() => 0,
		),
	});
	try {
		expect(await renderer.initialize()).toBeUndefined();
	} catch (error) {
		await renderer.close();
		throw error;
	}
	close.mockClear();
	return { renderer, page, close, route, redirect, listeners };
}

function htmlResponse() {
	return new Response(songSnapshot.content, {
		status: 203,
		headers: { "content-type": "application/xhtml+xml; charset=utf-8" },
	});
}

test("navigation carries browser settings, seed identity and document callbacks into the routed page", async () => {
	const seed = "http://localhost:3000/";
	const requests: Parameters<HttpClient["fetch"]>[0][] = [];
	const { renderer, page, route, listeners } = await routedRenderer({
		fetch: async (request) => {
			requests.push(request);
			await request.authorize?.(request.url, request.signal);
			if (request.url === seed) request.onRedirect?.(songUrl);
			return htmlResponse();
		},
	});
	const authorize = mock(async (_url: string, _signal?: AbortSignal) => {});
	const authorizeLeaving = mock(async (_url: string, _signal?: AbortSignal) => {});
	const onArrival = mock(() => {});
	const onRedirect = mock(() => {});
	const dismiss = mock(async () => {});
	page.goto.mockImplementationOnce(async (url) => {
		await route(url);
		await route(songUrl);
		listeners.get("dialog")?.({ dismiss });
	});
	try {
		expect(
			await renderer.render(seed, {
				...unrestrictedNavigation,
				allowLocalhost: true,
				authorize,
				leave: () => ({ authorize: authorizeLeaving, onRedirect, onArrival }),
				onRedirect,
			}),
		).toMatchObject({
			type: "success",
			result: {
				contentType: "application/xhtml+xml; charset=utf-8",
				statusCode: 203,
				effectiveUrl: songUrl,
			},
		});
		expect(
			requests.map((request) => [request.url, request.allowLocalhostOnInitialRequest]),
		).toEqual([
			[seed, true],
			[songUrl, false],
		]);
		expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
		expect(onRedirect).toHaveBeenCalledWith(songUrl);
		expect(onArrival).toHaveBeenCalledTimes(1);
		// The first document is shown by then, so the crawl may refuse the second without losing it.
		expect([authorize.mock.calls, authorizeLeaving.mock.calls]).toEqual(
			requests.map(({ url, signal }) => [[url, signal]]) as never,
		);
		expect(requests[0]?.headers).toMatchObject({ "user-agent": config.userAgent });
		expect(page.goto).toHaveBeenCalledWith(seed, { waitUntil: "domcontentloaded", timeout: 0 });
		expect(dismiss).toHaveBeenCalledTimes(1);
	} finally {
		await renderer.close();
	}
});

test.each(["navigation", "readiness", "consent", "snapshot"] as const)(
	"a late raw response during %s wins over page content",
	async (stage) => {
		const response = Response.json({ title: "replacement" });
		const replacement = "https://example.com/data";
		const { renderer, page, route } = await routedRenderer({
			fetch: async (request) => (request.url === replacement ? response : htmlResponse()),
		});
		const steps: string[] = [];
		page.goto.mockImplementationOnce(async (url) => {
			steps.push("navigation");
			await route(stage === "navigation" ? replacement : url);
		});
		page.evaluate.mockImplementation(async (_cb, limits) => {
			const step = stepOf(limits);
			steps.push(step);
			if (step === stage) await route(replacement);
			return pageAnswers[step];
		});
		try {
			const result = await renderer.render(songUrl, unrestrictedNavigation);
			expect(steps.at(-1)).toBe(stage);
			if (result.type !== "raw") throw new Error("Missing raw handoff");
			expect(result.response).toBe(response);
			expect(await result.response.json()).toEqual({ title: "replacement" });
		} finally {
			await renderer.close();
		}
	},
);

test("a navigation during extraction cannot pair one document's metadata with another's body", async () => {
	const landing = "https://example.com/landing";
	const { renderer, page, route } = await routedRenderer({ fetch: async () => htmlResponse() });
	page.evaluate.mockImplementation(async (_cb, limits) => {
		const step = stepOf(limits);
		if (step !== "snapshot") return pageAnswers[step];
		await route(landing);
		return songSnapshot;
	});
	try {
		expect(await renderer.render(songUrl, unrestrictedNavigation)).toEqual({
			type: "staticFallback",
			targetUrl: landing,
		});
	} finally {
		await renderer.close();
	}
});

test("a page that breaks while it follows a redirect is fetched itself, not where it was going", async () => {
	const { renderer, page, route } = await routedRenderer({
		fetch: async ({ url }) =>
			url === songUrl
				? htmlResponse()
				: new Response(null, { status: 302, headers: { location: "/slow" } }),
	});
	page.evaluate.mockImplementation(async () => {
		await route("https://example.com/out");
		throw new Error("Target page, context or browser has been closed");
	});
	try {
		expect(await renderer.render(songUrl, unrestrictedNavigation)).toMatchObject({
			type: "staticFallback",
			targetUrl: songUrl,
		});
	} finally {
		await renderer.close();
	}
});

test.each(["invalid URL", "recoverable", "unexpected"] as const)(
	"a snapshot with %s uses the latest routed URL for fallback",
	async (failure) => {
		const { renderer, page } = await routedRenderer({ fetch: async () => htmlResponse() });
		page.evaluate.mockImplementation(async (_cb, limits) => {
			const step = stepOf(limits);
			if (step !== "snapshot") return pageAnswers[step];
			if (failure === "invalid URL") return { ...songSnapshot, effectiveUrl: "http://[" };
			throw new Error(failure === "recoverable" ? "Execution context was destroyed" : "unexpected");
		});
		try {
			expect(await renderer.render(songUrl, unrestrictedNavigation)).toEqual({
				type: "staticFallback",
				targetUrl: songUrl,
			});
		} finally {
			await renderer.close();
		}
	},
);

test("an unresolved strict consent wall is reported using the routed destination and response", async () => {
	const finalUrl = "https://www.youtube.com/";
	const { renderer, page, route } = await routedRenderer({ fetch: async () => htmlResponse() });
	page.goto.mockImplementationOnce(async () => route(finalUrl));
	page.evaluate.mockImplementation(async (_cb, limits) => {
		if (stepOf(limits) === "consent") throw new Error("control not actionable");
		return readable("Before you continue");
	});
	try {
		expect(await renderer.render(songUrl, unrestrictedNavigation)).toEqual({
			type: "consentBlocked",
			statusCode: 203,
			message: expect.stringContaining(finalUrl),
		});
	} finally {
		await renderer.close();
	}
});

test.each(["application/json", "application/pdf"])(
	"cancellation during handoff disposes an accepted %s body",
	async (contentType) => {
		const cancelled = Promise.withResolvers<void>();
		const cancel = mock(() => cancelled.resolve());
		const controller = new AbortController();
		const { renderer, close } = await routedRenderer({
			fetch: async () =>
				new Response(new ReadableStream({ cancel }), { headers: { "content-type": contentType } }),
		});
		close.mockImplementationOnce(async () => {
			controller.abort(new Error("stop"));
		});
		try {
			await expect(
				renderer.render(songUrl, unrestrictedNavigation, controller.signal),
			).rejects.toThrow("stop");
			await cancelled.promise;
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			await renderer.close();
		}
	},
);

test.serial("navigation timeout closes a stalled page and never reads its DOM", async () => {
	const { renderer, page, close } = await routedRenderer({ fetch: async () => htmlResponse() });
	const started = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	page.goto.mockImplementationOnce(async () => {
		started.resolve();
		await closed.promise;
	});
	close.mockImplementationOnce(async () => closed.resolve());
	vi.useFakeTimers();
	try {
		const result = renderer.render(songUrl, unrestrictedNavigation);
		await started.promise;
		vi.advanceTimersByTime(10000);
		expect(await result).toEqual({
			type: "staticFallback",
			targetUrl: songUrl,
		});
		expect(page.evaluate).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
		await renderer.close();
	}
});

test("nothing more is asked for once a raw response settled the page", async () => {
	const first = Response.json({ title: "First" });
	const fetch = mock<HttpClient["fetch"]>(async () => first);
	const { renderer, page, route } = await routedRenderer({ fetch });
	page.goto.mockImplementationOnce(async (url) => {
		await route(url);
		await route("https://example.com/other");
	});
	try {
		const result = await renderer.render(songUrl, unrestrictedNavigation);
		if (result.type !== "raw") throw new Error("Missing first document");
		expect(await result.response.json()).toEqual({ title: "First" });
		expect(fetch.mock.calls.map(([request]) => request.url)).toEqual([songUrl]);
	} finally {
		await renderer.close();
	}
});

test.each(["policy", "method"] as const)(
	"a rejected %s route becomes a blocked document, not a fallback",
	async (reason) => {
		const { renderer, page, route } = await routedRenderer({
			fetch: async () => {
				throw new OutboundPolicyError("destination denied");
			},
		});
		if (reason === "method") page.goto.mockImplementationOnce(async (url) => route(url, "POST"));
		try {
			expect(await renderer.render(songUrl, unrestrictedNavigation)).toEqual({
				type: "policyBlocked",
				message:
					reason === "method"
						? `Dynamic document navigation denied for ${songUrl}`
						: "destination denied",
			});
			expect(page.evaluate).not.toHaveBeenCalled();
		} finally {
			await renderer.close();
		}
	},
);

test.each(["refused", "failed"] as const)(
	"a later navigation that is %s decides only if the browser would leave the page",
	async (end) => {
		const { renderer, page, route, redirect } = await routedRenderer({
			fetch: async (request) => {
				if (request.url === songUrl) return htmlResponse();
				if (request.url.endsWith("/out")) {
					request.onRedirect?.("https://example.com/next");
					return new Response(null, { status: 302, headers: { location: "/next" } });
				}
				if (end === "failed") throw new Error("offline");
				throw new OutboundPolicyError("destination denied");
			},
		});
		page.evaluate.mockImplementationOnce(async () => {
			await route("https://example.com/out");
			await redirect("https://example.com/next");
			return pageAnswers.readiness;
		});
		const statuses: number[] = [];
		const onArrival = mock(() => {});
		try {
			const result = await renderer.render(
				songUrl,
				{
					...unrestrictedNavigation,
					leave: () => ({ authorize: () => {}, onRedirect: () => {}, onArrival }),
				},
				undefined,
				(status) => statuses.push(status),
			);
			if (end === "refused") {
				expect(result).toMatchObject({ type: "success", result: { statusCode: 203 } });
				expect(statuses.at(-1)).toBe(203);
				expect(onArrival).not.toHaveBeenCalled();
			} else {
				expect(result).toEqual({ type: "transportFailure", message: "offline" });
				expect(statuses.at(-1)).toBe(0);
				expect(onArrival).toHaveBeenCalledTimes(1);
			}
		} finally {
			await renderer.close();
		}
	},
);

test.serial(
	"the post-consent readiness pass observes a replacement document before snapshotting",
	async () => {
		const response = Response.json({ title: "After" });
		const { renderer, page, route } = await routedRenderer({
			fetch: async ({ url }) => (url === songUrl ? htmlResponse() : response),
		});
		let samples = 0;
		page.evaluate.mockImplementation(async (_cb, limits) => {
			const step = stepOf(limits);
			if (step === "snapshot") throw new Error("Cannot snapshot the prior document");
			if (step === "readiness") {
				if (++samples === 2) {
					await route("https://example.com/after");
					vi.advanceTimersByTime(3900);
				}
				return pageAnswers.readiness;
			}
			return "press" in limits && limits.press ? "prompt" : "none";
		});
		vi.useFakeTimers();
		try {
			const result = await renderer.render(songUrl, unrestrictedNavigation);
			expect(samples).toBe(2);
			if (result.type !== "raw") throw new Error("Post-consent navigation lost");
			expect(await result.response.json()).toEqual({ title: "After" });
		} finally {
			vi.useRealTimers();
			await renderer.close();
		}
	},
);

test("the renderer knows an unsupported content result before abort rejects navigation", async () => {
	const { renderer, page, route } = await routedRenderer({
		fetch: async () => new Response("unused", { headers: { "content-type": "application/zip" } }),
	});
	const abortStarted = Promise.withResolvers<void>();
	const finishAbort = Promise.withResolvers<void>();
	let pending: Promise<void> | undefined;
	page.goto.mockImplementationOnce(async (url) => {
		const abort = mock(async () => {
			abortStarted.resolve();
			await finishAbort.promise;
		});
		pending = route(url, "GET", abort);
		await abortStarted.promise;
		throw new Error("net::ERR_ABORTED");
	});
	try {
		expect(await renderer.render(songUrl, unrestrictedNavigation)).toEqual({
			type: "unsupported",
			statusCode: 200,
			contentType: "application/zip",
		});
	} finally {
		finishAbort.resolve();
		await pending;
		await renderer.close();
	}
});

test.each(["application/json", "application/pdf"])(
	"a late %s body is discarded once the page result is decided",
	async (contentType) => {
		const late = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		const cancel = mock(() => {});
		const { renderer, page, close, route } = await routedRenderer({
			fetch: async ({ url }) => {
				if (url === songUrl)
					return new Response(songSnapshot.content, { headers: { "content-type": "text/html" } });
				started.resolve();
				return late.promise;
			},
		});
		let pending: Promise<void> | undefined;
		page.evaluate.mockImplementation(async (_cb, limits) => {
			const step = stepOf(limits);
			if (step !== "snapshot") return pageAnswers[step];
			pending = route("https://example.com/next");
			await started.promise;
			return songSnapshot;
		});
		close.mockImplementationOnce(async () => {
			late.resolve(
				new Response(new ReadableStream({ cancel }), { headers: { "content-type": contentType } }),
			);
			await pending;
		});
		try {
			expect(await renderer.render(songUrl, unrestrictedNavigation)).toMatchObject({
				type: "success",
				result: { effectiveUrl: songUrl },
			});
			expect(cancel).toHaveBeenCalledTimes(1);
		} finally {
			await renderer.close();
		}
	},
);

test.each([
	"html",
	"json",
	"largeResponse",
	"oversize",
	"unavailable",
	"unsupported",
	"transport",
] as const)(
	"rendering a routed document preserves the %s outcome and closes its context",
	async (scenario) => {
		const url = songUrl;
		const snapshot = songSnapshot;
		const httpClient: HttpClient = {
			fetch: async () => {
				if (scenario === "transport") throw new Error("offline");
				if (scenario === "json") return Response.json({ title: "Song" }, { status: 203 });
				if (scenario === "largeResponse")
					return new Response("large", {
						status: 203,
						headers: {
							"content-type": "text/html",
							"content-length": String(REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES + 1),
						},
					});
				return new Response(snapshot.content, {
					status: 203,
					headers: {
						"content-type": scenario === "unsupported" ? "application/zip" : "text/html",
						"x-robots-tag": "noindex",
						"retry-after": "15",
					},
				});
			},
		};
		const { renderer, page, close } = await routedRenderer(httpClient);
		page.isClosed = () => scenario === "unavailable";
		if (scenario === "oversize")
			page.evaluate.mockImplementation(async (_cb, limits) =>
				stepOf(limits) === "snapshot" ? "tooLarge" : pageAnswers[stepOf(limits)],
			);
		try {
			const statuses: number[] = [];
			const result = await renderer.render(url, unrestrictedNavigation, undefined, (status) =>
				statuses.push(status),
			);
			// A new navigation clears the previous status until headers arrive.
			expect(statuses).toEqual(scenario === "transport" ? [0] : [0, 203]);
			expect(close).toHaveBeenCalledTimes(1);
			switch (scenario) {
				case "html":
					expect(result).toEqual({
						type: "success",
						result: {
							...snapshot,
							effectiveUrl: url,
							statusCode: 203,
							contentType: "text/html",
							xRobotsTag: "noindex",
						},
					});
					break;
				case "json":
					if (result.type !== "raw") throw new Error("Expected an unread JSON response");
					expect(result.url).toBe(url);
					expect(await result.response.json()).toEqual({ title: "Song" });
					break;
				case "largeResponse":
				case "oversize":
					expect(result).toEqual({ type: "tooLarge", statusCode: 203 });
					break;
				case "unavailable":
					expect(result).toEqual({
						type: "staticFallback",
						targetUrl: url,
					});
					break;
				case "unsupported":
					expect(result).toEqual({
						type: "unsupported",
						statusCode: 203,
						contentType: "application/zip",
					});
					break;
				case "transport":
					expect(result).toMatchObject({
						type: "transportFailure",
						message: expect.stringContaining("offline"),
					});
					break;
			}
		} finally {
			await renderer.close();
		}
		expect(await renderer.initialize()).toBeUndefined();
		expect(renderer.isEnabled()).toBe(false);
	},
);
