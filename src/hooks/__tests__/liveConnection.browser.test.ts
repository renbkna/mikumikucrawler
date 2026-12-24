import { expect, test } from "bun:test";
import type { Page } from "playwright";
import {
	crawlOptions,
	link,
	settled,
	page as sitePage,
} from "../../../server/__tests__/crawlFixture.js";
import {
	pauseExample,
	startExample,
	withController,
	withServedController,
} from "./controllerFixture.js";

async function startCrawl(page: Page): Promise<string> {
	await page.evaluate(`c.setCrawlOptions(${JSON.stringify(crawlOptions())})`);
	await page.waitForFunction("c.target !== ''");
	expect(await page.evaluate("c.startCrawl()")).toBe("started");
	return page.evaluate("c.activeCrawlId");
}

test("a stream refused while the server is full goes live once there is room", async () => {
	const next = Promise.withResolvers<void>();
	const routes = {
		"/": () => sitePage("Home", link("/next")),
		"/next": async () => {
			await next.promise;
			return sitePage("Next", link("/last"));
		},
		"/last": () => sitePage("Last", "Third page"),
	};
	await withServedController(routes, async (page, { eventStream }) => {
		try {
			// Four other tabs of this browser already follow crawls.
			const tabs = Array.from({ length: 4 }, (_, tab) =>
				eventStream.subscribe(`tab-${tab}`, () => {}, undefined, "127.0.0.1"),
			);
			await page.clock.install();
			await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'disconnected'");
			for (const close of tabs) close();
			await page.clock.runFor(15_000);
			await page.waitForFunction("c.connectionState === 'connected'");

			// Activity lines reach the page only through the stream.
			next.resolve();
			await page.waitForFunction(
				"c.runPhase === 'completed' && c.logs.some(({ message }) => message.includes('/last'))",
			);
		} finally {
			next.resolve();
		}
	});
});

test("a launch and a resume read the saved crawl once, when their stream has opened", async () => {
	const home = Promise.withResolvers<void>();
	const next = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await home.promise;
			return sitePage("Home", link("/next"));
		},
		"/next": async () => {
			await next.promise;
			return sitePage("Next", "Second page");
		},
	};
	await withServedController(routes, async (page, { manager }) => {
		try {
			const requests: string[] = [];
			page.on("request", (request) => {
				const [, name] = /\/api\/crawls\/[^/]+\/(\w+)$/.exec(request.url()) ?? [];
				if (name) requests.push(name);
			});
			const recovered = () =>
				page.waitForResponse((response) => response.url().endsWith("/snapshot"));
			let snapshot = recovered();
			const id = await startCrawl(page);
			await snapshot;
			expect(requests.splice(0)).toEqual(["events", "snapshot"]);

			await page.waitForFunction("c.connectionState === 'connected' && c.runPhase === 'running'");
			const paused = manager.stop(id);
			home.resolve();
			await paused;
			await page.waitForFunction("c.runPhase === 'paused'");
			requests.length = 0;
			snapshot = recovered();
			expect(await page.evaluate("c.resumeCrawl(c.activeCrawlId)")).toMatchObject({ ok: true });
			await snapshot;
			expect(requests).toEqual(["resume", "events", "snapshot"]);
		} finally {
			home.resolve();
			next.resolve();
		}
	});
});

test("a crawl whose stream neither opens nor fails is read again every five seconds", async () => {
	await withController(async (page) => {
		await page.clock.install();
		await startCrawl(page);
		await page.waitForFunction("c.runPhase === 'running'");
		for (const saved of [1, 2]) {
			await page.evaluate(`savedPages = ${saved}`);
			await page.clock.runFor(5_000);
			await page.waitForFunction(`c.storedPageCount === ${saved}`);
			expect(await page.evaluate("snapshotCalls.length")).toBe(saved);
		}
		expect(await page.evaluate("c.connectionState")).toBe("connecting");
	});
});

