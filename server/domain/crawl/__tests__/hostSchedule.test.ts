import { describe, expect, mock, test } from "bun:test";
import { type DomainStateRecord, type HostRequest, HostSchedule } from "../HostSchedule.js";

const HOST = "example.com";

describe("the time between two requests to a hostname", () => {
	test("requests that are ready at once leave one delay apart, in order of arrival", () => {
		const hosts = new HostSchedule(500);
		const [a, b, c] = [hosts.enter(HOST), hosts.enter(HOST), hosts.enter(HOST)];
		expect(b.tryLeave(1000)).toEqual({ type: "wait", waitMs: 500 });
		expect(a.tryLeave(1000)).toEqual({ type: "left" });
		expect(c.tryLeave(1000)).toEqual({ type: "wait", waitMs: 1000 });
		expect(b.tryLeave(1000)).toEqual({ type: "wait", waitMs: 500 });
		// The turn has come, but it belongs to the request in front.
		expect(c.tryLeave(1500)).toEqual({ type: "wait", waitMs: 500 });
		expect(b.tryLeave(1500)).toEqual({ type: "left" });
		expect(c.tryLeave(1999)).toEqual({ type: "wait", waitMs: 1 });
		expect(c.tryLeave(2000)).toEqual({ type: "left" });
	});

	test("a request that gives up lets the next one go", () => {
		const hosts = new HostSchedule(500);
		hosts.enter(HOST).tryLeave(1000);
		const first = hosts.enter(HOST);
		const second = hosts.enter(HOST);
		expect(second.tryLeave(1500)).toEqual({ type: "wait", waitMs: 500 });
		first[Symbol.dispose]();
		expect(second.tryLeave(1500)).toEqual({ type: "left" });
		expect(() => second.tryLeave(2000)).toThrow("no longer in line");
	});

	test("hostnames do not wait for each other", () => {
		const hosts = new HostSchedule(500);
		expect(hosts.enter(HOST).tryLeave(0)).toEqual({ type: "left" });
		expect(hosts.enter("other.example").tryLeave(0)).toEqual({ type: "left" });
		expect(hosts.tryStart("third.example", 0)).toBe(0);
	});
});

describe("pages leaving the queue", () => {
	test("a page starts per delay, and none while a request is in line", () => {
		const cleared = mock(() => {});
		const hosts = new HostSchedule(500, { onLineCleared: cleared });
		expect(hosts.tryStart(HOST, 0)).toBe(0);
		expect(hosts.tryStart(HOST, 100)).toBe(400);
		hosts.enter(HOST).tryLeave(0);
		cleared.mockClear();

		const redirect = hosts.enter(HOST);
		// After the redirect at 500 comes the next page at 1000.
		expect(hosts.tryStart(HOST, 100)).toBe(900);
		expect(hosts.tryStart(HOST, 500)).toBeGreaterThan(0);
		expect(cleared).not.toHaveBeenCalled();
		expect(redirect.tryLeave(500)).toEqual({ type: "left" });
		expect(cleared).toHaveBeenCalledTimes(1);
		expect(hosts.tryStart(HOST, 999)).toBe(1);
		expect(hosts.tryStart(HOST, 1000)).toBe(0);
	});

	test("the queue resumes a host when its last waiting request gives up", () => {
		const cleared = mock(() => {});
		const hosts = new HostSchedule(500, { onLineCleared: cleared });
		const [first, second] = [hosts.enter(HOST), hosts.enter(HOST)];
		first[Symbol.dispose]();
		expect(cleared).not.toHaveBeenCalled();
		second[Symbol.dispose]();
		second[Symbol.dispose]();
		expect(cleared).toHaveBeenCalledTimes(1);
		expect(hosts.tryStart(HOST, 0)).toBe(0);
	});

	/** Runs pages that need `preparation(n)` ms before their request, and returns when each left. */
	function departures(count: number, delayMs: number, preparation: (n: number) => number) {
		const hosts = new HostSchedule(delayMs);
		const starting: Array<{ readyAt: number; startedAt: number }> = [];
		const waiting: HostRequest[] = [];
		const left: number[] = [];
		for (let now = 0; left.length < count; now++) {
			if (starting.length < count && hosts.tryStart(HOST, now) === 0) {
				starting.push({ startedAt: now, readyAt: now + preparation(starting.length) });
			}
			for (const { readyAt, startedAt } of starting) {
				if (readyAt === now) waiting.push(hosts.enter(HOST, now - startedAt));
			}
			while (waiting[0]?.tryLeave(now).type === "left") {
				waiting.shift();
				left.push(now);
			}
		}
		return { left, startedAt: starting.map((page) => page.startedAt) };
	}

	test("opening a browser page takes time but costs no turns", () => {
		// Starting the next page only after a request left would make it one per 350 ms.
		expect(departures(4, 200, () => 150).left).toEqual([150, 350, 550, 750]);
		expect(departures(4, 200, () => 450).left).toEqual([450, 650, 850, 1050]);
	});

	test("after a slow robots.txt, pages stop keeping a job only to wait", () => {
		const { left, startedAt } = departures(8, 200, (n) => Math.max(1000 - n * 200, 0));
		expect(left).toEqual([1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400]);
		expect(left.slice(-2)).toEqual(startedAt.slice(-2));
	});
});

