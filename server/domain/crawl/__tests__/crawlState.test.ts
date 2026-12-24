import { describe, expect, test, vi } from "bun:test";
import type { CrawlOptions } from "../../../../shared/contracts/index.js";
import { createCrawlOptionsFixture } from "../../../__tests__/runtimeFixture.js";
import { CrawlState, type StopRequest } from "../CrawlState.js";
import {
	deriveTerminalCounters,
	type TerminalCounterEffects,
	type TerminalOutcome,
} from "../completion.js";
import { HostSchedule } from "../HostSchedule.js";

/**
 * CONTRACT: CrawlState
 *
 * Tracks crawl progress with these invariants:
 *   - counter identity: pagesScanned = successCount + failureCount + skippedCount
 *   - circuit breaker: auto-stop after 20 consecutive failures
 *   - terminal identity: a URL can enter terminal state exactly once
 *   - domain budget: maxPagesPerDomain=0 means unlimited
 */

function makeOptions(overrides: Partial<CrawlOptions> = {}): CrawlOptions {
	return createCrawlOptionsFixture({
		target: "https://example.com",
		crawlDepth: 2,
		maxPages: 10,
		...overrides,
	});
}

function makeCounters(successCount = 0, failureCount = 0, skippedCount = 0) {
	return {
		pagesScanned: successCount + failureCount + skippedCount,
		successCount,
		failureCount,
		skippedCount,
		linksFound: 0,
		mediaFiles: 0,
		totalDataKb: 0,
	};
}

// Model the durable commit input; assertions below independently specify its observable effects.
function complete(
	state: CrawlState,
	url: string,
	outcome: TerminalOutcome,
	effects: TerminalCounterEffects = {},
	chargedDomain: string | null = new URL(url).hostname,
) {
	if (state.canAdmit(url, new URL(url).hostname)) {
		state.recordAdmission(url, new URL(url).hostname);
	}
	state.applyCommittedTerminal({
		url,
		outcome,
		counters: deriveTerminalCounters(state.snapshotCounters(), outcome, effects),
		chargedDomain,
	});
}

/** Sends one request of an admitted page, or tells why it cannot leave. */
function dispatch(
	state: CrawlState,
	url: string,
	host: string,
	now = 0,
	hosts = new HostSchedule(0),
) {
	using request = hosts.enter(host);
	return state.tryDispatch(url, request, now);
}