test("a crawl that ends is never shown running without its connection", async () => {
	const finish = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await finish.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page) => {
		try {
			await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'connected' && c.runPhase === 'running'");
			await page.evaluate("shown.length = 0");
			finish.resolve();
			await page.waitForFunction(
				"c.runPhase === 'completed' && c.connectionState === 'disconnected'",
			);
			expect(await page.evaluate("shown")).toEqual([["completed", "disconnected"]]);
		} finally {
			finish.resolve();
		}
	});
});

test("a proxy that answers for the server ends nothing, and the tab catches up after it", async () => {
	const answer = Promise.withResolvers<void>();
	const routes = {
		"/": () => sitePage("Home", link("/next")),
		"/next": async () => {
			await answer.promise;
			return sitePage("Next", "Saved page");
		},
	};
	await withServedController(routes, async (page, { eventStream, storage }) => {
		try {
			const id = await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'connected' && c.storedPageCount === 1");
			await page.clock.install();
			await page.route("**/api/**", (route) =>
				route.fulfill({ status: 404, contentType: "text/plain", body: "404 page not found\n" }),
			);
			eventStream.closeCrawl(id);
			await page.waitForFunction("c.connectionState === 'disconnected' && toasts.length === 1");
			await page.evaluate("c.exportCrawl(c.activeCrawlId, 'json')");
			expect(await page.evaluate("[c.runPhase, c.canPause, c.canExport]")).toEqual([
				"running",
				true,
				true,
			]);

			await page.unroute("**/api/**");
			answer.resolve();
			await settled(storage, id, "completed");
			await page.clock.runFor(5_000);
			await page.waitForFunction("c.runPhase === 'completed' && c.storedPageCount === 2");
		} finally {
			answer.resolve();
		}
	});
});

test.each([
	["the next look at it", (page: Page) => page.clock.runFor(5_000)],
	["a pause", (page: Page) => page.evaluate("c.pauseCrawl()")],
])("a crawl that disappears from the server ends in its tab, found out by %s", async (_, ask) => {
	const answer = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await answer.promise;
			return sitePage("Home", "Saved page");
		},
	};
	await withServedController(routes, async (page, { eventStream, manager, storage }) => {
		try {
			const id = await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'connected' && c.runPhase === 'running'");
			await page.clock.install();
			// The tab goes offline. The run ends meanwhile and makes room for another one.
			await page.context().setOffline(true);
			eventStream.closeCrawl(id);
			await page.waitForFunction("c.connectionState === 'disconnected' && toasts.length === 1");
			answer.resolve();
			await settled(storage, id, "completed");
			expect(manager.delete(id)).toEqual({ type: "deleted" });
			await page.context().setOffline(false);
			const reads: number[] = [];
			page.on("response", (response) => {
				if (response.url().endsWith("/snapshot")) reads.push(response.status());
			});

			await ask(page);
			await page.waitForFunction("!c.isCrawling && c.canStart");
			expect(await page.evaluate("[c.activeCrawlId, c.runPhase, c.stopReason]")).toEqual([
				id,
				"stopped",
				"Crawl not found",
			]);
			// The answer is final, so nothing asks again.
			await page.clock.runFor(30_000);
			expect(reads).toEqual([404]);
		} finally {
			answer.resolve();
		}
	});
});

test("a crawl that runs again after its stream closed is followed to its end", async () => {
	const home = Promise.withResolvers<void>();
	const next = Promise.withResolvers<void>();
	const routes = {
		"/": async () => {
			await home.promise;
			return sitePage("Home", link("/next"));
		},
		"/next": async () => {
			await next.promise;
			return sitePage("Next", "Second page");
		},
	};
	await withServedController(routes, async (page, { manager, storage }) => {
		try {
			await page.clock.install();
			// Snapshot reads fail for a while, so the tab asks again even though the crawl has paused.
			await page.route("**/snapshot", (route) =>
				route.fulfill({ status: 429, json: { error: "Too many requests" } }),
			);
			const id = await startCrawl(page);
			await page.waitForFunction("c.connectionState === 'connected'");
			const paused = manager.stop(id);
			home.resolve();
			await paused;
			await page.waitForFunction("c.runPhase === 'paused'");

			// Another tab resumes the crawl.
			expect(manager.resume(id).type).toBe("resumed");
			await page.unroute("**/snapshot");
			await page.clock.runFor(5_000);
			await page.waitForFunction("c.runPhase === 'running'");
			next.resolve();
			await settled(storage, id, "completed");
			await page.clock.runFor(5_000);
			await page.waitForFunction("c.runPhase === 'completed' && c.canStart");
			expect(await page.evaluate("c.storedPageCount")).toBe(2);
		} finally {
			home.resolve();
			next.resolve();
		}
	});
});

