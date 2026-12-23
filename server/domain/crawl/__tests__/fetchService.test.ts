import { describe, expect, mock, test, vi } from "bun:test";
import { silentLogger, successfulHtmlHttpClient } from "../../../__tests__/runtimeFixture.js";
import { config } from "../../../config/env.js";
import { PDF_CONSTANTS, REQUEST_CONSTANTS } from "../../../constants.js";
import { OutboundPolicyError } from "../../../outbound/HttpClient.js";
import { FetchService, type FetchServiceDependencies } from "../FetchService.js";

type DocumentRenderer = FetchServiceDependencies["dynamicRenderer"];

const disabledRenderer: DocumentRenderer = {
	isEnabled: () => false,
	render: async () => ({ type: "staticFallback", reason: "renderer-unavailable" }),
};

function createFetchService(deps: Partial<FetchServiceDependencies>): FetchService {
	return new FetchService({
		httpClient: successfulHtmlHttpClient,
		dynamicRenderer: disabledRenderer,
		logger: silentLogger,
		...deps,
	});
}

function renderedService(
	statusCode: number,
	options: {
		content?: string;
		title?: string;
		retryAfter?: string;
		analysisHtml?: string;
		xRobotsTag?: string;
	} = {},
) {
	return createFetchService({
		httpClient: { fetch: mock(async () => new Response("unexpected static fetch")) },
		dynamicRenderer: {
			isEnabled: () => true,
			render: async (effectiveUrl) => ({
				type: "success",
				result: {
					content: "<main>Rendered</main>",
					title: "",
					description: "",
					xRobotsTag: null,
					retryAfter: null,
					contentType: "text/html",
					effectiveUrl,
					statusCode,
					...options,
				},
			}),
		},
	});
}

