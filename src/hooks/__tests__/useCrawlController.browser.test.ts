import { expect, test } from "bun:test";
import { startExample, withController } from "./controllerFixture.js";

test("mounted search follows durable revisions and isolates superseded requests", async () => {
	await withController(async (page) => {
		await startExample(page);
		// Typing pauses for 200 ms and refreshes are two seconds apart. The clock skips both.
		await page.clock.install();
		const passInterval = () => page.clock.fastForward(2_000);
		await page.evaluate("c.setSearchQuery('needle')");
		await passInterval();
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
		await passInterval();
		expect(await page.evaluate<boolean>("pending.signal.aborted")).toBe(false);
		await page.evaluate("hold = false; pending.release()");
		await passInterval();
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
		await passInterval();
		await page.waitForFunction("calls.at(-1).query === 'missing' && !!calls.at(-1).release");
		await page.evaluate("window.obsolete = calls.at(-1); hold = false; c.setSearchQuery('needle')");
		await passInterval();
		await page.waitForFunction("c.searchResultCount === 6 && !c.isSearchingPages");
		expect(await page.evaluate<boolean>("obsolete.signal.aborted")).toBe(true);
		await page.evaluate("obsolete.release()");
		// Let promise handlers and React paint before checking that the late result was ignored.
		await passInterval();
		expect(await page.evaluate<number>("c.searchResultCount")).toBe(6);

		await page.evaluate("hold = true; c.setSearchQuery('unmount')");
		await passInterval();
		await page.waitForFunction("calls.at(-1).query === 'unmount' && !!calls.at(-1).release");
		await page.evaluate("root.unmount()");
		expect(await page.evaluate<boolean>("calls.at(-1).signal.aborted")).toBe(true);
		await page.evaluate("calls.at(-1).release()");
	});
}, 20_000);

test("a command that throws says why and releases the controls", async () => {
	await withController(async (page) => {
		await page.evaluate(
			"crypto.randomUUID = () => {throw new Error('No randomness')}; c.setCrawlOptions({ target: 'https://example.com/' })",
		);
		await page.waitForFunction("c.target === 'https://example.com/'");
		expect(await page.evaluate("c.startCrawl()")).toBe("failed");
		await page.waitForFunction("c.canStart");
		expect(await page.evaluate("toasts")).toEqual([{ type: "error", message: "No randomness" }]);
	});
});
