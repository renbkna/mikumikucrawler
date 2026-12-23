import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

// Mount real React effects; only the controller's network boundary is replaced.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {useCrawlController} from ${JSON.stringify(new URL("../useCrawlController.ts", import.meta.url).pathname)};
window.toasts = [];
const addToast = (type, message) => window.toasts.push({type, message});
window.calls = [];
window.savedPages = 0;
window.hold = false;
window.snapshotCalls = [];
window.listCalls = [];
window.holdSnapshot = false;
window.emit = (type, payload) => window.handlers.onEvent({
  type, payload, crawlId: window.c.activeCrawlId,
  sequence: ++window.run.eventSequence, timestamp: new Date().toISOString()
});
window.savePage = () => {
  const id = ++window.savedPages;
  window.emit('crawl.page', {id, url: 'https://example.com/' + id,
    title: 'needle', domain: 'example.com', details: {}, pageCount: id});
};
function Probe() {
  window.c = useCrawlController({addToast});
  return null;
}
window.root = createRoot(document.getElementById('root'));
window.root.render(React.createElement(Probe));
`;

const network = `
// Like the real module, a lost request resolves to a failure without a status.
window.posts=[];
export async function createCrawl(id, options) {
 window.posts.push({id,options});
 if(window.offline)return {ok:false,error:"offline"};
  if(window.run?.id===id)return {ok:true,data:window.run};
 window.run = {id, options, target: options.target, status: 'running', eventSequence: 0,
    counters: {pagesScanned: 0, successCount: 0, failureCount: 0, skippedCount: 0,
      linksFound: 0, mediaFiles: 0, totalDataKb: 0}};
  if(window.loseCreate)return {ok:false,error:"create response lost"};
 return {ok: true, data: window.run};
}
export async function getCrawlRecoverySnapshot(id, signal) {
  const call = {signal};
  window.snapshotCalls.push(call);
 if(window.offline||window.failSnapshot)return {ok:false,error:"snapshot unavailable"};
  if(!window.run)return {ok:false,status:404,error:"not found"};
 const snapshot = storedSnapshot();
  if (window.holdSnapshot) await new Promise(resolve => {call.release = resolve;});
  return {ok: true, data: snapshot};
}
export async function listResumableCrawls(signal) {
  const call = {signal};
  window.listCalls.push(call);
  const data = window.savedList ?? (window.run?.status==="paused" ? [structuredClone(run)] : []);
  if (window.holdList) await new Promise(resolve => {call.release = resolve;});
  return {ok: true, data};
}
export function subscribeToCrawlEvents(id, handlers) {window.handlers = handlers; return {close() {handlers.closed=true;}};}
export async function deleteCrawl() {
 if(window.afterDelete)window.savedList=window.afterDelete;
 return {ok: true};
}
export function downloadCrawlExport() {throw new Error('Unexpected export');}
export async function resumeCrawl(id, signal) {
  if(window.resumeFailure)return window.resumeFailure;
  if(window.loseResume)return {ok:false,error:"resume response lost"};
  window.run.status = 'running';
  return getCrawlRecoverySnapshot(id, signal);
}
function storedSnapshot(){
 return {crawl:structuredClone(window.run),pages:window.finalPages??[],results:window.finalResults??[],pageCount:window.savedPages};
}
export async function stopCrawl(id, mode, signal) {
  if (!window.failStop && !window.finalPages) throw new Error('Unexpected stop');
  window.run.status = mode === 'force' ? 'stopped' : 'paused';
  window.run.eventSequence += 1;
  if(window.failStop)return {ok:false,error:'Stop response lost'}; return {ok:true,data:storedSnapshot()};
}
export async function searchStoredPages(id, query, signal) {
  const count = query === 'needle' ? window.savedPages : 0;
  const result = {ok: true, data: {count, results: Array.from({length: count}, (_, i) => ({
    id: i + 1, url: 'https://example.com/' + (i + 1), title: 'needle', description: '',
    domain: 'example.com', snippet: 'needle'
  }))}};
  const call = {signal, query};
  window.calls.push(call);
  // Deliberately allow late responses after abort to exercise the consumer's identity guard.
  if (window.hold) await new Promise(resolve => {call.release = resolve;});
  return result;
}
`;

async function withController(run: (page: Page) => Promise<void>): Promise<void> {
	await withBrowserProbe(
		{
			entry,
			resolveDir: new URL("..", import.meta.url).pathname,
			// Replace the API modules regardless of which hook requests the capability.
			replacements: [{ filter: /\/src\/api\/(crawls|search)\.ts$/, contents: network }],
			ready: "!!window.c",
		},
		run,
	);
}

async function startExample(page: Page) {
	await page.evaluate("c.handleTargetChange('https://example.com/')");
	await page.waitForFunction("c.target === 'https://example.com/'");
	expect(await page.evaluate("c.startCrawl()")).toBe("started");
	await page.waitForFunction(
		"!!c.activeCrawlId && c.runPhase==='running' && !!window.handlers && snapshotCalls.length === 1",
	);
}

async function pauseExample(page: Page) {
	await startExample(page);
	await page.evaluate(
		"run.status='paused';emit('crawl.paused',{counters:run.counters,stopReason:null})",
	);
	await page.waitForFunction(
		"c.runPhase==='paused' && c.resumableSessions.length===1 && !c.resumableSessionsLoading",
	);
}

test.each([
	[404, 0],
	[409, 0],
	[422, 1],
	[503, 1],
	[507, 1],
] as const)(
	"HTTP %i on resume preserves the selection and only removes stale sessions",
	async (status, remaining) => {
		await withController(async (page) => {
			await startExample(page);
			await page.evaluate(
				"window.original=run.id;run.status='completed';emit('crawl.completed',{counters:run.counters})",
			);
			await page.waitForFunction("c.runPhase==='completed'");
			await page.evaluate(`
				window.savedList=[{...run,id:'other',status:'paused'}];
				window.resumeFailure={ok:false,status:${status},error:'Resume rejected'};
				window.run=${status}===404 ? null : {...savedList[0],status:${status}===409?'completed':'paused'};
				c.refreshResumableSessions()`);
			await page.waitForFunction("c.resumableSessions.length===1");
			expect(await page.evaluate("c.resumeCrawl('other')")).toBe(false);
			await page.waitForFunction(
				"c.resumableSessionsError==='Resume rejected' && !c.isSavedMutationPending",
			);
			expect(
				await page.evaluate(
					"[c.activeCrawlId===original,c.resumableSessions.length,snapshotCalls.length]",
				),
			).toEqual([true, remaining, 1]);
		});
	},
);

test.each(["running", "completed"] as const)(
	"a resume conflict refreshes the selected %s crawl in place",
	async (status) => {
		await withController(async (page) => {
			await pauseExample(page);
			await page.evaluate("window.oldStream=handlers;c.setSearchQuery('needle')");
			expect(
				await page.evaluate(
					`window.resumeFailure={ok:false,status:409,error:'Resume rejected'};run.status='${status}';run.eventSequence++;c.resumeCrawl(run.id)`,
				),
			).toBe(false);
			await page.waitForFunction(`c.runPhase==='${status}' && !c.isSavedMutationPending`);
			expect(
				await page.evaluate(
					"[c.searchQuery,c.resumableSessionsError,handlers!==oldStream,c.resumableSessions.length]",
				),
			).toEqual(["needle", "Resume rejected", status === "running", 0]);
		});
	},
);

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

test("deletion refills the bounded saved list from the next stored crawl", async () => {
	await withController(async (page) => {
		await page.evaluate(
			"window.savedList=Array.from({length:25},(_,id)=>({id:String(id)}));window.afterDelete=[...savedList.slice(1),{id:'25'}];c.refreshResumableSessions()",
		);
		await page.waitForFunction("c.resumableSessions.length===25");
		expect(await page.evaluate("c.deleteResumableSession('0')")).toBe(true);
		await page.waitForFunction(
			"!c.isSavedMutationPending && !c.resumableSessionsLoading && c.resumableSessions[0].id==='1'",
		);
		expect(await page.evaluate("c.resumableSessions.map(s=>s.id)")).toEqual(
			Array.from({ length: 25 }, (_, i) => String(i + 1)),
		);
	});
});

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
		expect(await page.evaluate("holdSnapshot=false; snapshotCalls[2].release(); resumed")).toBe(
			true,
		);
		await page.waitForFunction("c.runPhase==='running'");
	});
}, 20_000);

test("mounted search follows durable revisions and isolates superseded requests", async () => {
	await withController(async (page) => {
		await startExample(page);
		// Refreshes are two seconds apart. Skip that wait instead of sitting through it.
		await page.clock.install();
		const passInterval = () => page.clock.fastForward(2_000);
		await page.evaluate("c.setSearchQuery('needle')");
		await page.waitForFunction("calls.length === 1 && !c.isSearchingPages");
		expect(await page.evaluate<number>("c.searchResultCount")).toBe(0);

		await page.evaluate("savePage()");
		await passInterval();
		await page.waitForFunction("c.searchResultCount === 1 && !c.isSearchingPages");

		// Recovery can discover durable pages for which no live page event arrived.
		await page.evaluate("savedPages = 2; handlers.onError()");
		await passInterval();
		await page.waitForFunction(
			"c.storedPageCount === 2 && c.searchResultCount === 2 && !c.isSearchingPages",
		);

		// A burst during a slow request queues a refresh without starving that request.
		await page.evaluate("hold = true; savePage()");
		await passInterval();
		await page.waitForFunction("!!calls.at(-1).release");
		const beforeBurst = await page.evaluate<number>("calls.length");
		await page.evaluate("window.pending = calls.at(-1); savePage(); savePage()");
		await page.waitForFunction("c.storedPageCount === 5");
		expect(await page.evaluate<boolean>("pending.signal.aborted")).toBe(false);
		await passInterval();
		await page.evaluate("hold = false; pending.release()");
		await page.waitForFunction("c.searchResultCount === 5 && !c.isSearchingPages");
		expect(await page.evaluate<number>("calls.length")).toBe(beforeBurst + 1);

		// A terminal delivery gap still finishes recovery after closing its stream.
		await page.evaluate("holdSnapshot = true; handlers.onInvalidEvent()");
		await page.waitForFunction("!!snapshotCalls.at(-1).release");
		await page.evaluate(
			"window.finalRecovery = snapshotCalls.at(-1); window.beforeCompletion = calls.length; savedPages = 6; run.eventSequence += 1; emit('crawl.completed', {counters: run.counters})",
		);
		expect(await page.evaluate<boolean>("finalRecovery.signal.aborted")).toBe(false);
		await passInterval();
		// The phase alone invalidates search before recovery changes the stored count.
		await page.waitForFunction(
			"c.runPhase === 'completed' && c.storedPageCount === 5 && calls.length > beforeCompletion && !c.isSearchingPages",
		);
		await page.evaluate("holdSnapshot = false; finalRecovery.release()");
		await passInterval();
		await page.waitForFunction(
			"c.runPhase === 'completed' && c.storedPageCount === 6 && c.searchResultCount === 6 && calls.length > beforeCompletion && !c.isSearchingPages",
		);

		await page.evaluate("hold = true; c.setSearchQuery('missing')");
		await page.waitForFunction("calls.at(-1).query === 'missing' && !!calls.at(-1).release");
		await page.evaluate("window.obsolete = calls.at(-1); hold = false; c.setSearchQuery('needle')");
		await page.waitForFunction("c.searchResultCount === 6 && !c.isSearchingPages");
		expect(await page.evaluate<boolean>("obsolete.signal.aborted")).toBe(true);
		await page.evaluate("obsolete.release()");
		// Let promise handlers and React paint before checking that the late result was ignored.
		await page.evaluate(
			"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
		);
		expect(await page.evaluate<number>("c.searchResultCount")).toBe(6);

		await page.evaluate("hold = true; c.setSearchQuery('unmount')");
		await page.waitForFunction("calls.at(-1).query === 'unmount' && !!calls.at(-1).release");
		await page.evaluate("root.unmount()");
		expect(await page.evaluate<boolean>("calls.at(-1).signal.aborted")).toBe(true);
		await page.evaluate("calls.at(-1).release()");
	});
}, 20_000);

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

test("saved-crawl refreshes coalesce and abort on unmount", async () => {
	await withController(async (page) => {
		await page.waitForFunction("listCalls.length===1 && !c.resumableSessionsLoading");
		await page.evaluate("window.holdList=true;window.done=c.refreshResumableSessions();void 0");
		await page.waitForFunction("!!listCalls[1]?.release");
		await page.evaluate("c.refreshResumableSessions();c.refreshResumableSessions();void 0");
		expect(await page.evaluate("listCalls.length")).toBe(2);
		await page.evaluate("holdList=false;listCalls[1].release();done");
		await page.waitForFunction("listCalls.length===3 && !c.resumableSessionsLoading");
		await page.evaluate("holdList=true;window.last=c.refreshResumableSessions();void 0");
		await page.waitForFunction("!!listCalls[3]?.release");
		await page.evaluate("root.unmount()");
		expect(await page.evaluate("listCalls[3].signal.aborted")).toBe(true);
		await page.evaluate("listCalls[3].release();last");
		expect(await page.evaluate("listCalls.length")).toBe(4);
	});
});

test("resume cancels a stale list refresh", async () => {
	await withController(async (page) => {
		await pauseExample(page);
		await page.evaluate("window.holdList=true;window.done=c.refreshResumableSessions();void 0");
		await page.waitForFunction("!!listCalls.at(-1).release");
		expect(await page.evaluate("c.resumeCrawl(run.id)")).toBe(true);
		expect(await page.evaluate("listCalls.at(-1).signal.aborted")).toBe(true);
		await page.evaluate("holdList=false;listCalls.at(-1).release();done");
		await page.waitForFunction("c.runPhase==='running'");
		expect(await page.evaluate("c.resumableSessions")).toEqual([]);
	});
});

test("retrying a lost create hydrates an already completed run", async () => {
	await withController(async (page) => {
		await page.evaluate(
			"window.loseCreate=true;window.failSnapshot=true;c.handleTargetChange('https://example.com/')",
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
test("failed terminal gap recovery retries after the stream closes", async () => {
	await withController(async (page) => {
		await startExample(page);
		await page.evaluate(
			"window.failSnapshot=true;run.status='completed';run.eventSequence++;savedPages=1;emit('crawl.completed',{counters:run.counters})",
		);
		await page.waitForFunction("c.runPhase==='completed' && snapshotCalls.length===2");
		await page.evaluate("window.failSnapshot=false");
		await page.waitForFunction("c.storedPageCount===1", undefined, { timeout: 8500 });
	});
}, 15000);

test.each([true, false])(
	"edits never replay the previous POST after a lost launch (accepted %s)",
	async (accepted) => {
		await withController(async (page) => {
			await page.evaluate((accepted) => {
				Object.assign(window, { offline: !accepted, loseCreate: accepted, failSnapshot: true });
			}, accepted);
			await page.evaluate("c.handleTargetChange('https://first.example/')");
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
