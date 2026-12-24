import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";
import { compiledAppStyles } from "../../__tests__/compiledAppStyles";

const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import App from ${JSON.stringify(new URL("../../App.tsx", import.meta.url).pathname)};
const site = "https://example.com/";
const counters = { pagesScanned: 0, successCount: 0, failureCount: 0, skippedCount: 0,
	linksFound: 0, mediaFiles: 0, totalDataKb: 0 };
const queue = { activeRequests: 1, queueLength: 1, elapsedTime: 1, pagesPerSecond: 1 };
// Drawing a result in the map or the inspector reads its outcome.
window.drawn = 0;
const counted = (result) => new Proxy(result, {
	get(target, key) { if (key === "outcome") window.drawn++; return target[key]; },
});
window.emit = (type, payload) => window.handlers.onEvent({
	type, payload, crawlId: window.run.id,
	sequence: ++window.run.eventSequence, timestamp: "2026-01-01T00:00:00.000Z",
});
window.log = (message) => emit("crawl.log", { message, level: "info" });
window.progress = (result) => {
	if (result) counters.pagesScanned = ++counters.successCount;
	emit("crawl.progress", { counters: { ...counters }, queue: { ...queue, elapsedTime: ++queue.elapsedTime },
		stopReason: null, ...(result ? { result: counted(result) } : {}) });
};
// A saved page arrives as two events, exactly as the server sends them.
window.save = (path, parent, depth) => {
	const url = site + path;
	emit("crawl.page", { id: counters.successCount + 1, url, title: url, domain: "example.com",
		contentType: "text/html", details: {}, pageCount: counters.successCount + 1 });
	progress({ url, parentUrl: parent === null ? null : site + parent, depth, outcome: "success",
		statusCode: 200, redirectUrl: null, responseMs: 1, effectiveUrl: url, reason: null,
		retries: 0, linksFound: 1 });
};
createRoot(document.getElementById("root")).render(React.createElement(App));
`;

const crawls = `
export async function listResumableCrawls() { return { ok: true, data: [] }; }
export async function createCrawl(id, options) {
	window.run = { id, options, target: options.target, status: "running", stopReason: null, eventSequence: 0,
		counters: { pagesScanned: 0, successCount: 0, failureCount: 0, skippedCount: 0,
			linksFound: 0, mediaFiles: 0, totalDataKb: 0 } };
	return { ok: true, data: structuredClone(run) };
}
export async function getCrawlRecoverySnapshot() {
	return { ok: true, data: { crawl: { ...structuredClone(run), eventSequence: 0 }, pages: [], results: [], pageCount: 0 } };
}
export function subscribeToCrawlEvents(id, handlers) { window.handlers = handlers; return { close() {} }; }
export function stopCrawl() {}
export function resumeCrawl() {}
export function deleteCrawl() {}
export function downloadCrawlExport() {}
`;

const pages = `
export async function getPageContent() { return { ok: true, data: { content: null, effectiveUrl: "https://example.com/" } }; }
`;

const nodeFor = (page: Page, path: string) =>
	page.getByRole("button", { name: `Inspect https://example.com/${path} · success`, exact: true });

/** Runs a live crawl of a home page and `children` pages below it. */
function withLiveMap(children: number, run: (page: Page) => Promise<void>) {
	return withBrowserProbe(
		{
			entry,
			resolveDir: new URL("../..", import.meta.url).pathname,
			replacements: [
				{ filter: /\/src\/api\/crawls\.ts$/, contents: crawls },
				{ filter: /\/src\/api\/pages\.ts$/, contents: pages },
			],
			ready: "!!document.querySelector('#target-url')",
		},
		async (page) => {
			await page.emulateMedia({ reducedMotion: "reduce" });
			await page.setViewportSize({ width: 1440, height: 900 });
			await page.addStyleTag({ content: compiledAppStyles });
			await page.locator("#target-url").fill("example.com");
			await page.getByRole("button", { name: /Quick launch/ }).click();
			await page.waitForFunction("!!window.handlers");
			await page.evaluate(
				`save("", null, 0); for (let i = 0; i < ${children}; i++) save("p" + i, "", 1)`,
			);
			await page.locator(".map-node").nth(children).waitFor();
			await run(page);
		},
	);
}