describe("fetch service contract", () => {
	test("static fetches dispatch once and consult the navigation owner at each redirect", async () => {
		const events: string[] = [];
		const url = "https://example.com/";
		const next = "https://example.com/next";
		const service = createFetchService({
			onAcquisition: (mode, requested) => events.push(`${mode} ${requested}`),
			httpClient: {
				fetch: async (request) => {
					await request.authorizeRedirect?.(
						{ fromUrl: url, toUrl: next, statusCode: 302, hopNumber: 1 },
						request.signal,
					);
					return new Response("unexpected");
				},
			},
		});
		expect(
			await service.fetch(url, undefined, {
				onRedirect() {},
				authorize: (destination) => {
					events.push(`permission ${destination}`);
					throw new OutboundPolicyError("crawl-policy", "destination denied");
				},
			}),
		).toEqual({ type: "blocked", statusCode: 0, reason: "destination denied" });
		expect(events).toEqual([`HTTP ${url}`, `permission ${next}`]);
	});

	test.each([false, true])(
		"static fallback repeats dispatch only after a response (received: %p)",
		async (received) => {
			const url = "https://example.com/";
			const events: string[] = [];
			const service = createFetchService({
				onAcquisition: (mode) => events.push(mode),
				dynamicRenderer: {
					isEnabled: () => true,
					render: async (_url, _signal, _nav, status) => {
						if (received) {
							status?.(200);
							throw new Error("render failed after headers");
						}
						return { type: "staticFallback", reason: "renderer-unavailable" };
					},
				},
				httpClient: {
					fetch: async () => {
						events.push("dispatch");
						return new Response(null);
					},
				},
			});
			expect(
				await service.fetch(url, undefined, {
					onRedirect() {},
					authorize: () => {
						events.push("wait");
					},
				}),
			).toEqual({ type: "unsupported", statusCode: 200, contentType: "" });
			expect(events).toEqual(["Browser", "HTTP", ...(received ? ["wait"] : []), "dispatch"]);
		},
	);

	test.serial(
		"late renderer results and late response bodies retain their observed status without replay",
		async () => {
			vi.useFakeTimers();
			try {
				const url = "https://example.com/";
				const late = mock(() => {});
				const renderService = createFetchService({
					dynamicRenderer: {
						isEnabled: () => true,
						render: async (_url, _signal, _navigation, onStatus) => {
							onStatus?.(206);
							vi.advanceTimersByTime(48000);
							return { type: "staticFallback", reason: "renderer-unavailable" };
						},
					},
					httpClient: {
						fetch: async () => {
							throw new Error("Unexpected second dispatch");
						},
					},
				});
				expect(await renderService.fetch(url)).toEqual({
					type: "transientFailure",
					statusCode: 206,
				});
				const service = createFetchService({
					httpClient: {
						fetch: async () => {
							vi.advanceTimersByTime(10000);
							return new Response(new ReadableStream({ cancel: late }), { status: 404 });
						},
					},
				});
				expect(await service.fetch(url)).toEqual({ type: "transientFailure", statusCode: 404 });
				expect(late).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test.serial(
		"PDF permit errors dispose unread bodies and distinguish a timeout from a broken pool",
		async () => {
			vi.useFakeTimers();
			try {
				for (const expired of [false, true]) {
					const cancel = mock(() => {});
					const service = createFetchService({
						acquirePdfWork: async (signal) => {
							if (expired) vi.advanceTimersByTime(10000);
							signal?.throwIfAborted();
							throw new Error("pool unavailable");
						},
						httpClient: {
							fetch: async () =>
								new Response(new ReadableStream({ cancel }), {
									headers: { "content-type": "application/pdf" },
								}),
						},
					});
					const result = service.fetch("https://example.com/report.pdf");
					if (expired)
						await expect(result).resolves.toEqual({ type: "transientFailure", statusCode: 200 });
					else await expect(result).rejects.toThrow("pool unavailable");
					expect(cancel).toHaveBeenCalledTimes(1);
				}
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test("HTML bypasses PDF work, and rendered analysis and robots metadata stay separate from saved source", async () => {
		const acquirePdfWork = mock(async () => () => {});
		const url = "https://example.com/";
		expect(await createFetchService({ acquirePdfWork }).fetch(url)).toMatchObject({
			type: "success",
			title: "",
			description: "",
		});
		expect(acquirePdfWork).not.toHaveBeenCalled();
		const metadata = { analysisHtml: "<main>Reader</main>", xRobotsTag: "none" };
		expect(await renderedService(200, metadata).fetch(url)).toMatchObject({
			type: "success",
			content: "<main>Rendered</main>",
			...metadata,
		});
		expect(await renderedService(200).fetch(url)).not.toHaveProperty("analysisHtml");
	});

	test("hostname scheduling waits do not consume the document deadline", async () => {
		const service = createFetchService({
			deadlines: { renderMs: 30, documentMs: 30 },
			httpClient: {
				fetch: async (request) => {
					if (!request.authorizeRedirect) throw new Error("Missing authorization");
					await request.authorizeRedirect(
						{ fromUrl: request.url, toUrl: `${request.url}next`, statusCode: 302, hopNumber: 1 },
						request.signal,
					);
					request.signal?.throwIfAborted();
					return new Response("{}", { headers: { "content-type": "application/json" } });
				},
			},
		});
		expect(
			await service.fetch("https://example.com/", undefined, {
				onRedirect() {},
				authorize: async () => {
					await Bun.sleep(70);
				},
			}),
		).toMatchObject({ type: "success" });
	});

	test("does not fall back to static crawl when a strict consent wall blocks dynamic rendering", async () => {
		const httpFetch = mock(async () => new Response("should not be called"));
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({
					type: "consentBlocked",
					message: "Consent wall could not be bypassed for https://www.youtube.com/watch?v=test",
					statusCode: 403,
				}),
			},
		});

		const result = await service.fetch("https://www.youtube.com/watch?v=test");

		expect(result).toEqual({
			type: "blocked",
			statusCode: 403,
			reason: "Consent wall could not be bypassed for https://www.youtube.com/watch?v=test",
		});
		expect(httpFetch).not.toHaveBeenCalled();
	});

	test("maps browser-rendered 403 responses to blocked instead of success", async () => {
		const service = renderedService(403);

		const result = await service.fetch("https://example.com/blocked");

		expect(result).toEqual({
			type: "blocked",
			statusCode: 403,
			reason: "Access blocked for https://example.com/blocked",
		});
	});

	test.each([300, 404, 410, 501])(
		"treats HTTP %i as a permanent document failure",
		async (statusCode) => {
			const service = createFetchService({
				httpClient: { fetch: async () => new Response("unavailable", { status: statusCode }) },
			});
			await expect(service.fetch("https://example.com/status")).resolves.toEqual({
				type: "permanentFailure",
				statusCode,
			});
		},
	);

	test("rejects unresolved dynamic redirects and unconditional 304 responses", async () => {
		for (const [statusCode, expected] of [
			[302, { type: "permanentFailure", statusCode: 302 }],
			[
				304,
				{
					type: "blocked",
					statusCode: 304,
					reason: "Received unexpected 304 for unconditional request to https://example.com/status",
				},
			],
		] as const) {
			const service = renderedService(statusCode);

			await expect(service.fetch("https://example.com/status")).resolves.toEqual(expected);
		}
	});

	test("informational browser status cannot be treated as a final document", async () => {
		expect(await renderedService(103).fetch("https://example.com/")).toEqual({
			type: "permanentFailure",
			statusCode: 103,
		});
	});

	test("maps transient browser-rendered HTTP errors to retryable failures", async () => {
		const service = renderedService(500);

		const result = await service.fetch("https://example.com/error");

		expect(result).toEqual({
			type: "transientFailure",
			statusCode: 500,
		});
	});

	test("maps transient static HTTP errors to retryable failures", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () => new Response("server error", { status: 500 }),
			},
		});

		const result = await service.fetch("https://example.com/static-error");

		expect(result).toEqual({
			type: "transientFailure",
			statusCode: 500,
		});
	});

	test("honors browser-rendered retry-after values", async () => {
		const service = renderedService(429, { retryAfter: "1" });

		const result = await service.fetch("https://example.com/rate-limited-dynamic");

		expect(result).toEqual({
			type: "rateLimited",
			statusCode: 429,
			retryAfterMs: 1000,
		});
	});

	test("leaves missing rate-limit retry fallback to the pipeline", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () => new Response("", { status: 429 }),
			},
		});

		await expect(service.fetch("https://example.com/rate-limited")).resolves.toStrictEqual({
			type: "rateLimited",
			statusCode: 429,
		});
	});

	test("falls back to static fetch when dynamic rendering setup fails", async () => {
		const httpFetch = mock(
			async () =>
				new Response("<html><main>Static fallback</main></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
		);
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => {
					throw new Error("browser page creation failed");
				},
			},
		});

		const result = await service.fetch("https://example.com/fallback");

		expect(result.type).toBe("success");
		if (result.type !== "success") {
			throw new Error("Expected successful static fallback result");
		}
		expect(result.content).toBe("<html><main>Static fallback</main></html>");
		expect(httpFetch).toHaveBeenCalled();
	});

	test("a second acquisition after rendering waits for its own dispatch slot", async () => {
		const events: string[] = [];
		const url = "https://example.com/landing";
		const service = createFetchService({
			httpClient: {
				fetch: async (request) => {
					events.push(`fetch ${request.url}`);
					return new Response("{}", { headers: { "content-type": "application/json" } });
				},
			},
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({
					type: "staticFallback",
					reason: "content-unavailable",
					targetUrl: url,
				}),
			},
		});
		const result = await service.fetch("https://example.com/", undefined, {
			onRedirect() {},
			authorize: async (target) => {
				await Promise.resolve();
				events.push(`allow ${target}`);
			},
		});
		expect(result.type).toBe("success");
		expect(events).toEqual([`allow ${url}`, `fetch ${url}`]);
	});
	test("uses static bytes for supported non-HTML representations", async () => {
		const httpFetch = mock(
			async () =>
				new Response('{"source":"raw-json"}', {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({
					type: "raw",
					response: new Response('{"source":"raw-json"}', {
						headers: { "content-type": "application/json" },
					}),
					url: "https://example.com/data.json",
				}),
			},
		});

		const result = await service.fetch("https://example.com/landing");

		expect(result).toMatchObject({
			type: "success",
			content: '{"source":"raw-json"}',
			effectiveUrl: "https://example.com/data.json",
			contentType: "application/json",
		});
		expect(httpFetch).not.toHaveBeenCalled();
	});

	test("does not replay dynamic document transport failures through static fetch", async () => {
		const httpFetch = mock(async () => new Response("must not run"));
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({ type: "transportFailure", message: "connection reset" }),
			},
		});

		await expect(service.fetch("https://example.com/failure")).resolves.toEqual({
			type: "transientFailure",
			statusCode: 0,
		});
		expect(httpFetch).not.toHaveBeenCalled();
	});

	test("does not replay denied dynamic document navigations through static fetch", async () => {
		const httpFetch = mock(async () => new Response("must not run"));
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({ type: "policyBlocked", message: "destination denied" }),
			},
		});

		await expect(service.fetch("https://example.com/policy-failure")).resolves.toEqual({
			type: "blocked",
			statusCode: 0,
			reason: "destination denied",
		});
		expect(httpFetch).not.toHaveBeenCalled();
	});

	test("does not retry oversized dynamic documents through static fetch", async () => {
		const httpFetch = mock(async () => new Response("must not run"));
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({ type: "tooLarge", statusCode: 200 }),
			},
		});

		await expect(service.fetch("https://example.com/huge")).resolves.toEqual({
			type: "blocked",
			statusCode: 200,
			reason: "Response too large for https://example.com/huge",
		});
		expect(httpFetch).not.toHaveBeenCalled();
	});

	test("maps static 401 responses to blocked instead of thrown failures", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () => new Response("auth required", { status: 401 }),
			},
		});

		const result = await service.fetch("https://example.com/private");

		expect(result).toEqual({
			type: "blocked",
			statusCode: 401,
			reason: "Access blocked for https://example.com/private",
		});
	});

	test("uses the configured crawler user-agent for static fetches", async () => {
		const seenHeaders: Array<Record<string, string> | undefined> = [];
		const httpFetch = mock(async (request: { headers?: Record<string, string> }) => {
			seenHeaders.push(request.headers);
			return new Response("<html><main>OK</main></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
		});
		const service = createFetchService({ httpClient: { fetch: httpFetch } });

		await service.fetch("https://example.com/ua");

		expect(seenHeaders[0]?.["User-Agent"]).toBe(config.userAgent);
	});

	test.serial(
		"Retry-After accepts seconds and all HTTP date forms in UTC without guessing other dates",
		async () => {
			const now = Date.UTC(2026, 0, 1);
			vi.useFakeTimers({ now });
			try {
				const url = "https://example.com/";
				for (const [retryAfter, delay] of [
					[" 42 ", 42000],
					["0", 0],
					["Thu, 01 Jan 2026 00:01:00 GMT", 60000],
					["Thursday, 01-Jan-26 00:01:00 GMT", 60000],
					["Thu Jan  1 00:01:00 2026", 60000],
					["Sat Jan 10 00:00:00 2026", Date.UTC(2026, 0, 10) - now],
					["Friday, 01-Jan-27 00:00:00 GMT", Date.UTC(2027, 0, 1) - now],
					["Tue, 29 Feb 2028 00:00:00 GMT", Date.UTC(2028, 1, 29) - now],
					["Wednesday, 01-Jan-76 00:00:00 GMT", Date.UTC(2076, 0, 1) - now],
					["Friday, 02-Jan-76 00:00:00 GMT", 0],
					[String((8640000000000000 - now) / 1000), 8640000000000000 - now],
				] as const) {
					expect(await renderedService(503, { retryAfter }).fetch(url), retryAfter).toStrictEqual({
						type: "rateLimited",
						statusCode: 503,
						retryAfterMs: delay,
					});
				}
				const overflow = String((8640000000000000 - now) / 1000 + 1);
				expect(await renderedService(503, { retryAfter: overflow }).fetch(url)).toMatchObject({
					type: "blocked",
					reason: expect.stringContaining("Retry-After"),
				});
			} finally {
				vi.useRealTimers();
			}
		},
	);
	test.serial(
		"the RFC 850 window retains February and rolls March back on a leap-day origin",
		async () => {
			const now = Date.UTC(2024, 1, 29, 12);
			vi.useFakeTimers({ now });
			try {
				const delay = async (retryAfter: string) => {
					const response = await renderedService(429, { retryAfter }).fetch("https://example.com/");
					if (response.type !== "rateLimited") throw new Error("Missing rate limit");
					return response.retryAfterMs;
				};
				expect(await delay("Wednesday, 28-Feb-74 23:59:59 GMT")).toBe(
					Date.UTC(2074, 1, 28, 23, 59, 59) - now,
				);
				expect(await delay("Friday, 01-Mar-74 00:00:00 GMT")).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);
	test.each([
		"-1",
		"1.5",
		"3s",
		"2029-01-01",
		"1e4",
		"Mon, 29 Feb 2027 00:00:00 GMT",
		"Invalid Date",
	])("invalid Retry-After %p leaves backoff to the pipeline", async (retryAfter) => {
		expect(await renderedService(429, { retryAfter }).fetch("https://example.com/")).toStrictEqual({
			type: "rateLimited",
			statusCode: 429,
		});
	});

	test("preserves long Retry-After dates and explicitly declines unrepresentable delays", async () => {
		const deadline = new Date(Date.now() + 120000).toUTCString();
		const result = await renderedService(503, { retryAfter: deadline }).fetch(
			"https://example.com/",
		);
		if (result.type !== "rateLimited") throw new Error("Missing rate limit");
		expect(result.retryAfterMs).toBeGreaterThanOrEqual(Date.parse(deadline) - Date.now());
		await expect(
			renderedService(429, { retryAfter: "9".repeat(400) }).fetch("https://example.com/"),
		).resolves.toMatchObject({
			type: "blocked",
			statusCode: 429,
			reason: expect.stringContaining("Retry-After"),
		});
	});
	test("honors short HTTP-date retry-after values instead of forcing the max delay", async () => {
		const retryAfterAt = new Date(Date.now() + 5_000).toUTCString();
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response("", {
						status: 429,
						headers: { "retry-after": retryAfterAt },
					}),
			},
		});

		const result = await service.fetch("https://example.com/rate-limited");

		expect(result.type).toBe("rateLimited");
		if (result.type !== "rateLimited") {
			throw new Error("Expected rate-limited result");
		}
		expect(result.retryAfterMs).toBeLessThan(10_000);
		expect(result.retryAfterMs).toBeGreaterThan(0);
	});

	test("measures contentLength from the decoded response body instead of the header value", async () => {
		const content =
			"<html><body><main>This body is longer than the compressed header would imply.</main></body></html>";
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response(content, {
						status: 200,
						headers: {
							"content-type": "text/html",
							"content-length": "12",
							"content-encoding": "gzip",
						},
					}),
			},
		});

		const result = await service.fetch("https://example.com/decoded");

		expect(result.type).toBe("success");
		if (result.type !== "success") {
			throw new Error("Expected successful static fetch result");
		}
		expect(result.contentLength).toBe(Buffer.byteLength(content, "utf8"));
	});

	test("HTML decoding follows byte marks, transport charset and document declarations in order", async () => {
		const latin = Buffer.from("<meta charset=windows-1252><main>Café</main>", "latin1");
		const utf8 = "<meta charset=windows-1252><main>雪</main>";
		for (const [bytes, contentType, expected] of [
			[latin, "text/html", latin.toString("latin1")],
			[Buffer.from(utf8), "text/html;charset=UTF-8", utf8],
			[Buffer.from(utf8), "text/html; charset = 'UTF-8'", utf8],
			[Buffer.from(`\ufeff${utf8}`), "text/html;charset=windows-1252", utf8],
			[
				Buffer.from('{"example":"<meta charset=windows-1252>雪"}'),
				"application/json",
				'{"example":"<meta charset=windows-1252>雪"}',
			],
		] as const) {
			const service = createFetchService({
				httpClient: {
					fetch: async () => new Response(bytes, { headers: { "content-type": contentType } }),
				},
			});
			expect(await service.fetch("https://example.com/")).toMatchObject({
				type: "success",
				content: expected,
				contentLength: bytes.length,
			});
		}
	});
	test("decodes static documents with their declared charset", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response(new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80]), {
						headers: { "content-type": 'text/html; charset="windows-1252"' },
					}),
			},
		});

		const result = await service.fetch("https://example.com/encoded");

		expect(result).toMatchObject({ type: "success", content: "Café €" });
	});

	test("falls back to replacement-mode UTF-8 for unsupported charset labels", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response(new TextEncoder().encode("snowman: ☃"), {
						headers: { "content-type": "text/html; charset=not-a-real-charset" },
					}),
			},
		});

		const result = await service.fetch("https://example.com/fallback-charset");

		expect(result).toMatchObject({ type: "success", content: "snowman: ☃" });
	});

	test("preserves static PDF response bytes instead of text-decoding them", async () => {
		const pdfBytes = new Uint8Array([
			0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0xff, 0x00,
		]);
		const releasePdfWork = mock(() => undefined);
		const acquirePdfWork = mock(async () => releasePdfWork);
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response(pdfBytes, {
						status: 200,
						headers: { "content-type": "Application/PDF; charset=binary" },
					}),
			},
			acquirePdfWork,
		});

		const result = await service.fetch("https://example.com/file.pdf");

		expect(result.type).toBe("success");
		if (result.type !== "success") {
			throw new Error("Expected successful PDF fetch result");
		}
		expect(Buffer.isBuffer(result.content)).toBe(true);
		expect(result.content).toEqual(Buffer.from(pdfBytes));
		expect(result.contentLength).toBe(pdfBytes.byteLength);
		expect(acquirePdfWork).toHaveBeenCalledTimes(1);
		expect(result.releasePdfWork).toBe(releasePdfWork);
		result.releasePdfWork?.();
	});

	test("rejects unsupported static response types before buffering", async () => {
		let bodyRead = false;
		const response = new Response("installer bytes", {
			status: 200,
			headers: { "content-type": "application/x-msdownload" },
		});
		response.arrayBuffer = async () => {
			bodyRead = true;
			return new ArrayBuffer(0);
		};
		const service = createFetchService({ httpClient: { fetch: async () => response } });

		const result = await service.fetch("https://example.com/download");

		expect(result).toEqual({
			type: "unsupported",
			statusCode: 200,
			contentType: "application/x-msdownload",
		});
		expect(bodyRead).toBe(false);
	});

	test("rejects unsupported dynamic response types", async () => {
		const httpFetch = mock(async () => new Response("should not be called"));
		const service = createFetchService({
			httpClient: { fetch: httpFetch },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({
					type: "unsupported",
					statusCode: 200,
					contentType: "application/octet-stream",
				}),
			},
		});

		const result = await service.fetch("https://example.com/download");

		expect(result).toEqual({
			type: "unsupported",
			statusCode: 200,
			contentType: "application/octet-stream",
		});
		expect(httpFetch).not.toHaveBeenCalled();
	});

	test("admits script-heavy HTML above 1 MiB without truncating it", async () => {
		const html = `<html><script>${" ".repeat(1536 * 1024)}</script><body>Video details</body></html>`;
		const service = createFetchService({
			httpClient: {
				fetch: async () => new Response(html, { headers: { "content-type": "text/html" } }),
			},
		});
		const result = await service.fetch("https://example.com/video");
		expect(result).toMatchObject({
			type: "success",
			content: html,
		});
	});

	test("rejects declared oversized static responses before buffering", async () => {
		let textRead = false;
		const response = new Response("unused", {
			status: 200,
			headers: {
				"content-type": "text/html",
				"content-length": String(REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES + 1),
			},
		});
		response.text = async () => {
			textRead = true;
			return "unused";
		};
		const service = createFetchService({
			httpClient: {
				fetch: async () => response,
			},
		});

		const result = await service.fetch("https://example.com/too-large");

		expect(result).toMatchObject({
			type: "blocked",
			statusCode: 200,
		});
		expect(textRead).toBe(false);
	});

	test("retains the larger PDF acquisition budget", async () => {
		const pdf = Buffer.from("%PDF-small-body");
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response(pdf, {
						headers: {
							"content-type": "application/pdf",
							"content-length": String(REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES + 1),
						},
					}),
			},
		});

		const result = await service.fetch("https://example.com/document.pdf");

		expect(result).toMatchObject({
			type: "success",
			contentType: "application/pdf",
		});
	});

	test("rejects PDFs beyond their dedicated acquisition budget", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response("unused", {
						headers: {
							"content-type": "application/pdf",
							"content-length": String(PDF_CONSTANTS.MAX_FILE_SIZE_MB * 1024 * 1024 + 1),
						},
					}),
			},
		});

		const result = await service.fetch("https://example.com/oversized.pdf");

		expect(result).toMatchObject({
			type: "blocked",
			statusCode: 200,
		});
	});

	test("classifies thrown static fetches as retryable transient failures", async () => {
		const service = createFetchService({
			httpClient: {
				fetch: async () => {
					throw new Error("socket reset");
				},
			},
		});

		const result = await service.fetch("https://example.com/socket-reset");

		expect(result).toMatchObject({
			type: "transientFailure",
			statusCode: 0,
		});
	});

	test("measures dynamic contentLength as the UTF-8 size of the rendered DOM", async () => {
		const content = "<html><body><main>Rendered DOM with multibyte text: ミク</main></body></html>";
		const service = renderedService(200, { content, title: "Dynamic" });

		const result = await service.fetch("https://example.com/dynamic");

		expect(result.type).toBe("success");
		if (result.type !== "success") {
			throw new Error("Expected successful dynamic fetch result");
		}
		expect(result.contentLength).toBe(Buffer.byteLength(content, "utf8"));
		expect(result.title).toBe("Dynamic");
	});

	test("carries the effective URL from static and dynamic acquisition", async () => {
		const staticResponse = new Response("<html><main>redirected</main></html>", {
			headers: { "content-type": "text/html" },
		});
		Object.defineProperty(staticResponse, "url", { value: "https://final.example/docs/" });
		const staticService = createFetchService({ httpClient: { fetch: async () => staticResponse } });
		const dynamicService = createFetchService({
			httpClient: { fetch: mock(async () => new Response("unused")) },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async () => ({
					type: "success",
					result: {
						content: "<html><main>dynamic</main></html>",
						effectiveUrl: "https://dynamic.example/final/",
						statusCode: 200,
						contentType: "text/html",
						title: "",
						description: "",
						xRobotsTag: null,
						retryAfter: null,
					},
				}),
			},
		});
		const requestUrl = "https://example.com/start";

		await expect(staticService.fetch(requestUrl)).resolves.toMatchObject({
			type: "success",
			effectiveUrl: "https://final.example/docs/",
		});
		await expect(dynamicService.fetch(requestUrl)).resolves.toMatchObject({
			type: "success",
			effectiveUrl: "https://dynamic.example/final/",
		});
	});

	test("rejects an unexpected unconditional 304 without retrying", async () => {
		const fetch = mock(async () => new Response(null, { status: 304 }));
		const service = createFetchService({ httpClient: { fetch } });

		await expect(service.fetch("https://example.com/first")).resolves.toMatchObject({
			type: "blocked",
			statusCode: 304,
			reason: "Received unexpected 304 for unconditional request to https://example.com/first",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("cancels classified error response bodies", async () => {
		let canceled = false;
		const service = createFetchService({
			httpClient: {
				fetch: async () =>
					new Response(
						new ReadableStream({
							cancel() {
								canceled = true;
							},
						}),
						{ status: 500 },
					),
			},
		});

		await service.fetch("https://example.com/error");

		expect(canceled).toBe(true);
	});

	test("a render timeout retains the last document status received before its body stalled", async () => {
		const service = createFetchService({
			deadlines: { renderMs: 20, documentMs: 100 },
			dynamicRenderer: {
				isEnabled: () => true,
				render: async (_url, signal, _navigation, onStatus) => {
					if (!signal || !onStatus) throw new Error("Missing render lifetime or status observer");
					onStatus(206);
					return new Promise((_, reject) => {
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
				},
			},
		});
		await expect(service.fetch("https://example.com/partial")).resolves.toEqual({
			type: "transientFailure",
			statusCode: 206,
		});
	});
	test("the document deadline cancels a stalled response body", async () => {
		const deadlines = { renderMs: 5, documentMs: 5 };
		let canceled = false;
		const stalledBody = new FetchService({
			httpClient: {
				fetch: async () =>
					new Response(
						new ReadableStream({
							pull: () => new Promise(() => {}),
							cancel() {
								canceled = true;
							},
						}),
						{ headers: { "content-type": "text/html" } },
					),
			},
			dynamicRenderer: disabledRenderer,
			logger: silentLogger,
			deadlines,
		});
		await expect(stalledBody.fetch("https://example.com/stalled")).resolves.toEqual({
			type: "transientFailure",
			statusCode: 200,
		});
		expect(canceled).toBe(true);
	});
	test.serial("rendering and static fallback have independent acquisition deadlines", async () => {
		vi.useFakeTimers();
		try {
			const acquire = (renderMs: number, fetchMs: number) =>
				createFetchService({
					deadlines: { renderMs: 20, documentMs: 20 },
					dynamicRenderer: {
						isEnabled: () => true,
						render: async (_url, signal) => {
							vi.advanceTimersByTime(renderMs);
							signal?.throwIfAborted();
							return { type: "staticFallback", reason: "renderer-unavailable" };
						},
					},
					httpClient: {
						fetch: async (request) => {
							vi.advanceTimersByTime(fetchMs);
							request.signal?.throwIfAborted();
							return successfulHtmlHttpClient.fetch(request);
						},
					},
				}).fetch("https://example.com/fallback");
			await expect(acquire(20, 0)).resolves.toMatchObject({
				type: "transientFailure",
				statusCode: 0,
			});
			await expect(acquire(19, 19)).resolves.toMatchObject({ type: "success" });
			await expect(acquire(19, 20)).resolves.toMatchObject({
				type: "transientFailure",
				statusCode: 0,
			});
		} finally {
			vi.useRealTimers();
		}
	});
	test("grants local networking only to the configured seed identity", async () => {
		const requests: Array<{ allowLocalhostOnInitialRequest?: boolean }> = [];
		const service = createFetchService({
			httpClient: {
				fetch: async (request) => {
					requests.push(request);
					return new Response("<html><main>local</main></html>", {
						headers: { "content-type": "text/html" },
					});
				},
			},
			localSeedUrl: "http://localhost:3000/",
		});

		await service.fetch("http://localhost:3000/");
		await service.fetch("http://localhost:3000/child");

		expect(requests[0]?.allowLocalhostOnInitialRequest).toBe(true);
		expect(requests[1]?.allowLocalhostOnInitialRequest).toBe(false);
	});
});
