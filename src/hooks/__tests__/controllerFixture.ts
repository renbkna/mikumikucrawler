import { expect } from "bun:test";
import type { Page } from "playwright";
import { type SiteRoutes, startScenario } from "../../../server/__tests__/crawlFixture.js";
import { silentLogger } from "../../../server/__tests__/runtimeFixture.js";
import { createApp } from "../../../server/app.js";
import { createServerListenOptions } from "../../../server/config/listen.js";
import { createListenerTransport } from "../../../server/config/rateLimit.js";
import { createStartupGate } from "../../../server/startupGate.js";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

/**
 * Mounts the controller hook alone: `c` is its latest value, `toasts` what it announced and
 * `shown` each phase and connection that reached the screen.
 */
const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { useCrawlController } from ${JSON.stringify(new URL("../useCrawlController.ts", import.meta.url).pathname)};
window.toasts = [];
window.shown = [];
const addToast = (type, message) => window.toasts.push({ type, message });
function Probe() {
	const { runPhase, connectionState } = window.c = useCrawlController({ addToast });
	React.useLayoutEffect(() => void window.shown.push([runPhase, connectionState]), [runPhase, connectionState]);
	return null;
}
window.root = createRoot(document.getElementById("root"));
window.root.render(React.createElement(Probe));
`;

/** What the replaced API modules record and what a test makes them do. */
const fakeServer = `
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
`;

const network = `
import {aboutCrawl} from "./missingCrawls";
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
export const getCrawlRecoverySnapshot = (id, signal) => aboutCrawl(id, readSnapshot(signal));
async function readSnapshot(signal) {
  const call = {signal};
  window.snapshotCalls.push(call);
 if(window.offline||window.failSnapshot)return {ok:false,error:"snapshot unavailable"};
  if(!window.run)return {ok:false,status:404,error:"Crawl not found"};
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
  if(window.resumeFailure)return aboutCrawl(id, Promise.resolve(window.resumeFailure));
  if(window.loseResume)return {ok:false,error:"resume response lost"};
  window.run.status = 'running';
  return getCrawlRecoverySnapshot(id, signal);
}
function storedSnapshot(){
 return {crawl:structuredClone(window.run),pages:window.finalPages??[],results:window.finalResults??[],pageCount:window.savedPages,dynamicRendering:window.run.options.dynamic};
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

/** Runs the controller with its API modules replaced, for answers a real server cannot be made to give. */
export async function withController(run: (page: Page) => Promise<void>): Promise<void> {
	await withBrowserProbe(
		{
			entry: fakeServer + entry,
			resolveDir: import.meta.dir,
			// Replace the API modules regardless of which hook requests the capability.
			replacements: [{ filter: /\/src\/api\/(crawls|search)\.ts$/, contents: network }],
			ready: "!!window.c",
		},
		run,
	);
}

export async function startExample(page: Page) {
	await page.evaluate("c.setCrawlOptions({ target: 'https://example.com/' })");
	await page.waitForFunction("c.target === 'https://example.com/'");
	expect(await page.evaluate("c.startCrawl()")).toBe("started");
	await page.evaluate("handlers.onOpen()");
	await page.waitForFunction(
		"c.runPhase==='running' && c.connectionState==='connected' && snapshotCalls.length===1",
	);
}

export async function pauseExample(page: Page) {
	await startExample(page);
	await page.evaluate(
		"run.status='paused';emit('crawl.paused',{counters:run.counters,stopReason:null})",
	);
	await page.waitForFunction(
		"c.runPhase==='paused' && c.resumableSessions.length===1 && !c.resumableSessionsLoading",
	);
}

export type Scenario = ReturnType<typeof startScenario>;

/** Runs the controller with its own API client against the real application, which crawls `routes`. */
export async function withServedController(
	routes: SiteRoutes,
	run: (page: Page, scenario: Scenario) => Promise<void>,
): Promise<void> {
	await using scenario = startScenario(routes);
	const { listener, open } = createStartupGate();
	const app = createApp({
		logger: silentLogger,
		storage: scenario.storage,
		eventStream: scenario.eventStream,
		crawlManager: scenario.manager,
		transport: createListenerTransport(() => listener.server ?? undefined),
	});
	await app.modules;
	open(app);
	listener.listen(createServerListenOptions(0, true));
	try {
		await withBrowserProbe(
			{
				entry,
				resolveDir: import.meta.dir,
				origin: `http://127.0.0.1:${listener.server?.port}`,
				ready: "window.c && !c.resumableSessionsLoading",
			},
			(page) => run(page, scenario),
		);
	} finally {
		await listener.stop(true);
	}
}