test("log lines and counters arriving during a crawl leave the map alone", async () => {
	await withLiveMap(30, async (page) => {
		const status = page.locator(".ticker");
		await page.evaluate("log('Before')");
		await status.getByText("Before").waitFor();
		await page.evaluate(
			"drawn = 0; for (let i = 0; i < 5; i++) { log('Line ' + i); progress(); } log('After')",
		);
		await status.getByText("After").waitFor();
		expect(await page.evaluate("drawn")).toBe(0);

		await page.evaluate("save('new', '', 1)");
		await nodeFor(page, "new").waitFor();
		expect(await page.evaluate<number>("drawn")).toBeGreaterThan(0);
	});
});

/** How much of the focused element the map shows, from 0 to 1. */
const focusedShare = (page: Page) =>
	page.evaluate(() => {
		const node = document.activeElement?.getBoundingClientRect();
		const view = document.querySelector(".map-viewport")?.getBoundingClientRect();
		if (!node || !view) throw new Error("Missing map");
		const width = Math.min(node.right, view.right) - Math.max(node.left, view.left);
		const height = Math.min(node.bottom, view.bottom) - Math.max(node.top, view.top);
		return (Math.max(0, width) * Math.max(0, height)) / (node.width * node.height);
	});

test("results arriving while another page is pinned keep the focused node in sight", async () => {
	await withLiveMap(30, async (page) => {
		await nodeFor(page, "").press("Enter");
		await nodeFor(page, "p29").focus();
		expect(await focusedShare(page)).toBeCloseTo(1, 1);

		// Another column moves the pinned page, and a full row pushes the focused node down.
		await page.evaluate("for (let i = 30; i < 60; i++) save('p' + i, '', 1)");
		await nodeFor(page, "p59").waitFor();
		expect(await nodeFor(page, "p29").evaluate((node) => node === document.activeElement)).toBe(
			true,
		);
		expect(await focusedShare(page)).toBeCloseTo(1, 1);
	});
});

test("a slow click selects the node under the pointer", async () => {
	await withLiveMap(30, async (page) => {
		await nodeFor(page, "").press("Enter");
		const node = nodeFor(page, "p24");
		await node.scrollIntoViewIfNeeded();
		await node.click({ delay: 100 });
		expect(await node.getAttribute("aria-pressed")).toBe("true");
	});
});

test("a zoom button at its limit keeps the focus and looks and acts disabled", async () => {
	await withLiveMap(1, async (page) => {
		const zoomIn = page.getByRole("button", { name: "Zoom in" });
		const zoomOut = page.getByRole("button", { name: "Zoom out" });
		const world = page.locator(".map-world");
		const look = (button: typeof zoomIn) =>
			button.evaluate((element) => {
				const { opacity, cursor } = getComputedStyle(element);
				return { opacity, cursor };
			});
		await zoomIn.focus();
		for (let presses = 0; presses < 12; presses++) await page.keyboard.press("Enter");
		expect(await zoomIn.evaluate((button) => button === document.activeElement)).toBe(true);
		expect(await zoomIn.isDisabled()).toBe(true);
		expect(await look(zoomIn)).toEqual({ opacity: "0.55", cursor: "not-allowed" });
		expect(await look(zoomOut)).toEqual({ opacity: "1", cursor: "pointer" });
		expect(await world.evaluate((element) => element.style.fontSize)).toBe("32px");

		await page.getByRole("button", { name: "Fit discovery map" }).click();
		await zoomOut.focus();
		for (let presses = 0; presses < 12; presses++) await page.keyboard.press("Enter");
		expect(await zoomOut.evaluate((button) => button === document.activeElement)).toBe(true);
		expect(await zoomOut.isDisabled()).toBe(true);
		expect(await zoomIn.isDisabled()).toBe(false);
		expect(await world.evaluate((element) => element.style.fontSize)).toBe("8px");
	});
});
