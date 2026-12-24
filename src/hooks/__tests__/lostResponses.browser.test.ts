import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { crawlOptions, settled, page as sitePage } from "../../../server/__tests__/crawlFixture.js";
import {
	pauseExample,
	type Scenario,
	startExample,
	withController,
	withServedController,
} from "./controllerFixture.js";

/** Delivers the next matching request to the server and drops the connection before the answer. */
async function loseNextResponse(page: Page, path: string) {
	await page.route(
		path,
		async (route) => {
			await route.fetch();
			await route.abort("connectionreset");
		},
		{ times: 1 },
	);
}

/** Delivers the next matching request to the server, whose answer a proxy in front of it replaces. */
const answerFromProxy = (status: number) => async (page: Page, path: string) => {
	await page.route(
		path,
		async (route) => {
			await route.fetch();
			await route.fulfill({ status, contentType: "text/html", body: "The server is away" });
		},
		{ times: 1 },
	);
};

const errors = "toasts.filter(({ type }) => type === 'error')";

test.each([
	["the connection breaks", loseNextResponse],
	["a proxy answers 502", answerFromProxy(502)],
	["a proxy answers 503", answerFromProxy(503)],
	["a proxy answers 404", answerFromProxy(404)],
])("a resumed crawl is shown running when %s before the answer arrives", async (_, loseAnswer) => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, { manager, storage }) => {
		const id = crypto.randomUUID();
		storage.repos.crawlRuns.createRun(id, crawlOptions());
		storage.repos.crawlRuns.transition(id, "paused", {
			stopReason: "Pause requested",
			eventSequence: 0,
		});
		await loseAnswer(page, "**/resume");
		try {
			const resumed = await page.evaluate(`c.resumeCrawl(${JSON.stringify(id)})`);

			expect(manager.hasLiveRuntime(id)).toBe(true);
			expect(resumed).toBe(true);
			await page.waitForFunction("c.runPhase === 'running' && c.canPause");
			expect(await page.evaluate(`[c.activeCrawlId, c.resumableSessionsError, ${errors}]`)).toEqual(
				[id, null, []],
			);
		} finally {
			finish.resolve();
		}
	});
});

/** Resumes a saved crawl and loses the connection right after the server accepted it. */
async function loseResume(page: Page, { manager, storage }: Scenario): Promise<string> {
	const id = crypto.randomUUID();
	storage.repos.crawlRuns.createRun(id, crawlOptions());
	storage.repos.crawlRuns.transition(id, "paused", {
		stopReason: "Pause requested",
		eventSequence: 0,
	});
	await page.evaluate(`window.id = ${JSON.stringify(id)}; c.refreshResumableSessions()`);
	await page.waitForFunction("c.resumableSessions.length === 1");
	await loseNextResponse(page, "**/resume");
	await page.route("**/snapshot", (route) => route.abort("connectionreset"), { times: 1 });
	expect(await page.evaluate("c.resumeCrawl(id)")).toBe(false);
	expect(manager.hasLiveRuntime(id)).toBe(true);
	return id;
}

const savedIds = "c.resumableSessions.map(({ id }) => id)";

test.each([
	["right away", ""],
	["after opening Saved crawls again", "c.refreshResumableSessions()"],
])("pressing Resume %s opens the crawl whose resume lost its answer", async (_, before) => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, scenario) => {
		try {
			const id = await loseResume(page, scenario);
			await page.evaluate(before);
			expect(await page.evaluate(`[c.activeCrawlId, ${savedIds}]`)).toEqual([null, [id]]);

			expect(await page.evaluate("c.resumeCrawl(id)")).toBe(true);
			await page.waitForFunction("c.activeCrawlId === id && c.runPhase === 'running'");
			expect(await page.evaluate("[c.canPause, c.resumableSessionsError]")).toEqual([true, null]);
			await page.waitForFunction("c.connectionState === 'connected'");
		} finally {
			finish.resolve();
		}
	});
});

test("a resume without an answer finds out that its crawl is deleted", async () => {
	await withServedController({}, async (page, { manager, storage }) => {
		const { crawlRuns } = storage.repos;
		crawlRuns.createRun("deleted", crawlOptions());
		crawlRuns.transition("deleted", "paused", { stopReason: null, eventSequence: 0 });
		await page.evaluate("c.refreshResumableSessions()");
		await page.waitForFunction("c.resumableSessions.length === 1");
		expect(manager.delete("deleted")).toEqual({ type: "deleted" });
		await loseNextResponse(page, "**/resume");
		expect(await page.evaluate("c.resumeCrawl('deleted')")).toBe(false);
		await page.waitForFunction("!c.isSavedMutationPending");
		expect(await page.evaluate(savedIds)).toEqual([]);
	});
});