test("live recovery coalesces requests and retires callbacks across same-crawl resume and unmount", async () => {
	await withController(async (page) => {
		await startExample(page);
		// Repeated delivery gaps must not starve a snapshot already being fetched.
		await page.evaluate("holdSnapshot = true; handlers.onInvalidEvent()");
		await page.waitForFunction("!!snapshotCalls.at(-1).release");
		await page.evaluate(
			"window.recovery = snapshotCalls.at(-1); window.beforeRecoveryBurst = snapshotCalls.length; handlers.onInvalidEvent(); handlers.onError()",
		);
		expect(await page.evaluate<boolean>("recovery.signal.aborted")).toBe(false);
		expect(await page.evaluate<boolean>("snapshotCalls.length === beforeRecoveryBurst")).toBe(true);
		await page.evaluate("holdSnapshot = false; recovery.release()");
		await page.waitForFunction("snapshotCalls.length === beforeRecoveryBurst + 1");

		await page.evaluate(
			"window.retired = handlers; run.status = 'paused'; emit('crawl.paused', {counters: run.counters, stopReason: 'Paused'})",
		);
		await page.waitForFunction("c.runPhase === 'paused'");
		await page.evaluate("c.resumeCrawl(c.activeCrawlId)");
		await page.waitForFunction("handlers !== retired && c.runPhase === 'running'");
		// Events published before the stream opened are recovered from a snapshot read after it.
		await page.evaluate("window.beforeOpen = snapshotCalls.length; handlers.onOpen()");
		await page.waitForFunction(
			"c.connectionState === 'connected' && snapshotCalls.length > beforeOpen",
		);
		await page.evaluate(`
   window.beforeRetired = snapshotCalls.length;
   retired.onError(); retired.onOpen(); retired.onInvalidEvent();
   retired.onEvent({type: 'crawl.log', crawlId: c.activeCrawlId,
    sequence: run.eventSequence + 100, timestamp: new Date().toISOString(),
    payload: {message: 'obsolete stream', level: 'error'}});
  `);
		await page.evaluate(
			"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
		);
		expect(
			await page.evaluate<boolean>(
				"c.connectionState === 'connected' && snapshotCalls.length === beforeRetired && !c.logs.some(log => log.message === 'obsolete stream')",
			),
		).toBe(true);

		await page.evaluate("holdSnapshot = true; handlers.onInvalidEvent()");
		await page.waitForFunction("!!snapshotCalls.at(-1).release");
		await page.evaluate("window.unmounted = snapshotCalls.at(-1); root.unmount()");
		expect(await page.evaluate<boolean>("unmounted.signal.aborted")).toBe(true);
		await page.evaluate("unmounted.release(); handlers.onError()");
	});
}, 20_000);

test("stale pause frames cannot close a resumed stream or roll back its phase", async () => {
	await withController(async (page) => {
		await pauseExample(page);
		await page.evaluate("c.resumeCrawl(c.activeCrawlId)");
		await page.waitForFunction("c.runPhase==='running'");
		await page.evaluate(`
		handlers.onEvent({type:'crawl.paused',payload:{counters:run.counters,stopReason:null},crawlId:run.id,sequence:run.eventSequence});
		emit('crawl.log',{message:'still live',level:'info'});
		`);
		await page.waitForFunction("c.logs.some(log=>log.message==='still live')");
		expect(await page.evaluate("c.runPhase")).toBe("running");
	});
}, 20_000);