describe("CrawlState", () => {
	describe("invariant: counter identity", () => {
		test("counter inputs and progress observations cannot mutate the owned aggregate", () => {
			const initial = makeCounters();
			const state = new CrawlState(makeOptions(), { initialCounters: initial });
			initial.pagesScanned = 100;
			expect(state.remainingAdmissionCapacity()).toBe(10);
			const progress = state.buildProgress({ activeRequests: 0, queueLength: 0 });
			progress.counters.failureCount = 100;
			const snapshot = state.snapshotCounters();
			snapshot.successCount = 100;
			expect(state.snapshotCounters()).toEqual(makeCounters());
			complete(state, "https://example.com/done", "success");
			expect(initial.successCount).toBe(0);
			expect(progress.counters.successCount).toBe(0);
			expect(state.snapshotCounters()).toEqual(makeCounters(1));
		});

		test("pagesScanned always equals success + failure + skipped", () => {
			const state = new CrawlState(makeOptions());

			complete(state, "https://a.example/1", "success");
			complete(state, "https://a.example/2", "failure");
			complete(state, "https://a.example/3", "skip");
			complete(state, "https://a.example/4", "success", {
				dataBytes: 10 * 1024,
				mediaFiles: 2,
				discoveredLinks: 3,
			});

			const c = state.snapshotCounters();
			expect(c.pagesScanned).toBe(c.successCount + c.failureCount + c.skippedCount);
			expect(c.pagesScanned).toBe(4);
			expect(c.successCount).toBe(2);
			expect(c.failureCount).toBe(1);
			expect(c.skippedCount).toBe(1);
			expect(c.totalDataKb).toBe(10);
			expect(c.mediaFiles).toBe(2);
			expect(c.linksFound).toBe(3);
			expect(state.canAdmit("https://a.example/1", "a.example")).toBe(false);
		});
	});

	describe("invariant: terminal identity", () => {
		test("completion rejects a duplicate URL without changing counters", () => {
			const state = new CrawlState(makeOptions());

			complete(state, "https://a.example/1", "success");
			expect(() => complete(state, "https://a.example/1", "success")).toThrow(
				"Cannot complete already-terminal URL: https://a.example/1",
			);

			expect(state.snapshotCounters().pagesScanned).toBe(1);
			expect(state.snapshotCounters().successCount).toBe(1);
		});

		test("restoreTerminals rejects duplicate input before restoring any record", () => {
			const state = new CrawlState(makeOptions());

			expect(() =>
				state.restoreTerminals([
					{ url: "https://a.example/1", outcome: "success", chargedDomain: "a.example" },
					{ url: "https://a.example/1", outcome: "failure", chargedDomain: "a.example" },
				]),
			).toThrow("Cannot restore duplicate terminal URL: https://a.example/1");
			expect(state.canAdmit("https://a.example/1", "a.example")).toBe(true);
		});

		test("restoreTerminals rejects invalid persisted identity before restoring any record", () => {
			const state = new CrawlState(makeOptions());

			expect(() =>
				state.restoreTerminals([
					{ url: "https://a.example/valid", outcome: "success", chargedDomain: "a.example" },
					{ url: "not a URL", outcome: "failure", chargedDomain: "example.com" },
				]),
			).toThrow("Cannot restore invalid terminal URL: not a URL");
			expect(state.canAdmit("https://a.example/valid", "a.example")).toBe(true);
		});
	});

	describe("invariant: circuit breaker", () => {
		test("trips after 20 consecutive failures", () => {
			const state = new CrawlState(makeOptions({ maxPages: 100 }));

			for (let i = 0; i < 19; i++) {
				complete(state, `https://a.example/fail-${i}`, "failure");
			}
			expect(state.stop).toBeNull();

			complete(state, "https://a.example/fail-19", "failure");
			expect(state.stop).toEqual({
				intent: "policy",
				reason: "Circuit breaker tripped after 20 consecutive failures",
			});
		});

		test("a success resets the consecutive failure count", () => {
			const state = new CrawlState(makeOptions({ maxPages: 100 }));

			for (let i = 0; i < 19; i++) {
				complete(state, `https://a.example/fail-${i}`, "failure");
			}
			// Success resets the counter
			complete(state, "https://a.example/ok", "success");

			// 19 more failures should not trip the breaker (counter reset to 0)
			for (let i = 0; i < 19; i++) {
				complete(state, `https://a.example/fail-b-${i}`, "failure");
			}
			expect(state.stop).toBeNull();
		});

		test("a skip resets the consecutive failure count", () => {
			const state = new CrawlState(makeOptions({ maxPages: 100 }));

			for (let i = 0; i < 19; i++) {
				complete(state, `https://a.example/fail-${i}`, "failure");
			}
			complete(state, "https://a.example/skipped", "skip");
			complete(state, "https://a.example/fail-after-skip", "failure");

			expect(state.stop).toBeNull();
		});

		test("failures from before a pause do not count towards the next stop", () => {
			const state = new CrawlState(makeOptions({ maxPages: 100 }), {
				initialCounters: makeCounters(0, 25),
			});
			state.restoreTerminals(
				Array.from({ length: 25 }, (_, index) => ({
					url: `https://a.example/restored-fail-${index}`,
					outcome: "failure" as const,
					chargedDomain: "a.example",
				})),
			);
			for (let i = 0; i < 19; i++) complete(state, `https://a.example/fail-${i}`, "failure");
			expect(state.stop).toBeNull();

			complete(state, "https://a.example/fail-19", "failure");
			expect(state.stop?.reason).toBe("Circuit breaker tripped after 20 consecutive failures");
		});
	});

	describe("restored admission policy", () => {
		test("rejects crawl-wide and domain overflow before exposing any restored admission", () => {
			const globalState = new CrawlState(makeOptions({ maxPages: 1 }));
			expect(() =>
				globalState.restoreQueueAdmissions([
					{ url: "https://a.example/1", domain: "a.example" },
					{ url: "https://b.example/2", domain: "b.example" },
				]),
			).toThrow("Restored queue exceeds the crawl page budget");
			expect(globalState.canAdmit("https://a.example/1", "a.example")).toBe(true);

			const domainState = new CrawlState(makeOptions({ maxPages: 3, maxPagesPerDomain: 1 }));
			expect(() =>
				domainState.restoreQueueAdmissions([
					{ url: "https://a.example/1", domain: "a.example" },
					{ url: "https://a.example/2", domain: "a.example" },
				]),
			).toThrow("Restored queue exceeds the domain page budget");
			expect(domainState.canAdmit("https://a.example/1", "a.example")).toBe(true);
		});

		test("restoration rejects mismatched outcomes before charging budgets", () => {
			const state = new CrawlState(makeOptions({ maxPages: 21, maxPagesPerDomain: 20 }), {
				initialCounters: makeCounters(0, 19, 1),
			});
			const failures = Array.from({ length: 20 }, (_, i) => ({
				url: `https://example.com/${i}`,
				outcome: "failure" as const,
				chargedDomain: "example.com",
			}));
			expect(() => state.restoreTerminals(failures)).toThrow("outcomes");
			expect(state.stop).toBeNull();
			expect(state.canAdmit("https://example.com/0", "example.com")).toBe(true);
			state.restoreTerminals([
				...failures.slice(0, 19),
				{ url: "https://example.com/19", outcome: "skip", chargedDomain: null },
			]);
			expect(state.remainingAdmissionCapacity()).toBe(1);
			expect(state.canAdmit("https://example.com/19", "example.com")).toBe(false);
		});

		test("restored terminal rows must exactly match the durable terminal counter", () => {
			const state = new CrawlState(makeOptions({ maxPages: 3 }), {
				initialCounters: {
					pagesScanned: 1,
					successCount: 1,
					failureCount: 0,
					skippedCount: 0,
					linksFound: 0,
					mediaFiles: 0,
					totalDataKb: 0,
				},
			});

			expect(() => state.restoreTerminals([])).toThrow(
				"Persisted terminal rows must match the durable terminal counter",
			);
		});
	});

	describe("committed completion ownership", () => {
		test("a commit settles an admitted URL once, with the counters it stored", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }));
			const url = "https://source.example/page";
			const commit = {
				url,
				outcome: "success" as const,
				counters: { ...makeCounters(1), linksFound: 7 },
				chargedDomain: "destination.example",
			};
			expect(() => state.applyCommittedTerminal(commit)).toThrow("Missing crawl admission");
			expect(state.snapshotCounters()).toEqual(makeCounters());
			state.recordAdmission(url, "source.example");
			expect(dispatch(state, url, "destination.example")).toEqual({ type: "left" });
			expect(state.canAdmit("https://source.example/other", "source.example")).toBe(false);
			expect(state.canAdmit("https://destination.example/other", "destination.example")).toBe(
				false,
			);
			state.applyCommittedTerminal(commit);
			expect(() => state.applyCommittedTerminal(commit)).toThrow("already-terminal");
			expect(state.snapshotCounters()).toEqual(commit.counters);
			expect(state.canAdmit("https://source.example/other", "source.example")).toBe(true);
			// Ending an old attempt cannot release the now-settled destination charge.
			state.releaseAttempt(url);
			expect(state.canAdmit("https://destination.example/other", "destination.example")).toBe(
				false,
			);
		});

		test("a commit beyond the domain budget leaves admissions and counters intact", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }));
			const url = "https://source.example/page";
			state.recordAdmission(url, "source.example");
			complete(state, "https://full.example/page", "success");
			expect(() =>
				state.applyCommittedTerminal({
					url,
					outcome: "success",
					counters: makeCounters(2),
					chargedDomain: "full.example",
				}),
			).toThrow("Cannot exceed the domain page budget for full.example");
			expect(state.snapshotCounters()).toEqual(makeCounters(1));
			expect(state.canAdmit("https://source.example/other", "source.example")).toBe(false);
			complete(state, url, "skip", {}, null);
			expect(state.canAdmit("https://source.example/other", "source.example")).toBe(true);
			expect(state.snapshotCounters()).toEqual(makeCounters(1, 0, 1));
		});
	});

	describe("domain budget", () => {
		test("waiting on a second hop keeps the last dispatched budget until transfer or timeout", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }));
			const url = "https://source.example/";
			state.recordAdmission(url, "source.example");
			const hosts = new HostSchedule(2000);
			hosts.enter("slow.example").tryLeave(0);
			expect(dispatch(state, url, "middle.example", 0, hosts)).toEqual({ type: "left" });
			expect(dispatch(state, url, "slow.example", 300, hosts)).toEqual({
				type: "wait",
				waitMs: 1700,
			});
			expect(state.canAdmit("https://middle.example/other", "middle.example")).toBe(false);
			state.recordAdmission("https://slow.example/sibling", "slow.example");
			expect(dispatch(state, url, "slow.example", 2000, hosts)).toEqual({ type: "full" });
			// A refused request took no turn.
			expect(hosts.enter("slow.example").tryLeave(2000)).toEqual({ type: "left" });
			complete(state, url, "failure", {}, "middle.example");
			expect(state.canAdmit("https://middle.example/other", "middle.example")).toBe(false);
		});
		test("a page that tries to leave keeps the slot of the document it shows", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }));
			const url = "https://source.example/";
			const free = (host: string) => state.canAdmit(`https://${host}/other`, host);
			const request = (host: string) => new HostSchedule(0).enter(host);
			state.recordAdmission(url, "source.example");

			// A redirect led to the document, and the page then asks another host for a download.
			expect(state.tryDispatch(url, request("shown.example"))).toEqual({ type: "left" });
			expect(state.tryDispatch(url, request("files.example"), Date.now(), "shown.example")).toEqual(
				{ type: "left" },
			);
			expect([free("shown.example"), free("files.example")]).toEqual([false, false]);

			state.releaseAttempt(url, "shown.example");
			expect([free("shown.example"), free("files.example")]).toEqual([false, true]);
			complete(state, url, "success", {}, "shown.example");
			expect([free("source.example"), free("shown.example")]).toEqual([true, false]);
		});

		test("redirect reservations exclude concurrent admissions to the destination domain", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }));
			state.recordAdmission("https://source.example/start", "source.example");

			expect(dispatch(state, "https://source.example/start", "destination.example")).toEqual({
				type: "left",
			});
			expect(state.canAdmit("https://destination.example/other", "destination.example")).toBe(
				false,
			);

			state.releaseAttempt("https://source.example/start");
			expect(state.canAdmit("https://destination.example/other", "destination.example")).toBe(true);
		});

		test("uncharged terminal work releases its reserved domain capacity", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }), {
				initialCounters: makeCounters(0, 0, 1),
			});

			expect(state.canAdmit("https://example.com/first", "example.com")).toBe(true);
			state.recordAdmission("https://example.com/first", "example.com");
			expect(state.canAdmit("https://example.com/second", "example.com")).toBe(false);

			complete(state, "https://example.com/first", "skip", {}, null);
			expect(state.canAdmit("https://example.com/second", "example.com")).toBe(true);
		});

		test("maxPagesPerDomain=0 means unlimited", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 0, maxPages: 100 }));
			for (let i = 0; i < 99; i++) {
				complete(state, `https://example.com/${state.snapshotCounters().pagesScanned}`, "success");
			}
			expect(state.canAdmit("https://example.com/last", "example.com")).toBe(true);
		});

		test("enforces per-domain limit", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 3 }));
			complete(state, `https://example.com/${state.snapshotCounters().pagesScanned}`, "success");
			complete(state, `https://example.com/${state.snapshotCounters().pagesScanned}`, "success");
			expect(state.canAdmit("https://example.com/other", "example.com")).toBe(true);

			complete(state, `https://example.com/${state.snapshotCounters().pagesScanned}`, "success");
			expect(state.canAdmit("https://example.com/other", "example.com")).toBe(false);
		});

		test("tracks domains independently", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 2 }));
			complete(state, `https://a.example/${state.snapshotCounters().pagesScanned}`, "success");
			complete(state, `https://a.example/${state.snapshotCounters().pagesScanned}`, "success");
			complete(state, "https://b.example/1", "success");

			expect(state.canAdmit("https://a.example/other", "a.example")).toBe(false);
			expect(state.canAdmit("https://b.example/other", "b.example")).toBe(true);
		});

		test("restores persisted domain budget charges across resume", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }), {
				initialCounters: makeCounters(0, 0, 1),
			});

			state.restoreTerminals([
				{
					url: "https://example.com/noindex",
					outcome: "skip",
					chargedDomain: "example.com",
				},
			]);

			expect(state.canAdmit("https://example.com/other", "example.com")).toBe(false);
		});

		test("does not infer domain budget charges from terminal outcome alone", () => {
			const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }), {
				initialCounters: makeCounters(0, 0, 1),
			});

			state.restoreTerminals([
				{
					url: "https://example.com/prefetch-skip",
					outcome: "skip",
					chargedDomain: null,
				},
			]);

			expect(state.canAdmit("https://example.com/other", "example.com")).toBe(true);
		});
	});
});