test("a finished crawl stays on screen while an earlier resume has no answer", async () => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
		"/other": () => sitePage("Other", "Second crawl"),
	};
	await withServedController(routes, async (page, scenario) => {
		try {
			const lost = await loseResume(page, scenario);
			const options = crawlOptions();
			const target = new URL("/other", options.target).href;
			await page.evaluate(`c.setCrawlOptions(${JSON.stringify({ ...options, target })})`);
			await page.waitForFunction("c.target.endsWith('/other')");
			expect(await page.evaluate("c.startCrawl()")).toBe("started");
			const shown = await page.evaluate("c.activeCrawlId");
			expect(shown).not.toBe(lost);
			await page.waitForFunction("c.runPhase === 'completed' && c.crawledPages.length === 1");

			// The end of a crawl reloads the saved list, and so does opening it.
			await page.evaluate("c.refreshResumableSessions()");
			await page.waitForFunction("!c.resumableSessionsLoading");
			expect(await page.evaluate(`[c.activeCrawlId, c.runPhase, ${savedIds}]`)).toEqual([
				shown,
				"completed",
				[lost],
			]);

			expect(await page.evaluate("c.resumeCrawl(id)")).toBe(true);
			await page.waitForFunction("c.activeCrawlId === id && c.runPhase === 'running'");
			expect(await page.evaluate("c.resumableSessions")).toEqual([]);
		} finally {
			finish.resolve();
		}
	});
});

test("retrying a launch that never got an answer cannot start a second crawl", async () => {
	const routes = { "/": () => sitePage("Home", "Saved page") };
	await withServedController(routes, async (page, { storage }) => {
		await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
		await page.waitForFunction("c.target !== ''");
		// The first attempt is dropped on its way: the server may still receive it later.
		const attempts: string[] = [];
		page.on("request", (request) => {
			if (request.method() === "POST") attempts.push(request.postDataJSON().id);
		});
		await page.route("**/api/crawls", (route) => route.abort("connectionreset"), { times: 1 });
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		expect(await page.evaluate(`${errors}.length`)).toBe(1);

		expect(await page.evaluate("c.startCrawl()")).toBe("started");
		await page.waitForFunction("c.runPhase === 'completed'");
		expect(attempts).toHaveLength(2);
		expect(new Set(attempts).size).toBe(1);
		expect(storage.repos.crawlRuns.list({ limit: 10 }).map(({ id }) => id)).toEqual([
			attempts[0] as string,
		]);
	});
});

test("a launch that a proxy answered cannot start a second crawl", async () => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, { manager, storage }) => {
		try {
			await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
			await page.waitForFunction("c.target !== ''");
			await answerFromProxy(404)(page, "**/api/crawls");
			await answerFromProxy(404)(page, "**/snapshot");
			expect(await page.evaluate("c.startCrawl()")).toBe("failed");
			expect(manager.activeRuntimeCount).toBe(1);

			expect(await page.evaluate("c.startCrawl()")).toBe("started");
			const crawls = storage.repos.crawlRuns.list({ limit: 10 }).map(({ id }) => id);
			expect(crawls).toEqual([await page.evaluate<string>("c.activeCrawlId")]);
		} finally {
			finish.resolve();
		}
	});
});

test("a crawl whose launch answer got lost is followed even if its saved address reads differently", async () => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, { manager }) => {
		try {
			await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
			await page.waitForFunction("c.target !== ''");
			await loseNextResponse(page, "**/api/crawls");
			// A server of another version may normalize the address in its own way.
			await page.route("**/snapshot", async (route) => {
				const response = await route.fetch();
				const snapshot = await response.json();
				const target = `${snapshot.crawl.target}#`;
				const options = { ...snapshot.crawl.options, target };
				await route.fulfill({
					response,
					json: { ...snapshot, crawl: { ...snapshot.crawl, target, options } },
				});
			});
			expect(await page.evaluate("c.startCrawl()")).toBe("recovered");
			const shown = await page.evaluate<string>("c.activeCrawlId");
			expect(manager.hasLiveRuntime(shown)).toBe(true);
			await page.waitForFunction("c.runPhase === 'running' && c.canPause");
		} finally {
			finish.resolve();
		}
	});
});

test("a launch whose crawl ended meanwhile stays the same launch until its result is read", async () => {
	const routes = { "/": () => sitePage("Home", "Saved page") };
	await withServedController(routes, async (page, { storage }) => {
		await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
		await page.waitForFunction("c.target !== ''");
		const attempts: string[] = [];
		page.on("request", (request) => {
			if (request.method() === "POST") attempts.push(request.postDataJSON().id);
		});
		const failSnapshots = (times: number) =>
			page.route("**/snapshot", (route) => route.abort("connectionreset"), { times });
		await loseNextResponse(page, "**/api/crawls");
		await failSnapshots(1);
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		await settled(storage, attempts[0] as string, "completed");

		// The server answers with the ended crawl, but its result cannot be read yet.
		await failSnapshots(1);
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		expect(await page.evaluate("c.startCrawl()")).toBe("started");
		await page.waitForFunction("c.runPhase === 'completed' && c.storedPageCount === 1");
		expect(attempts).toEqual(Array.from({ length: 3 }, () => attempts[0] as string));
		expect(storage.repos.crawlRuns.list({ limit: 10 })).toHaveLength(1);
	});
});