test("a delayed pause snapshot fills a gap without releasing a newer resume", async () => {
	await withController(async (page) => {
		await startExample(page);
		await page.evaluate(
			"holdSnapshot=true; savedPages=1; run.status='paused'; run.eventSequence++; emit('crawl.paused',{counters:run.counters,stopReason:null})",
		);
		await page.waitForFunction("c.runPhase==='paused' && !!snapshotCalls[1]?.release");
		await page.evaluate("window.resumed=c.resumeCrawl(run.id); void 0");
		await page.waitForFunction("!!snapshotCalls[2]?.release && !c.canStart");
		await page.evaluate("snapshotCalls[1].release()");
		await page.waitForFunction("c.storedPageCount===1");
		expect(await page.evaluate("c.canStart")).toBe(false);
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		expect(await page.evaluate("posts.length")).toBe(1);
		expect(
			await page.evaluate("holdSnapshot=false; snapshotCalls[2].release(); resumed"),
		).toMatchObject({ ok: true });
		await page.waitForFunction("c.runPhase==='running'");
	});
}, 20_000);

test.each([true, false])(
	"pause restores all saved results before delayed SSE (lost response %p)",
	async (lost) => {
		await withController(async (page) => {
			await startExample(page);
			await page.evaluate(`window.failStop=${lost};const url='https://example.com/';savedPages=1;
window.finalPages=[{id:1,url,title:"Saved",domain:"example.com",details:{}}];
window.finalResults=[{url,outcome:"success",redirectUrl:null,parentUrl:null,effectiveUrl:url,statusCode:200,responseMs:1,retries:0,depth:0,linksFound:0,reason:null}];
run.counters.successCount=1;run.counters.pagesScanned=1;run.eventSequence=2;c.pauseCrawl()`);
			await page.waitForFunction("c.runPhase==='paused'");
			await page.waitForFunction("handlers.closed && c.resumableSessions.length===1");
			expect(await page.evaluate("c.resumableSessions[0].id===run.id")).toBe(true);
			await page.evaluate(`handlers.onEvent({type:'crawl.page',crawlId:run.id,payload:{...finalPages[0],pageCount:1},sequence:1});
handlers.onEvent({type:'crawl.progress',crawlId:run.id,payload:{result:finalResults[0],counters:run.counters,queue:{},stopReason:null},sequence:2})`);
			expect(
				await page.evaluate(
					"[c.stats.successCount,c.storedPageCount,c.crawledPages.length,c.results.length]",
				),
			).toEqual([1, 1, 1, 1]);
		});
	},
);

test("failed terminal gap recovery retries after the stream closes", async () => {
	await withController(async (page) => {
		await startExample(page);
		await page.clock.install();
		await page.evaluate(
			"window.failSnapshot=true;run.status='completed';run.eventSequence++;savedPages=1;emit('crawl.completed',{counters:run.counters})",
		);
		await page.waitForFunction("c.runPhase==='completed' && snapshotCalls.length===2");
		await page.evaluate("window.failSnapshot=false");
		await page.clock.runFor(5_000);
		await page.waitForFunction("c.storedPageCount===1");
	});
}, 15000);

test("an outage is reported once, however often the tab asks, and so is the next one", async () => {
	await withController(async (page) => {
		await startExample(page);
		await page.clock.install();
		const reports =
			"toasts.filter(({ message }) => message.startsWith('Could not refresh')).length";
		for (const outage of [1, 2]) {
			await page.evaluate(
				"window.asked = snapshotCalls.length; window.failSnapshot = true; handlers.onError()",
			);
			while ((await page.evaluate<number>("snapshotCalls.length - asked")) < 4)
				await page.clock.runFor(5_000);
			expect(await page.evaluate(reports)).toBe(outage);
			await page.evaluate("window.failSnapshot = false; handlers.onOpen()");
			await page.waitForFunction("c.connectionState === 'connected'");
		}
	});
}, 20_000);