test("invalid terminal increments never mutate progress", () => {
	const initial = makeCounters(1, 2, 3);
	for (const key of ["dataBytes", "mediaFiles", "discoveredLinks"]) {
		for (const n of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => deriveTerminalCounters(initial, "success", { [key]: n })).toThrow(
				"non-negative safe integer",
			);
		}
	}
	expect(initial).toEqual(makeCounters(1, 2, 3));
});

test.serial(
	"progress uses whole elapsed seconds, handles clock rollback and rounds throughput",
	() => {
		vi.useFakeTimers({ now: 10000 });
		try {
			const state = new CrawlState(makeOptions({ maxPages: 2 }), {
				startedAtMs: 10001,
				initialCounters: makeCounters(2),
			});
			const queue = { queueLength: 0, activeRequests: 0 };
			expect(state.buildProgress(queue).queue).toEqual({
				...queue,
				elapsedTime: 0,
				pagesPerSecond: 0,
			});
			vi.advanceTimersByTime(3500);
			expect(state.buildProgress(queue).queue).toEqual({
				...queue,
				elapsedTime: 3,
				pagesPerSecond: 0.67,
			});
		} finally {
			vi.useRealTimers();
		}
	},
);

test("redirects reuse their own slot and transfer it without leaking a domain reservation", () => {
	const state = new CrawlState(makeOptions({ maxPagesPerDomain: 1 }));
	const url = "https://a.example/";
	state.recordAdmission(url, "a.example");
	expect(() => state.recordAdmission(url, "a.example")).toThrow();
	for (const domain of ["a.example", "b.example", "b.example", "c.example", "a.example"]) {
		expect(dispatch(state, url, domain)).toEqual({ type: "left" });
		for (const host of ["a.example", "b.example", "c.example"]) {
			expect(state.canAdmit(`https://${host}/other`, host)).toBe(
				host !== "a.example" && host !== domain,
			);
		}
	}
	dispatch(state, url, "b.example");
	complete(state, url, "skip", {}, null);
	expect(state.canAdmit("https://b.example/other", "b.example")).toBe(true);
});

