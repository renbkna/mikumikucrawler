import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

// The real hook in React. Only the search request and the clock are replaced.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {useStoredPageSearch} from ${JSON.stringify(new URL("../useStoredPageSearch.ts", import.meta.url).pathname)};
window.searches = [];
window.answer = null;
function Probe() {
  const [input, setInput] = React.useState({crawlId: 'run', query: '', storedPageCount: 0, runPhase: 'running'});
  window.input = input;
  window.change = (next) => flushSync(() => setInput((current) => ({...current, ...next})));
  window.search = useStoredPageSearch(input);
  return null;
}
createRoot(document.getElementById('root')).render(React.createElement(Probe));
`;
const network = `export async function searchStoredPages(id, query) {
  window.searches.push({query, at: performance.now()});
  const count = window.input.storedPageCount;
  return window.answer ?? {ok: true, data: {count, results: Array.from({length: count}, (_, index) => ({id: index + 1}))}};
}`;

async function withSearch(run: (page: Page) => Promise<void>) {
	await withBrowserProbe(
		{
			entry,
			resolveDir: new URL("..", import.meta.url).pathname,
			replacements: [{ filter: /\/src\/api\/search\.ts$/, contents: network }],
			ready: "!!window.search",
		},
		async (page) => {
			await page.clock.install();
			// From here on, time passes only when a test says so.
			await page.clock.pauseAt(Date.now() + 1000);
			await run(page);
		},
	);
}

/** Lets `ms` pass and the requests of that time answer. */
async function pass(page: Page, ms: number) {
	await page.clock.runFor(ms);
	await page.evaluate("Promise.resolve().then(() => {}).then(() => {}).then(() => {})");
}
const searches = (page: Page) => page.evaluate<number>("searches.length");

test("a search left open during a fast crawl stays current with one request every two seconds", async () => {
	await withSearch(async (page) => {
		await page.evaluate("change({query: 'needle'})");
		// 200 pages at 2.5 pages a second.
		for (let saved = 1; saved <= 200; saved++) {
			await page.evaluate(`change({storedPageCount: ${saved}})`);
			await pass(page, 400);
			if (saved === 100) expect(await page.evaluate<number>("search.count")).toBeGreaterThan(90);
		}
		expect(await searches(page)).toBeGreaterThan(35);
		expect(await searches(page)).toBeLessThanOrEqual(41);

		await page.evaluate("change({storedPageCount: 201, runPhase: 'completed'})");
		await pass(page, 2000);
		expect(await page.evaluate("[search.count, search.isLoading]")).toEqual([201, false]);
		const settled = await searches(page);
		await pass(page, 60_000);
		expect(await searches(page)).toBe(settled);
	});
});

test("typing is searched after a short pause, however recent the last refresh", async () => {
	await withSearch(async (page) => {
		await page.evaluate("change({query: 'need', storedPageCount: 1})");
		await pass(page, 200);
		await page.evaluate("change({query: 'needl'})");
		await pass(page, 100);
		await page.evaluate("change({query: 'needle'})");
		await pass(page, 199);
		expect(await page.evaluate("searches.map(({query}) => query)")).toEqual(["need"]);
		await pass(page, 1);
		expect(await page.evaluate("searches.map(({query}) => query)")).toEqual(["need", "needle"]);
	});
});

test("a refused refresh keeps the results of the same search and the next one replaces them", async () => {
	await withSearch(async (page) => {
		await page.evaluate("change({query: 'needle', storedPageCount: 1})");
		await pass(page, 200);
		await page.evaluate("answer = {ok: false, status: 429, error: 'Too many requests'}");
		await page.evaluate("change({storedPageCount: 2})");
		await pass(page, 2000);
		expect(await page.evaluate("[search.count, search.results.length, search.error]")).toEqual([
			1,
			1,
			"Too many requests",
		]);

		await page.evaluate("answer = null");
		await page.evaluate("change({storedPageCount: 3})");
		await pass(page, 2000);
		expect(await page.evaluate("[search.count, search.results.length, search.error]")).toEqual([
			3,
			3,
			null,
		]);

		await page.evaluate("answer = {ok: false, status: 429, error: 'Too many requests'}");
		await page.evaluate("change({query: 'other'})");
		await pass(page, 200);
		expect(await page.evaluate("[search.count, search.error]")).toEqual([0, "Too many requests"]);
	});
});
