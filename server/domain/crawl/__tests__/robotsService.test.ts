import { describe, expect, mock, test, vi } from "bun:test";
import { silentLogger } from "../../../__tests__/runtimeFixture.js";
import { config } from "../../../config/env.js";
import { DOMAIN_DELAY_CONSTANTS, REQUEST_CONSTANTS } from "../../../constants.js";
import { type HttpClient, OutboundPolicyError } from "../../../outbound/HttpClient.js";
import { RobotsService } from "../RobotsService.js";
import { getCrawlUrlIdentity } from "../UrlPolicy.js";

function evaluateUrl(service: RobotsService, url: string, signal?: AbortSignal) {
	const identity = getCrawlUrlIdentity(url);
	if ("error" in identity) throw new Error(identity.error);
	return service.evaluateIdentity(identity, signal);
}

/** A robots.txt of about the longest accepted size. */
function longFile(line: (n: number) => string): string {
	let text = "User-agent: *\n";
	for (let n = 0; text.length < REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES - 100; n++)
		text += `${line(n)}\n`;
	return text;
}

function heapInUse(): number {
	Bun.gc(true);
	return process.memoryUsage().heapUsed;
}

describe("RobotsService", () => {
	test("cached rules retain path-specific exclusions and delay boundaries", async () => {
		for (const seconds of [0, 60]) {
			const fetch = mock<HttpClient["fetch"]>(
				async () => new Response(`User-agent: *\nDisallow: /skip\nCrawl-delay: ${seconds}`),
			);
			const service = new RobotsService({ fetch }, silentLogger);
			expect(await evaluateUrl(service, "https://shop.example/read")).toEqual({
				type: "allowed",
				crawlDelayMs: seconds * 1000,
			});
			expect(await evaluateUrl(service, "https://shop.example/skip")).toEqual({
				type: "disallowed",
			});
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(fetch.mock.calls[0]?.[0]).toMatchObject({
				url: "https://shop.example/robots.txt",
				headers: { "User-Agent": config.userAgent },
			});
			await service.close();
		}
	});
	test("a destination refusal stays blocked and is not cached as an unavailable rule file", async () => {
		const fetch = mock(async () => {
			throw new OutboundPolicyError("crawl-policy", "destination denied");
		});
		const service = new RobotsService({ fetch }, silentLogger);
		for (const path of ["a", "b"])
			expect(await evaluateUrl(service, `https://shop.example/${path}`)).toEqual({
				type: "blocked",
				reason: "destination denied",
			});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	test("ordinary and development seed requests have independent temporary failures", async () => {
		const identity = getCrawlUrlIdentity("http://localhost:3000/");
		if ("error" in identity) throw new Error(identity.error);
		const fetch = mock<HttpClient["fetch"]>(async () => new Response(null, { status: 503 }));
		const service = new RobotsService({ fetch }, silentLogger);
		for (const options of [undefined, { allowLocalhostOnInitialRequest: true }, undefined]) {
			expect(await service.evaluateIdentity(identity, undefined, options)).toMatchObject({
				type: "unavailable",
				reason: "robots.txt returned HTTP 503",
			});
		}
		expect(fetch.mock.calls.map(([r]) => r.allowLocalhostOnInitialRequest)).toEqual([
			undefined,
			true,
		]);
	});

	test("shutdown cancels active loads, rejects their joiners and stops further work", async () => {
		const started = Promise.withResolvers<AbortSignal>();
		const fetch = mock<HttpClient["fetch"]>(async ({ signal }) => {
			if (!signal) throw new Error("Missing robots lifetime");
			started.resolve(signal);
			return new Promise<Response>((_, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
			);
		});
		const service = new RobotsService({ fetch }, silentLogger);
		const first = evaluateUrl(service, "https://example.com/first");
		const signal = await started.promise;
		const second = evaluateUrl(service, "https://example.com/second");
		const waiting = Promise.allSettled([first, second]);
		await service.close();
		expect(signal.aborted).toBe(true);
		for (const result of await waiting) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected") expect(result.reason).toBe(signal.reason);
		}
		await expect(evaluateUrl(service, "https://example.com/new")).rejects.toThrow("shutting down");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	test("aborting a joiner leaves the network owner running and the eventual rules cached", async () => {
		const gate = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		const fetch = mock(async () => {
			started.resolve();
			return gate.promise;
		});
		const service = new RobotsService({ fetch }, silentLogger);
		const first = evaluateUrl(service, "https://example.com/first");
		await started.promise;
		const controller = new AbortController();
		const joiner = evaluateUrl(service, "https://example.com/second", controller.signal);
		controller.abort("stopped");
		await expect(joiner).rejects.toThrow("Robots evaluation aborted");
		gate.resolve(new Response("User-agent: *\nDisallow: /second"));
		expect(await first).toEqual({ type: "allowed" });
		expect((await evaluateUrl(service, "https://example.com/second")).type).toBe("disallowed");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	test("an abort after permit admission prevents dispatch and releases the permit", async () => {
		const fetch = mock(async () => new Response(null, { status: 404 }));
		const service = new RobotsService({ fetch }, silentLogger);
		const controller = new AbortController();
		const pending = evaluateUrl(service, "https://example.com/first", controller.signal);
		controller.abort(new Error("cancelled"));
		await expect(pending).rejects.toThrow("cancelled");
		expect(fetch).not.toHaveBeenCalled();
		await service.close();
	});

	test("bounds transient robots failures per origin and retries after the containment TTL", async () => {
		const fetch = mock(async () => {
			if (fetch.mock.calls.length === 1) {
				throw new Error("temporary outage");
			}

			return new Response("User-agent: *\nDisallow: /private", {
				status: 200,
			});
		});
		const service = new RobotsService({ fetch }, silentLogger, 20);

		await expect(evaluateUrl(service, "https://example.com/another")).resolves.toEqual({
			type: "unavailable",
			reason: "temporary outage",
			outage: {},
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		await Bun.sleep(30);
		await expect(evaluateUrl(service, "https://example.com/private")).resolves.toEqual({
			type: "disallowed",
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	test("caches explicit missing robots.txt as allow-all", async () => {
		const fetch = mock(async () => new Response("not found", { status: 404 }));
		const service = new RobotsService({ fetch }, silentLogger);

		await expect(
			evaluateUrl(service, "https://example.com/anything").then((policy) => policy.type),
		).resolves.toBe("allowed");
		await expect(
			evaluateUrl(service, "https://example.com/anything-else").then((policy) => policy.type),
		).resolves.toBe("allowed");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("coalesces concurrent rules loads for one origin", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const fetch = mock(async () => {
			await gate;
			return new Response("User-agent: *\nAllow: /");
		});
		const service = new RobotsService({ fetch }, silentLogger);

		const first = evaluateUrl(service, "https://example.com/one");
		const second = evaluateUrl(service, "https://example.com/two");
		await Bun.sleep(0);

		expect(fetch).toHaveBeenCalledTimes(1);
		release();
		await expect(Promise.all([first, second])).resolves.toEqual([
			expect.objectContaining({ type: "allowed" }),
			expect.objectContaining({ type: "allowed" }),
		]);
	});

	test("bounds simultaneous origin loads across multiple discovery batches", async () => {
		let active = 0,
			peak = 0;
		const release = Promise.withResolvers<void>();
		const full = Promise.withResolvers<void>();
		const service = new RobotsService(
			{
				fetch: async () => {
					peak = Math.max(peak, ++active);
					if (active === 10) full.resolve();
					await release.promise;
					active--;
					return new Response("", { status: 404 });
				},
			},
			silentLogger,
		);
		const pending = Array.from({ length: 24 }, (_, i) =>
			evaluateUrl(service, `https://shop${i}.example/`),
		);
		await full.promise;
		release.resolve();
		await Promise.all(pending);
		expect(peak).toBe(10);
		expect(active).toBe(0);
	});
	test("abandoned queued origins never start fetching", async () => {
		const gate = Promise.withResolvers<void>();
		const full = Promise.withResolvers<void>();
		const started: string[] = [];
		const service = new RobotsService(
			{
				fetch: async ({ url }) => {
					started.push(url);
					if (started.length === 10) full.resolve();
					await gate.promise;
					return new Response("", { status: 404 });
				},
			},
			silentLogger,
		);
		const controller = new AbortController();
		const pending = Array.from({ length: 15 }, (_, i) =>
			evaluateUrl(service, `https://shop${i}.example/`, controller.signal),
		);
		await full.promise;
		controller.abort(new Error("no callers"));
		const results = await Promise.allSettled(pending);
		gate.resolve();
		await evaluateUrl(service, "https://after.example/");
		await service.close();
		expect(results.every((result) => result.status === "rejected")).toBe(true);
		expect(started).toHaveLength(11);
		expect(started.at(-1)).toBe("https://after.example/robots.txt");
	});
	test("caller cancellation does not poison a shared rules load", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const fetch = mock(async () => {
			await gate;
			return new Response("User-agent: *\nAllow: /");
		});
		const service = new RobotsService({ fetch }, silentLogger);
		const controller = new AbortController();

		const canceled = evaluateUrl(service, "https://example.com/canceled", controller.signal);
		const survivor = evaluateUrl(service, "https://example.com/survivor");
		controller.abort(new Error("page canceled"));

		await expect(canceled).rejects.toThrow("page canceled");
		expect(fetch).toHaveBeenCalledTimes(1);
		release();
		await expect(survivor).resolves.toMatchObject({ type: "allowed" });
	});

	test("caches denied robots fetches briefly instead of refetching per discovered link", async () => {
		const fetch = mock(async () => new Response("forbidden", { status: 403 }));
		const service = new RobotsService({ fetch }, silentLogger);

		await expect(
			evaluateUrl(service, "https://example.com/anything").then((policy) => policy.type),
		).resolves.toBe("unavailable");
		await expect(
			evaluateUrl(service, "https://example.com/anything-else").then((policy) => policy.type),
		).resolves.toBe("unavailable");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("propagates caller aborts instead of converting them to allow-all", async () => {
		const controller = new AbortController();
		const fetch = mock<HttpClient["fetch"]>(
			async ({ signal }) =>
				new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener("abort", () => {
						reject(signal.reason);
					});
				}),
		);
		const service = new RobotsService({ fetch }, silentLogger);

		const evaluation = evaluateUrl(service, "https://example.com/private", controller.signal);
		controller.abort(new Error("force stop"));

		await expect(evaluation).rejects.toThrow("force stop");
	});

	test("evaluates robots rules against original path and query instead of crawl identity", async () => {
		const fetch = mock(
			async () =>
				new Response("User-agent: *\nDisallow: /search?b=2&a=1", {
					status: 200,
				}),
		);
		const service = new RobotsService({ fetch }, silentLogger);

		await expect(
			evaluateUrl(service, "https://example.com/search?b=2&a=1").then((policy) => policy.type),
		).resolves.toBe("disallowed");
	});

	test("uses the most specific matching user-agent group", async () => {
		const fetch = mock(
			async () =>
				new Response(`
User-agent: Miku
Allow: /same

User-agent: MikuCrawler
Disallow: /same
`),
		);
		const service = new RobotsService({ fetch }, silentLogger);

		await expect(
			evaluateUrl(service, "https://example.com/same").then((policy) => policy.type),
		).resolves.toBe("disallowed");
	});

	test.serial.each([
		["30", [1000, 4500, 25_000], [1, 1, 2, 3]],
		["2", [1000, 1000, 1000], [1, 1, 2, 2]],
	])(
		"Retry-After: %s is one moment for all who ask soon, and never outlives that moment",
		async (retryAfter, pauses, fetchesByThen) => {
			vi.useFakeTimers({ now: 1_000_000 });
			try {
				vi.advanceTimersByTime(1);
				let answeredAt = 0;
				const fetch = mock(async () => {
					answeredAt = Date.now();
					return new Response("", { status: 503, headers: { "retry-after": retryAfter } });
				});
				const service = new RobotsService({ fetch }, silentLogger);
				for (const [n, fetches] of fetchesByThen.entries()) {
					expect(await evaluateUrl(service, "https://example.com/page")).toEqual({
						type: "unavailable",
						reason: "robots.txt returned HTTP 503",
						outage: { retryAt: answeredAt + Number(retryAfter) * 1000 },
					});
					expect(fetch).toHaveBeenCalledTimes(fetches);
					vi.advanceTimersByTime(pauses[n] ?? 0);
				}
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test.each([
		["a missing field", 503, null],
		["an invalid field", 429, "soon"],
		["a date beyond the supported range", 503, "9".repeat(30)],
		["no wait at all", 503, "0"],
		["a status that has no such field", 500, "30"],
	])("%s sets no deadline", async (_, status, retryAfter) => {
		const headers = retryAfter === null ? {} : { "retry-after": retryAfter };
		const service = new RobotsService(
			{ fetch: async () => new Response("", { status, headers }) },
			silentLogger,
		);
		expect((await evaluateUrl(service, "https://example.com/page")).outage).toEqual({});
	});

	test.serial.each([
		["HTTP 503", () => new Response("", { status: 503 }), "disallowed", 2000],
		["HTTP 403", () => new Response("", { status: 403 }), "disallowed", 2000],
		["a network error", () => Promise.reject(new Error("offline")), "disallowed", 2000],
		["HTTP 404", () => new Response("", { status: 404 }), "allowed", undefined],
		["new rules", () => new Response("User-agent: *\nCrawl-delay: 5"), "allowed", 5000],
	] as const)(
		"when known rules are read again and the answer is %s",
		async (_, refresh, privatePage, crawlDelayMs) => {
			vi.useFakeTimers();
			try {
				vi.advanceTimersByTime(1);
				const fetch = mock<HttpClient["fetch"]>(async () => refresh());
				fetch.mockResolvedValueOnce(
					new Response("User-agent: *\nDisallow: /private\nCrawl-delay: 2"),
				);
				const service = new RobotsService({ fetch }, silentLogger);
				expect((await evaluateUrl(service, "https://example.com/private")).type).toBe("disallowed");
				vi.advanceTimersByTime(31 * 60_000);
				expect((await evaluateUrl(service, "https://example.com/private")).type).toBe(privatePage);
				expect(await evaluateUrl(service, "https://example.com/public")).toEqual({
					type: "allowed",
					...(crawlDelayMs === undefined ? {} : { crawlDelayMs }),
					// Old rules still decide, but the crawl should know that they are old.
					...(privatePage === "disallowed" ? { outage: {} } : {}),
				});
				expect(fetch).toHaveBeenCalledTimes(2);
				// A site whose rules were never read stays open to the documented choice.
				fetch.mockImplementation(async () => new Response("", { status: 503 }));
				expect((await evaluateUrl(service, "https://other.example/")).type).toBe("unavailable");
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test("without a request only known rules answer", async () => {
		const fetch = mock(async () => new Response("User-agent: *\nDisallow: /private"));
		const service = new RobotsService({ fetch }, silentLogger);
		const identity = getCrawlUrlIdentity("https://example.com/private");
		if ("error" in identity) throw new Error(identity.error);
		const ask = () => service.evaluateIdentity(identity, undefined, { withoutRequest: true });
		expect((await ask()).type).toBe("unavailable");
		expect(fetch).not.toHaveBeenCalled();
		await service.evaluateIdentity(identity);
		expect((await ask()).type).toBe("disallowed");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("returns a hostname-scoped crawl-delay key", async () => {
		const fetch = mock(
			async () =>
				new Response("User-agent: *\nCrawl-delay: 2", {
					status: 200,
				}),
		);
		const service = new RobotsService({ fetch }, silentLogger);

		const policy = await evaluateUrl(service, "http://example.com:8080/page");

		expect(policy).toMatchObject({
			type: "allowed",
			crawlDelayMs: 2000,
		});
	});

	// The accepted size of a robots.txt is only a limit if its rules cost no more than its text.
	test.each([
		["one name again and again", "User-agent: *\n"],
		["names between crawl delays", "User-agent: *\nCrawl-delay: 1\n"],
		["many different names", "User-agent: #\n"],
	])("a robots.txt with thousands of names keeps little memory: %s", async (_, lines) => {
		// A tenth of the accepted size, because the whole would end the process if this broke.
		const half = REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES / 20;
		let robots = "User-agent: *\n";
		for (let n = 0; robots.length < half; n++)
			robots += lines.replace("#", n.toString(2).replaceAll("0", "a").replaceAll("1", "b"));
		robots += "Disallow: /q\n".repeat(half / 13);
		const service = new RobotsService({ fetch: async () => new Response(robots) }, silentLogger);
		const before = heapInUse();
		expect((await evaluateUrl(service, "https://example.com/q")).type).toBe("disallowed");
		expect((await evaluateUrl(service, "https://example.com/a")).type).toBe("allowed");
		expect(heapInUse() - before).toBeLessThan(16 * 2 ** 20);
		await service.close();
	});

	// Rules outlive their crawl. They must not use up the memory that the next one needs.
	test("the cache keeps the rules of ordinary sites and gives up the oldest of huge ones", async () => {
		const files: Record<string, string> = {
			"huge.example": longFile((n) => `Disallow: /${n.toString(36)}`),
			// Every rule in two spellings, with four texts each: close to the most that a file can cost.
			"costly.example": longFile(
				(n) => `Allow:%2C*${Array.from(n.toString(36).padStart(3, "0")).join("*")}`,
			),
			// As long as the others, but it says no more than one "*" and costs hardly anything.
			"stars.example": `User-agent: *\nDisallow: /%2C${"*".repeat(REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES - 100)}`,
			"ordinary.example": "User-agent: *\nDisallow: /private\nDisallow: /*?sort=\nCrawl-delay: 1",
		};
		const fetched: string[] = [];
		const service = new RobotsService(
			{
				fetch: async ({ url }) => {
					const { hostname } = new URL(url);
					fetched.push(hostname);
					const text = files[hostname.slice(hostname.indexOf(".") + 1)];
					return new Response(text, { status: text ? 200 : 404 });
				},
			},
			silentLogger,
		);
		const visit = async (hosts: string[]) => {
			fetched.length = 0;
			for (const host of hosts) await evaluateUrl(service, `https://${host}/page`);
			return fetched.slice();
		};
		const ordinary = Array.from({ length: 90 }, (_, n) =>
			n % 2 ? `s${n}.ordinary.example` : `s${n}.empty.example`,
		);
		await visit(ordinary);
		expect(await visit(ordinary)).toEqual([]);
		const huge = Array.from({ length: 8 }, (_, n) => `s${n}.huge.example`);
		expect(await visit(huge)).toEqual(huge);
		expect(await visit(["s7.huge.example", "s0.huge.example"])).toEqual(["s0.huge.example"]);
		const extreme = ["s0.costly.example", "s0.stars.example"];
		await visit(extreme);
		expect(await visit(extreme)).toEqual([]);
		await service.close();
	});

	test("a kept rule does not keep the rest of its file", async () => {
		const line = `# ${"a comment ".repeat(10)}\n`;
		const rule = "Disallow: /a/path/that/is/not/tiny\n";
		const rest = line.repeat((REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES - 1000) / line.length);
		const service = new RobotsService(
			{ fetch: async () => new Response(`User-agent: *\n${rule}${rest}`) },
			silentLogger,
		);
		const before = heapInUse();
		for (let n = 0; n < 20; n++) {
			const policy = await evaluateUrl(
				service,
				`https://s${n}.example.com/a/path/that/is/not/tiny`,
			);
			expect(policy.type).toBe("disallowed");
		}
		// The files have 10 MiB together.
		expect(heapInUse() - before).toBeLessThan(3 * 2 ** 20);
		await service.close();
	});

	test.each(["declared", "streamed"])(
		"the complete lines in the first 512 KiB of a longer file count, its size being %s",
		async (size) => {
			const limit = REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES;
			const start = "User-agent: *\nDisallow: /private\n#";
			const cut = "\nDisallow: /";
			// The limit falls between "Disallow: /" and the rest of that line.
			const text = `${start.padEnd(limit - cut.length, "#")}${cut}later\nDisallow: /last\n`;
			let canceled = false;
			const response =
				size === "declared"
					? new Response(text, { headers: { "content-length": String(text.length) } })
					: new Response(
							new ReadableStream<Uint8Array>({
								pull: (controller) => controller.enqueue(new TextEncoder().encode(text)),
								cancel() {
									canceled = true;
								},
							}),
						);
			const service = new RobotsService({ fetch: async () => response }, silentLogger);
			const decide = async (path: string) =>
				(await evaluateUrl(service, `https://example.com${path}`)).type;
			expect(await decide("/private")).toBe("disallowed");
			for (const path of ["/", "/later", "/last"]) expect(await decide(path)).toBe("allowed");
			expect(canceled).toBe(size === "streamed");
		},
	);

	test("a site that asks for more than the slowest pace gets the slowest pace", async () => {
		for (const value of ["61", "120", "1e306", "1e999"]) {
			const service = new RobotsService(
				{ fetch: async () => new Response(`User-agent: *\nCrawl-delay: ${value}`) },
				silentLogger,
			);
			expect(await evaluateUrl(service, "https://example.com/page")).toEqual({
				type: "allowed",
				crawlDelayMs: DOMAIN_DELAY_CONSTANTS.MAX_MS,
			});
		}
	});

	test("does not emit negative robots delays", async () => {
		for (const value of ["-1", "-1e999"]) {
			const service = new RobotsService(
				{
					fetch: mock(async () => new Response(`User-agent: *\nCrawl-delay: ${value}`)),
				},
				silentLogger,
			);

			await expect(evaluateUrl(service, "https://example.com/page")).resolves.toMatchObject({
				type: "unavailable",
				reason: `robots.txt crawl-delay must be between 0 and ${DOMAIN_DELAY_CONSTANTS.MAX_MS}ms`,
			});
		}
	});
});