test("inconsistent checkpoints cannot consume a restored crawl's last slot", () => {
	const options = makeOptions({ maxPages: 2, maxPagesPerDomain: 1 });
	expect(() => new CrawlState(options, { initialCounters: makeCounters(3) })).toThrow(
		"page budget",
	);
	expect(
		() => new CrawlState(options, { initialCounters: { ...makeCounters(1), pagesScanned: 0 } }),
	).toThrow("invalid counters");
	const state = new CrawlState(options, { initialCounters: makeCounters(1) });
	const row = {
		url: "https://a.example/",
		outcome: "success" as const,
		chargedDomain: "b.example",
	};
	expect(() => state.restoreTerminals([{ ...row, chargedDomain: "B.example" }])).toThrow(
		"charged domain",
	);
	expect(() => state.restoreTerminals([{ ...row, url: `${row.url}#fragment` }])).toThrow(
		"invalid terminal",
	);
	state.restoreTerminals([row]);
	expect(state.canAdmit("https://b.example/other", "b.example")).toBe(false);
	expect(state.canAdmit("https://a.example/next", "a.example")).toBe(true);
});

test("restoring the exact remaining capacity rejects repeated or terminal URLs before charging the queue", () => {
	const state = new CrawlState(makeOptions({ maxPages: 3 }), { initialCounters: makeCounters(1) });
	const url = "https://example.com/";
	const terminal = { url, outcome: "success" as const, chargedDomain: "example.com" };
	state.restoreTerminals([terminal]);
	expect(() => state.restoreTerminals([terminal])).toThrow("duplicate terminal URL");
	expect(() => state.restoreQueueAdmissions([{ url, domain: "example.com" }])).toThrow(
		"duplicate admitted URL",
	);
	const a = { url: `${url}a`, domain: "example.com" };
	const b = { url: `${url}b`, domain: "example.com" };
	state.restoreQueueAdmissions([a]);
	expect(() => state.restoreQueueAdmissions([a])).toThrow("duplicate admitted URL");
	state.restoreQueueAdmissions([b]);
	expect(state.remainingAdmissionCapacity()).toBe(0);
});