test.each(["completed", "running", "paused"] as const)(
	"a lost resume response reconciles with a %s crawl",
	async (status) => {
		await withController(async (page) => {
			await pauseExample(page);
			expect(
				await page.evaluate(`window.loseResume=true;run.status='${status}';c.resumeCrawl(run.id)`),
			).toBe(status !== "paused");
			await page.waitForFunction(`!c.isSavedMutationPending && c.runPhase==='${status}'`);
			if (status === "paused")
				expect(await page.evaluate("c.resumableSessionsError")).toBe("resume response lost");
		});
	},
);

test("lost stop responses reconcile the durable outcome before reporting failure", async () => {
	for (const [command, expected] of [
		["pauseCrawl", "paused"],
		["forceStopCrawl", "stopped"],
	] as const) {
		await withController(async (page) => {
			await startExample(page);
			await page.evaluate("window.failStop = true; toasts.length = 0");
			await page.evaluate(`c.${command}()`);
			await page.evaluate(
				"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
			);
			expect(await page.evaluate<string>("c.runPhase")).toBe(expected);
			expect(await page.evaluate<number>("snapshotCalls.length")).toBe(2);
			expect(await page.evaluate<boolean>("toasts.some(toast => toast.type === 'error')")).toBe(
				false,
			);
		});
	}
}, 20_000);

test("force stop retires a pause whose response was lost during recovery", async () => {
	await withController(async (page) => {
		await startExample(page);
		await page.evaluate(
			"failStop=true; holdSnapshot=true; window.pauseDone=c.pauseCrawl(); void 0",
		);
		await page.waitForFunction("snapshotCalls.length===2 && c.canForceStop");
		await page.evaluate(
			"window.pauseRecovery=snapshotCalls.at(-1); holdSnapshot=false; c.forceStopCrawl()",
		);
		await page.waitForFunction("c.runPhase==='stopped'");
		await page.evaluate("pauseRecovery.release(); pauseDone");
		expect(await page.evaluate("pauseRecovery.signal.aborted")).toBe(true);
		expect(await page.evaluate("c.runPhase")).toBe("stopped");
	});
}, 20_000);

test("retrying a lost create hydrates an already completed run", async () => {
	await withController(async (page) => {
		await page.evaluate(
			"window.loseCreate=true;window.failSnapshot=true;c.setCrawlOptions({ target: 'https://example.com/' })",
		);
		await page.waitForFunction("c.target==='https://example.com/'");
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		await page.evaluate(
			"window.loseCreate=false; window.failSnapshot=false; run.status='completed';window.savedPages=1;window.finalPages=[{id:1,url:run.target,domain:'example.com',details:{}}]; window.finalResults=[{url:run.target,outcome:'success'}]",
		);
		expect(await page.evaluate("c.startCrawl()")).toBe("started");
		await page.waitForFunction(
			"c.runPhase==='completed' && c.crawledPages.length===1 && c.results.length===1",
		);
	});
}, 15000);

test.each([true, false])(
	"edits never replay the previous POST after a lost launch (accepted %s)",
	async (accepted) => {
		await withController(async (page) => {
			await page.evaluate((accepted) => {
				Object.assign(window, { offline: !accepted, loseCreate: accepted, failSnapshot: true });
			}, accepted);
			await page.evaluate("c.setCrawlOptions({ target: 'https://first.example/' })");
			await page.waitForFunction("c.target==='https://first.example/'");
			expect(await page.evaluate("c.startCrawl()")).toBe("failed");
			await page.evaluate(
				"window.offline=false;window.loseCreate=false;window.failSnapshot=false;c.setCrawlOptions({...c.crawlOptions,target:'https://second.example/',followExternalLinks:false})",
			);
			await page.waitForFunction("c.target==='https://second.example/'");
			expect(await page.evaluate("c.startCrawl()")).toBe(accepted ? "recovered" : "started");
			await page.waitForFunction("!!c.activeCrawlId");
			expect(
				await page.evaluate("posts.map(p=>[p.options.target,p.options.followExternalLinks])"),
			).toEqual(
				accepted
					? [["https://first.example/", true]]
					: [
							["https://first.example/", true],
							["https://second.example/", false],
						],
			);
			expect(await page.evaluate("new Set(posts.map(p=>p.id)).size===posts.length")).toBe(true);
			expect(await page.evaluate("run.id===c.activeCrawlId")).toBe(true);
			if (accepted) {
				await page.evaluate(
					"run.status='paused';emit('crawl.paused',{counters:run.counters,stopReason:null})",
				);
				await page.waitForFunction("c.runPhase==='paused'");
				expect(await page.evaluate("c.resumeCrawl(run.id)")).toBe(true);
				await page.waitForFunction("c.runPhase==='running'");
				expect(
					await page.evaluate(
						"[c.activeCrawlOptions.target,c.target,c.crawlOptions.followExternalLinks]",
					),
				).toEqual(["https://first.example/", "https://second.example/", false]);
			}
		});
	},
);