describe("delays a site asks for", () => {
	test("robots rules raise the delay, never lower it, and re-reading them starts no new wait", () => {
		const changes: DomainStateRecord[] = [];
		const hosts = new HostSchedule(200, { onChanged: (record) => changes.push(record) });
		hosts.setDelay(HOST, 700.1, 1000);
		hosts.setDelay(HOST, 700.1, 1500);
		expect(changes).toEqual([{ delayKey: HOST, delayMs: 701, nextAllowedAt: 1701 }]);
		expect(hosts.tryStart(HOST, 1700)).toBe(1);
		hosts.backOff(HOST, { statusCode: 429, retryAfterMs: 5000 }, 2000);
		hosts.setDelay(HOST, 700, 2000);
		expect(hosts.getDelay(HOST)).toBe(5000);
		hosts.setDelay("robots.example", 100);
		expect(hosts.getDelay("robots.example")).toBe(200);
		expect(() => hosts.setDelay("invalid.example", Number.POSITIVE_INFINITY)).toThrow(
			"Domain delay must be finite",
		);
	});

	test("a delay learned after a request counts from that request", () => {
		const hosts = new HostSchedule(200);
		hosts.enter(HOST).tryLeave(1000);
		hosts.setDelay(HOST, 5000, 1100);
		expect(hosts.enter(HOST).tryLeave(1200)).toEqual({ type: "wait", waitMs: 4800 });
	});

	test("Retry-After closes the host for every request, however long", () => {
		const hosts = new HostSchedule(200);
		const waiting = hosts.enter(HOST);
		hosts.backOff(HOST, { statusCode: 429, retryAfterMs: 120_000 }, 1000);
		expect(waiting.tryLeave(2000)).toEqual({ type: "closed", until: 121_000 });
		expect(waiting.tryLeave(121_000)).toEqual({ type: "left" });
		// The recurring delay is bounded to a minute.
		expect(hosts.getDelay(HOST)).toBe(60_000);
		expect(hosts.tryStart(HOST, 121_000)).toBe(60_000);
	});

	test("closing a host keeps its delay, and a repeated or earlier deadline saves nothing", () => {
		const changes: DomainStateRecord[] = [];
		const hosts = new HostSchedule(200, { onChanged: (record) => changes.push(record) });
		for (const until of [5000, 5000, 4000]) hosts.close(HOST, until);
		expect(changes).toEqual([{ delayKey: HOST, delayMs: 200, nextAllowedAt: 5000 }]);
		expect(hosts.tryStart(HOST, 1000)).toBe(4000);
		expect(hosts.enter(HOST).tryLeave(4999)).toEqual({ type: "closed", until: 5000 });
	});

	test("a closed host is reported while something waits for it, and again when it asks for much more time", () => {
		const reports: Array<[host: string, until: number]> = [];
		const hosts = new HostSchedule(200, { onClosed: (...report) => reports.push(report) });
		const refuse = (retryAfterMs: number, now: number) => {
			hosts.backOff(HOST, { statusCode: 429, retryAfterMs }, now);
			hosts.reportClosed((host) => host === HOST, now);
		};
		hosts.close("unwanted.example", 90_000);
		hosts.backOff(HOST, { statusCode: 429, retryAfterMs: 2000 }, 1000);
		hosts.reportClosed(() => false, 1000);
		hosts.reportClosed((host) => host === HOST, 3000);
		expect(reports).toEqual([]);

		refuse(2000, 3000);
		refuse(2000, 3001);
		refuse(86_400_000, 3002);
		refuse(86_400_000, 3003);
		expect(reports).toEqual([
			[HOST, 5000],
			[HOST, 86_403_002],
		]);
	});

	test("a later refusal cannot shorten a deadline", () => {
		const hosts = new HostSchedule(200);
		hosts.backOff(HOST, { statusCode: 503, retryAfterMs: 30_000 }, 0);
		hosts.backOff(HOST, { statusCode: 403 }, 10);
		hosts.backOff(HOST, { statusCode: 429, retryAfterMs: 1000 }, 20);
		expect(hosts.closedUntil(HOST)).toBeGreaterThanOrEqual(30_000);
		expect(hosts.tryStart(HOST, 20)).toBeGreaterThanOrEqual(29_980);
	});

	test.each([
		["a refusal doubles the delay", [403], 400],
		["a second refusal doubles it again", [403, 403], 800],
		["rate limiting without a deadline doubles it", [429], 400],
		["other answers change nothing", [200, 404, 500], 200],
	])("%s", (_, statuses, delayMs) => {
		const hosts = new HostSchedule(200);
		hosts.setDelay(HOST, 0);
		for (const statusCode of statuses) hosts.backOff(HOST, { statusCode });
		expect(hosts.getDelay(HOST)).toBe(delayMs);
	});

	test.each([
		["a refusal", { statusCode: 403, retryAfterMs: 90_000 }, 400],
		["rate limiting without a deadline", { statusCode: 429, retryDelayMs: 1000 }, 1000],
	])("%s slows requests down but does not close the host", (_, refusal, delayMs) => {
		const hosts = new HostSchedule(200);
		hosts.enter(HOST).tryLeave(1000);
		const waiting = hosts.enter(HOST);
		hosts.backOff(HOST, refusal, 1100);
		expect(waiting.tryLeave(1200)).toEqual({ type: "wait", waitMs: 800 - (1000 - delayMs) });
		expect(waiting.tryLeave(1000 + delayMs)).toEqual({ type: "left" });
	});

	test("backing off stops at the finite scheduler ceiling", () => {
		const hosts = new HostSchedule(200);
		hosts.backOff(HOST, { statusCode: 429, retryAfterMs: 3_600_000 });
		hosts.backOff(HOST, { statusCode: 403 });
		expect(hosts.getDelay(HOST)).toBe(60_000);
	});
});

