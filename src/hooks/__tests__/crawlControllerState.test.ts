import { expect, test } from "bun:test";
import {
	canStartCommand,
	createInitialCrawlControllerState,
	getCrawlCommandAvailability,
} from "../crawlControllerState";

test("the initial form and saved panel match the documented first launch", () => {
	const state = createInitialCrawlControllerState();
	expect(state.crawlOptions).toEqual({
		target: "",
		followExternalLinks: true,
		crawlDepth: 2,
		crawlDelay: 1000,
		maxPages: 50,
		maxPagesPerDomain: 0,
		maxConcurrentRequests: 5,
		retryLimit: 3,
		dynamic: true,
		respectRobots: true,
		contentOnly: false,
		countMedia: false,
	});
	expect(state.resumableSessions).toEqual({ items: [], isLoading: false, error: null });
	expect(state.stats).toEqual({
		pagesScanned: 0,
		successCount: 0,
		failureCount: 0,
		skippedCount: 0,
		linksFound: 0,
		mediaFiles: 0,
		totalDataKb: 0,
	});
});

test.each([
	["idle", true, false, false],
	["starting", false, true, true],
	["running", false, true, true],
	["pausing", false, false, true],
	["stopping", false, false, false],
	["paused", true, false, false],
	["interrupted", true, false, false],
	["completed", true, false, false],
	["stopped", true, false, false],
	["failed", true, false, false],
] as const)("available controls during %s", (runPhase, canStart, canPause, canForceStop) => {
	const state = { runPhase, pendingCommand: null };
	expect(getCrawlCommandAvailability(state)).toEqual({
		canStart,
		canPause,
		canForceStop,
		isCrawling: !canStart,
	});
	expect(canStartCommand(state, "resume")).toBe(canStart);
});
