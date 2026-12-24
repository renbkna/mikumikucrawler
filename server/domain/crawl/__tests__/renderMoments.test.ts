import { expect, mock, test, vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import type { Browser, Frame, Page, Route } from "playwright";
import { silentLogger } from "../../../__tests__/runtimeFixture.js";
import { DynamicRenderer } from "../DynamicRenderer.js";
import { BrowserHost } from "../rendering/BrowserHost.js";
import { waitForReadableBody } from "../rendering/browserPage.js";
import { createDynamicSubrequestAdmission } from "../rendering/pageBudget.js";
import { ampleTime, renderPage } from "./fetchFixture.js";

// Moments of a render that no site can bring about when a test needs them: Chromium breaks, or two
// things happen at once. The rendered*.test.ts files show everything else in whole crawls.

const SONG = "https://example.com/song";
const NEXT = "https://example.com/next";
const html = () => new Response("Music", { headers: { "content-type": "text/html" } });
const never = () => new Promise<never>(() => {});

/** The steps that read a page, told apart by the limits that each sends along. */
type Step = "readiness" | "consent" | "snapshot";
const stepOf = (limits: object): Step =>
	"maxBytes" in limits ? "snapshot" : "words" in limits ? "consent" : "readiness";

/** A renderer whose browser has one page, which does what the test says. */
async function openBrowser(answer: (url: string) => Response | Promise<Response>) {
	const requested: string[] = [];
	const events = new Map<string, (event: unknown) => void>();
	let answerRoute: ((route: Route) => Promise<void>) | undefined;
	const mainFrame = { page: () => page } as unknown as Frame;

	/** Asks for a document in the main frame, and shows it if that is the answer. */
	const navigate = async (
		url: string,
		{ frame = () => mainFrame, abort = async () => {} } = {},
	) => {
		const request = {
			url: () => url,
			method: () => "GET",
			resourceType: () => "document",
			headers: () => ({}),
			frame,
		};
		const fulfill = async ({ status }: { status: number }) => {
			if (status === 200) events.get("framenavigated")?.(mainFrame);
		};
		await answerRoute?.({ request: () => request, fulfill, abort } as unknown as Route);
	};
	/** What the page answers in each step, or does instead. */
	const steps: Record<Step, () => unknown> = {
		readiness: () => ({ document: "Music", shadowRoots: "" }),
		consent: () => "none",
		snapshot: () => ({ content: "<main>Music</main>", effectiveUrl: SONG }),
	};
	const closeContext = mock(async () => {});
	const context = {
		addInitScript: async () => {},
		newCDPSession: async () => ({ on() {}, send: async () => {} }),
		route: async (_pattern: string, handler: typeof answerRoute) => {
			answerRoute = handler;
		},
		newPage: async () => page,
		close: closeContext,
	};
	const evaluate = async (_step: unknown, limits: object) => steps[stepOf(limits)]();
	const page = {
		context: () => context,
		mainFrame: () => mainFrame,
		on: (event: string, listener: (event: unknown) => void) => void events.set(event, listener),
		goto: (url: string): Promise<void> => navigate(url),
		isClosed: () => false,
		close: async () => {},
		evaluate,
		evaluateHandle: async (step: unknown, limits: object) => {
			const seen = await evaluate(step, limits);
			return { asElement: () => null, jsonValue: async () => seen };
		},
	};
	const browser = {
		isConnected: () => true,
		newContext: async () => context,
		close: async () => {},
	} as unknown as Browser;
	const renderer = new DynamicRenderer({
		enabled: true,
		logger: silentLogger,
		httpClient: {
			fetch: async ({ url }) => {
				requested.push(url);
				return answer(url);
			},
		},
		host: new BrowserHost(
			silentLogger,
			async () => browser,
			() => 0,
		),
	});
	await renderer.initialize();
	expect(renderer.isEnabled()).toBe(true);
	closeContext.mockClear();
	return {
		renderer,
		page,
		steps,
		navigate,
		closeContext,
		requested,
		[Symbol.asyncDispose]: () => renderer.close(),
	};
}

test.each(["readiness", "consent", "snapshot"] as const)(
	"a crawl that ends during the %s of a page gets it back, even if Chromium never answers",
	async (step) => {
		await using browser = await openBrowser(html);
		const started = Promise.withResolvers<void>();
		browser.steps[step] = () => {
			started.resolve();
			return never();
		};
		const stop = new AbortController();
		const rendering = renderPage(browser.renderer, SONG, { signal: stop.signal });
		await started.promise;
		stop.abort(new Error("stopped"));
		await expect(rendering).rejects.toThrow("stopped");
		expect(browser.closeContext).toHaveBeenCalledTimes(1);
	},
);

test.serial.each([
	["readiness", 4_000, { type: "staticFallback", targetUrl: SONG }],
	["consent", 5_000, { type: "success" }],
	["snapshot", 10_000, { type: "staticFallback", targetUrl: SONG }],
] as const)(
	"a page that hangs during its %s is given %i ms and closed for the next one",
	async (step, limitMs, attempt) => {
		await using browser = await openBrowser(html);
		const started = Promise.withResolvers<void>();
		browser.steps[step] = () => {
			started.resolve();
			return never();
		};
		vi.useFakeTimers();
		try {
			let settled = false;
			const rendering = renderPage(browser.renderer, SONG).finally(() => {
				settled = true;
			});
			await started.promise;
			vi.advanceTimersByTime(limitMs - 1);
			await eventLoopTurn();
			expect(settled).toBe(false);
			vi.advanceTimersByTime(1);
			expect(await rendering).toMatchObject(attempt);
			expect(browser.closeContext).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	},
);

test.serial(
	"a navigation that Chromium never finishes ends after 10 s, and nothing is read",
	async () => {
		await using browser = await openBrowser(html);
		const started = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		browser.page.goto = () => {
			started.resolve();
			return closed.promise;
		};
		browser.closeContext.mockImplementationOnce(async () => closed.resolve());
		browser.steps.readiness = () => {
			throw new Error("The page was read");
		};
		vi.useFakeTimers();
		try {
			const rendering = renderPage(browser.renderer, SONG);
			await started.promise;
			vi.advanceTimersByTime(10_000);
			expect(await rendering).toEqual({ type: "staticFallback", targetUrl: SONG });
			expect(browser.closeContext).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	},
);

test.each<[string, () => unknown]>([
	["closes", () => Promise.reject(new Error("Target page, context or browser has been closed"))],
	["fails in an unknown way", () => Promise.reject(new Error("unexpected"))],
	["is at no address", () => ({ content: "<main></main>", effectiveUrl: "http://[" })],
])("a page that %s while it is saved is fetched without a browser", async (_, snapshot) => {
	await using browser = await openBrowser(html);
	browser.steps.snapshot = snapshot;
	expect(await renderPage(browser.renderer, SONG)).toEqual({
		type: "staticFallback",
		targetUrl: SONG,
	});
});

test("a page that breaks on its way to another is fetched itself, not where it was going", async () => {
	await using browser = await openBrowser((url) =>
		url === SONG ? html() : new Response(null, { status: 302, headers: { location: "/slow" } }),
	);
	browser.steps.readiness = async () => {
		await browser.navigate(NEXT);
		throw new Error("Target page, context or browser has been closed");
	};
	expect(await renderPage(browser.renderer, SONG)).toEqual({
		type: "staticFallback",
		targetUrl: SONG,
	});
});

test("a document that arrives while another is saved never shares its text", async () => {
	await using browser = await openBrowser(html);
	const { snapshot } = browser.steps;
	browser.steps.snapshot = async () => {
		await browser.navigate(NEXT);
		return snapshot();
	};
	expect(await renderPage(browser.renderer, SONG)).toEqual({
		type: "staticFallback",
		targetUrl: NEXT,
	});
});

test("a data file that takes the page's place while it is saved is the result, and the last", async () => {
	await using browser = await openBrowser((url) =>
		url === NEXT ? Response.json({ title: "The data" }) : html(),
	);
	const { snapshot } = browser.steps;
	browser.steps.snapshot = async () => {
		await browser.navigate(NEXT);
		await browser.navigate("https://example.com/after");
		return snapshot();
	};
	const attempt = await renderPage(browser.renderer, SONG);
	if (attempt.type !== "raw") throw new Error(`Expected the data, not ${attempt.type}`);
	expect(await attempt.response.json()).toEqual({ title: "The data" });
	expect(browser.requested).toEqual([SONG, NEXT]);
});

/** A data file whose download is still open, and whether it was ended. */
function openDownload() {
	const cancel = mock(() => {});
	const response = new Response(new ReadableStream({ cancel }), {
		headers: { "content-type": "application/json" },
	});
	return { response, cancel };
}

test("a crawl that ends while a data file is handed over ends its download", async () => {
	const { response, cancel } = openDownload();
	await using browser = await openBrowser(() => response);
	const stop = new AbortController();
	browser.closeContext.mockImplementationOnce(async () => stop.abort(new Error("stopped")));
	await expect(renderPage(browser.renderer, SONG, { signal: stop.signal })).rejects.toThrow(
		"stopped",
	);
	expect(cancel).toHaveBeenCalledTimes(1);
});

test("a data file that arrives after the page was saved is not downloaded", async () => {
	const { response, cancel } = openDownload();
	const late = Promise.withResolvers<Response>();
	await using browser = await openBrowser((url) => (url === SONG ? html() : late.promise));
	let leaving: Promise<void> | undefined;
	const { snapshot } = browser.steps;
	browser.steps.snapshot = () => {
		leaving = browser.navigate(NEXT);
		return snapshot();
	};
	browser.closeContext.mockImplementationOnce(async () => {
		late.resolve(response);
		await leaving;
	});
	expect(await renderPage(browser.renderer, SONG)).toMatchObject({
		type: "success",
		result: { effectiveUrl: SONG },
	});
	expect(cancel).toHaveBeenCalledTimes(1);
});

// Nobody awaits what a route returns, so a rejection there would end the whole process.
test("a request that cannot even be refused harms nobody", async () => {
	await using browser = await openBrowser(html);
	const abort = mock(async () => {
		throw new Error("Target page, context or browser has been closed");
	});
	browser.page.goto = async (url) => {
		// Playwright throws for the first request of a pop-up, whose page does not exist yet.
		const frames = [
			() => {
				throw new Error("Frame for this navigation request is not available");
			},
			() => ({
				page() {
					throw new Error("an unforeseen error");
				},
			}),
		];
		for (const frame of frames)
			await browser.navigate("https://example.com/popup", { frame: frame as never, abort });
		await browser.navigate(url);
	};
	expect(await renderPage(browser.renderer, SONG)).toMatchObject({ type: "success" });
	expect(abort).toHaveBeenCalledTimes(2);
	expect(browser.requested).toEqual([SONG]);
});

// A site can only show this with times so close that a busy machine would confuse them.
test.serial("text of web components counts once nothing was loading for 300 ms", async () => {
	vi.useFakeTimers();
	try {
		const admission = createDynamicSubrequestAdmission({ pageUrl: () => SONG });
		const script = admission.open();
		// What the script asks for once it ran is answered between two looks at the page.
		setTimeout(() => {
			script[Symbol.dispose]();
			setTimeout(() => {
				const article = admission.open();
				setTimeout(() => article[Symbol.dispose](), 40);
			}, 230);
		}, 1_010);
		const page = {
			evaluate: async () => ({ document: "", shadowRoots: "Leek Shop" }),
		} as unknown as Page;
		const startedAt = performance.now();
		let readyAt: number | undefined;
		void waitForReadableBody(page, admission, "navigation", ampleTime()).then(() => {
			readyAt = performance.now() - startedAt;
		});
		while (readyAt === undefined) {
			await eventLoopTurn();
			vi.advanceTimersByTime(10);
		}
		// The last answer came after 1280 ms. The page is looked at every 100 ms.
		expect(Math.floor(readyAt / 100)).toBe(16);
	} finally {
		vi.useRealTimers();
	}
});