describe("what a resumed crawl remembers", () => {
	const saved = { delayKey: HOST, delayMs: 100, nextAllowedAt: 5000 };

	test("the saved time holds for new pages and for redirects", () => {
		const hosts = new HostSchedule(400, { records: [saved] });
		expect(hosts.getDelay(HOST)).toBe(400);
		expect(hosts.tryStart(HOST, 4999)).toBe(1);
		const request = hosts.enter(HOST);
		expect(request.tryLeave(4999)).toEqual({ type: "closed", until: 5000 });
		expect(request.tryLeave(5000)).toEqual({ type: "left" });
	});

	test("every request saves when the next one may follow; starting a page saves nothing", () => {
		const changes: DomainStateRecord[] = [];
		const hosts = new HostSchedule(400, { onChanged: (record) => changes.push(record) });
		hosts.tryStart(HOST, 0);
		expect(changes).toEqual([]);
		hosts.enter(HOST, 50).tryLeave(50);
		hosts.backOff(HOST, { statusCode: 429, retryAfterMs: 9000 }, 100);
		expect(changes).toEqual([
			{ delayKey: HOST, delayMs: 400, nextAllowedAt: 450 },
			{ delayKey: HOST, delayMs: 9000, nextAllowedAt: 9100 },
		]);
	});

	test("a request does not leave when its time cannot be saved", () => {
		let full = true;
		const hosts = new HostSchedule(400, {
			onChanged: () => {
				if (full) throw new Error("storage full");
			},
		});
		const request = hosts.enter(HOST);
		expect(() => request.tryLeave(100)).toThrow("storage full");
		expect(() => hosts.setDelay(HOST, 900, 100)).toThrow("storage full");
		expect(hosts.getDelay(HOST)).toBe(400);
		full = false;
		expect(request.tryLeave(100)).toEqual({ type: "left" });
	});

	test.each([
		["a repeated hostname", [saved, saved]],
		["a time before the epoch", [{ ...saved, nextAllowedAt: -1 }]],
		["a fractional time", [{ ...saved, nextAllowedAt: 1.2 }]],
		["another spelling of the hostname", [{ ...saved, delayKey: "EXAMPLE.com" }]],
		["a negative delay", [{ ...saved, delayMs: -1 }]],
	])("%s is refused", (_, records) => {
		expect(() => new HostSchedule(400, { records })).toThrow();
	});
});