const stopOf = (intent: StopRequest["intent"], reason: string = intent): StopRequest => ({
	intent,
	reason,
});
test.each([
	// The crawl's own limit counts only while nobody asked for anything else.
	["policy", "policy", stopOf("policy", "first")],
	["pause", "policy", stopOf("pause", "first")],
	["force-stop", "policy", stopOf("force-stop", "first")],
	["interrupt", "policy", stopOf("interrupt", "first")],
	// A pause keeps the queue of a crawl that hit its limit, but not the reason why it ends.
	["policy", "pause", stopOf("pause", "first")],
	["pause", "pause", stopOf("pause", "first")],
	["force-stop", "pause", stopOf("force-stop", "first")],
	["interrupt", "pause", stopOf("interrupt", "first")],
	// The first request that ends the crawl at once decides whether its queue stays.
	["policy", "force-stop", stopOf("force-stop", "second")],
	["pause", "force-stop", stopOf("force-stop", "second")],
	["force-stop", "force-stop", stopOf("force-stop", "first")],
	["interrupt", "force-stop", stopOf("interrupt", "first")],
	["policy", "interrupt", stopOf("interrupt", "second")],
	["pause", "interrupt", stopOf("interrupt", "second")],
	["force-stop", "interrupt", stopOf("force-stop", "first")],
	["interrupt", "interrupt", stopOf("interrupt", "first")],
] as const)("after %s, a request to %s leaves one decision", (first, second, decided) => {
	const state = new CrawlState(makeOptions());
	expect(state.stop).toBeNull();
	expect(state.stopSignal.aborted).toBe(false);
	expect(state.requestStop(stopOf(first, "first"))).toEqual(stopOf(first, "first"));
	expect(state.stopSignal.aborted).toBe(true);
	expect(state.requestStop(stopOf(second, "second"))).toEqual(decided);
	expect(state.stop).toEqual(decided);
	expect(state.buildProgress({ activeRequests: 0, queueLength: 0 }).stopReason).toBe(
		decided.reason,
	);
});

test("redirect reservations move from transient to durable capacity exactly once", () => {
	const state = new CrawlState(makeOptions({ maxPagesPerDomain: 2 }));
	const url = "https://first.example/item";
	state.recordAdmission(url, "first.example");
	dispatch(state, url, "other.example");
	complete(state, url, "success", {}, "other.example");
	expect(state.canAdmit("https://other.example/new", "other.example")).toBe(true);
	state.recordAdmission("https://other.example/new", "other.example");
	expect(state.canAdmit("https://other.example/extra", "other.example")).toBe(false);
});
