import { describe, expect, mock, test } from "bun:test";
import { lookup } from "node:dns/promises";
import {
	DefaultResolver,
	OutboundPolicyError,
	PinnedHttpClient,
	type Resolver,
} from "../HttpClient.js";

describe("outbound HTTP contract", () => {
	test("allows public hostnames resolved by injected lookup", async () => {
		const resolver = new DefaultResolver(
			mock(async () => [{ address: "93.184.216.34", family: 4 }]) as never,
		);

		await expect(resolver.resolveHost("example.com")).resolves.toEqual(["93.184.216.34"]);
	});

	test("coalesces concurrent lookups for the same hostname", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const lookup = mock(async () => {
			await gate;
			return [{ address: "93.184.216.34", family: 4 }];
		});
		const resolver = new DefaultResolver(lookup as never);

		const first = resolver.resolveHost("example.com");
		const second = resolver.resolveHost("example.com");
		await Bun.sleep(0);

		expect(lookup).toHaveBeenCalledTimes(1);
		release();
		await expect(Promise.all([first, second])).resolves.toEqual([
			["93.184.216.34"],
			["93.184.216.34"],
		]);
	});

	test("aborted DNS waiters return promptly and cannot populate the cache", async () => {
		let release!: (records: Array<{ address: string; family: number }>) => void;
		const lookup = mock(
			() =>
				new Promise<Array<{ address: string; family: number }>>((resolve) => {
					release = resolve;
				}),
		);
		const resolver = new DefaultResolver(lookup);
		const controller = new AbortController();
		const pending = resolver.resolveHost("aborted.example", { signal: controller.signal });
		controller.abort(new Error("request deadline"));

		await expect(pending).rejects.toThrow("request deadline");
		release([{ address: "93.184.216.34", family: 4 }]);
		await Bun.sleep(0);
		const second = resolver.resolveHost("aborted.example");
		expect(lookup).toHaveBeenCalledTimes(2);
		release([{ address: "93.184.216.35", family: 4 }]);
		await expect(second).resolves.toEqual(["93.184.216.35"]);
	});

	test("does not expose mutable cached DNS answers", async () => {
		const resolver = new DefaultResolver(
			mock(async () => [{ address: "93.184.216.34", family: 4 }]) as never,
		);

		const first = await resolver.resolveHost("example.com");
		expect(Object.isFrozen(first)).toBe(true);
		expect(Reflect.set(first, 0, "127.0.0.1")).toBe(false);
		await expect(resolver.resolveHost("example.com")).resolves.toEqual(["93.184.216.34"]);
	});

	test("blocks mixed DNS answers containing a private IP", async () => {
		const resolver = new DefaultResolver(
			mock(async () => [
				{ address: "93.184.216.34", family: 4 },
				{ address: "10.0.0.5", family: 4 },
			]) as never,
		);

		await expect(resolver.resolveHost("mixed.example")).rejects.toThrow("private or reserved IP");
	});

	test("blocks direct private IP targets", async () => {
		const resolver = new DefaultResolver();
		const denial = resolver.resolveHost("127.0.0.1");
		await expect(denial).rejects.toBeInstanceOf(OutboundPolicyError);
		await expect(denial).rejects.toThrow("Private or reserved IP");
	});

	test("allows localhost when allowLocalhost is true", async () => {
		const resolver = new DefaultResolver(lookup, true);
		await expect(resolver.resolveHost("localhost", { allowLocalhost: true })).resolves.toEqual([
			"127.0.0.1",
		]);
	});

	test("blocks localhost when allowLocalhost is false", async () => {
		const resolver = new DefaultResolver(lookup, false);
		await expect(resolver.resolveHost("localhost")).rejects.toThrow(
			"Localhost targets are not allowed",
		);
	});

	test("pins fetches to the resolved IP while preserving host header and TLS server name", async () => {
		const resolver: Resolver = {
			assertPublicHostname: async () => {},
			resolveHost: async () => ["93.184.216.34"],
		};
		const fetchMock = mock(async () => new Response("ok"));
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		const { signal } = new AbortController();
		await httpClient.fetch({
			signal,
			url: "https://example.com/docs",
			headers: { Accept: "text/html" },
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit & { tls?: { serverName?: string } },
		];
		expect(url).toBe("https://93.184.216.34/docs");
		expect(new Headers(init.headers).get("host")).toBe("example.com");
		expect(init.tls?.serverName).toBe("example.com");
		expect(init.redirect).toBe("manual");
		expect(init.signal).toBe(signal);
	});

	test("preserves secure-prefixed browser cookies on the initial HTTPS request", async () => {
		const resolver: Resolver = {
			assertPublicHostname: async () => {},
			resolveHost: async () => ["93.184.216.34"],
		};
		const fetchMock = mock(async (_url: string, init?: RequestInit) => {
			expect(new Headers(init?.headers).get("cookie")).toBe("__Host-session=secret");
			return new Response("ok");
		});

		await new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch).fetch({
			url: "https://example.com/private",
			headers: { Cookie: "__Host-session=secret" },
		});
	});

	test("rejects non-http protocols before resolving or fetching", async () => {
		const resolver: Resolver = {
			assertPublicHostname: mock(async () => {}),
			resolveHost: mock(async () => ["93.184.216.34"]),
		};
		const fetchMock = mock(async () => new Response("ok"));
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await expect(
			httpClient.fetch({
				url: "ftp://example.com/file",
			}),
		).rejects.toThrow("Only HTTP and HTTPS URLs are supported");
		expect(resolver.resolveHost).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("re-validates redirect targets before following them", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async (hostname) => {
				if (hostname === "169.254.169.254") {
					throw new Error("Private or reserved IP address: 169.254.169.254");
				}
			},
		};
		const fetchMock = mock(
			async () =>
				new Response(null, {
					status: 302,
					headers: {
						location: "http://169.254.169.254/latest/meta-data/",
					},
				}),
		);
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await expect(
			httpClient.fetch({
				url: "https://example.com/start",
			}),
		).rejects.toThrow("Private or reserved IP address");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("records an HTTP redirect even when its destination cannot resolve", async () => {
		const onRedirect = mock(() => undefined);
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {
				throw new Error("unresolved");
			},
		};
		const fetch = mock(
			async () =>
				new Response(null, { status: 302, headers: { location: "https://missing.example/final" } }),
		);
		const client = new PinnedHttpClient(resolver, fetch as unknown as typeof globalThis.fetch);
		await expect(client.fetch({ url: "https://example.com/start", onRedirect })).rejects.toThrow(
			"unresolved",
		);
		expect(onRedirect).toHaveBeenCalledWith("https://missing.example/final");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("exposes the validated logical URL after redirects", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string) =>
			url.includes("/start")
				? new Response(null, {
						status: 302,
						headers: { location: "https://final.example/docs/" },
					})
				: new Response("ok"),
		);
		const client = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		const response = await client.fetch({ url: "https://example.com/start" });

		expect(response.url).toBe("https://final.example/docs/");
	});

	test("hands a redirect to a controlled browser, which then asks for the destination itself", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: mock(async () => {}),
		};
		const fetchMock = mock(
			async () => new Response(null, { status: 302, headers: { location: "/final" } }),
		);
		const authorize = mock(async (_url: string) => {});
		const client = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		const response = await client.fetch({
			url: "https://example.com/start",
			redirect: "manual",
			authorize,
		});

		expect(response.status).toBe(302);
		expect(response.url).toBe("https://example.com/start");
		expect(response.headers.get("location")).toBe("https://example.com/final");
		expect(authorize.mock.calls.map(([url]) => url)).toEqual(["https://example.com/start"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("asks for permission after the address lookup, so nothing delays an allowed request", async () => {
		const events: string[] = [];
		const resolver: Resolver = {
			resolveHost: async (hostname) => {
				events.push(`resolve ${hostname}`);
				return ["93.184.216.34"];
			},
			assertPublicHostname: async () => {},
		};
		const client = new PinnedHttpClient(resolver, (async (_url: string, init: RequestInit) => {
			const host = new Headers(init.headers).get("host");
			events.push(`request ${host}`);
			return host === "example.com"
				? new Response(null, { status: 302, headers: { location: "https://other.example/" } })
				: new Response("ok");
		}) as unknown as typeof fetch);
		await client.fetch({
			url: "https://example.com/start",
			authorize: (url) => {
				events.push(`authorize ${url}`);
			},
		});
		expect(events).toEqual([
			"resolve example.com",
			"authorize https://example.com/start",
			"request example.com",
			"resolve other.example",
			"authorize https://other.example/",
			"request other.example",
		]);
	});

	test("a refused redirect destination gets no request", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string) =>
			url.includes("/start")
				? new Response(null, { status: 302, headers: { location: "https://other.example/" } })
				: new Response("must not run"),
		);
		const client = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await expect(
			client.fetch({
				url: "https://example.com/start",
				authorize: (url) => {
					if (url === "https://other.example/")
						throw new OutboundPolicyError("crawl-policy", `denied ${url}`);
				},
			}),
		).rejects.toThrow("denied https://other.example/");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("carries redirect response cookies into the next eligible request", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string, init?: RequestInit) => {
			if (url.includes("/start")) {
				return new Response(null, {
					status: 302,
					headers: { location: "/final", "set-cookie": "redirect=kept; Path=/; HttpOnly" },
				});
			}
			expect(new Headers(init?.headers).get("cookie")).toBe("redirect=kept");
			return new Response("ok");
		});
		const client = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await client.fetch({ url: "https://example.com/start" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	for (const status of [300, 304, 305, 306]) {
		test(`does not follow non-redirect ${status} responses with Location`, async () => {
			const resolver: Resolver = {
				resolveHost: async () => ["93.184.216.34"],
				assertPublicHostname: mock(async () => {}),
			};
			const fetchMock = mock(
				async () => new Response(null, { status, headers: { location: "/unexpected" } }),
			);
			const client = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

			const response = await client.fetch({ url: "https://example.com/start" });

			expect(response.status).toBe(status);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(resolver.assertPublicHostname).not.toHaveBeenCalled();
		});
	}

	test("cancels redirect bodies before following the next hop", async () => {
		let canceled = false;
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string) => {
			if (!url.includes("/start")) return new Response("ok");
			return new Response(
				new ReadableStream({
					cancel() {
						canceled = true;
					},
				}),
				{ status: 302, headers: { location: "/final" } },
			);
		});
		const client = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await client.fetch({ url: "https://example.com/start" });

		expect(canceled).toBe(true);
	});

	test("limits localhost capability to an explicitly marked first hop", async () => {
		const resolveHost = mock(async (hostname: string, options?: { allowLocalhost?: boolean }) => {
			if (hostname === "localhost" && options?.allowLocalhost !== true) {
				throw new Error("Localhost targets are not allowed");
			}
			return [hostname === "localhost" ? "127.0.0.1" : "93.184.216.34"];
		});
		const resolver: Resolver = {
			resolveHost,
			assertPublicHostname: async (hostname) => {
				if (hostname === "localhost") throw new Error("Localhost targets are not allowed");
			},
		};
		const seedClient = new PinnedHttpClient(
			resolver,
			mock(async () => new Response("local seed")) as unknown as typeof fetch,
		);

		await expect(
			seedClient.fetch({
				url: "http://localhost:3000/",
				allowLocalhostOnInitialRequest: true,
			}),
		).resolves.toBeInstanceOf(Response);

		const redirectClient = new PinnedHttpClient(
			resolver,
			mock(
				async () =>
					new Response(null, { status: 302, headers: { location: "http://localhost/admin" } }),
			) as unknown as typeof fetch,
		);
		await expect(
			redirectClient.fetch({
				url: "https://example.com/start",
				allowLocalhostOnInitialRequest: true,
			}),
		).rejects.toThrow("Localhost targets are not allowed");
	});

	test("cross-origin redirects strip origin-bound headers", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string) =>
			url.includes("/start")
				? new Response(null, {
						status: 302,
						headers: { location: "https://other.example/landing" },
					})
				: new Response("ok"),
		);
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await httpClient.fetch({
			url: "https://example.com/start",
			headers: {
				Authorization: "Bearer secret",
				Cookie: "session=secret",
				"X-Public": "kept",
			},
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		const [, secondInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
		const secondHeaders = new Headers(secondInit.headers);
		expect(secondInit.method).toBe("GET");
		expect(secondHeaders.get("authorization")).toBeNull();
		expect(secondHeaders.get("cookie")).toBeNull();
		expect(secondHeaders.get("x-public")).toBe("kept");
		expect(secondHeaders.get("host")).toBe("other.example");
	});

	test.each([
		["GET", 302],
		["GET", 303],
		["HEAD", 302],
		["HEAD", 303],
	] as const)("preserves crawler %s across %i redirects", async (method, status) => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string) =>
			url.endsWith("/start")
				? new Response(null, {
						status,
						headers: { location: "/next" },
					})
				: new Response("ok"),
		);
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await httpClient.fetch({
			url: "https://example.com/start",
			method,
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		const [, secondInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
		expect(secondInit.method).toBe(method);
	});

	for (const [method, status, expected] of [
		["POST", 302, "GET"],
		["POST", 301, "GET"],
		["POST", 303, "GET"],
		["PUT", 303, "GET"],
		["PUT", 301, "PUT"],
		["POST", 307, "POST"],
		["PUT", 308, "PUT"],
	] as const) {
		test(`a ${method} redirected with ${status} continues as ${expected}, like a browser`, async () => {
			const resolver: Resolver = {
				resolveHost: async () => ["93.184.216.34"],
				assertPublicHostname: async () => {},
			};
			const fetchMock = mock(async (url: string) =>
				url.endsWith("/start")
					? new Response(null, { status, headers: { location: "/next" } })
					: new Response("ok"),
			);
			const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

			await httpClient.fetch({
				url: "https://example.com/start",
				method,
				headers: { "content-type": "application/json" },
				body: new TextEncoder().encode('{"q":1}'),
			});

			const [, firstInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
			const [, secondInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
			expect(firstInit.method).toBe(method);
			expect(firstInit.body).toBeDefined();
			expect(secondInit.method).toBe(expected);
			const keepsBody = expected === method;
			expect(secondInit.body !== undefined).toBe(keepsBody);
			expect(new Headers(secondInit.headers).has("content-type")).toBe(keepsBody);
		});
	}

	test("fails fast on redirect loops instead of following forever", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(
			async () =>
				new Response(null, {
					status: 302,
					headers: {
						location: "https://example.com/start",
					},
				}),
		);
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await expect(
			httpClient.fetch({
				url: "https://example.com/start",
			}),
		).rejects.toThrow("Redirect loop detected");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	describe("a URL that comes back in a redirect chain", () => {
		/** A site whose answer depends on the whole request, as with logins and first visits. */
		function site(answer: (request: { path: string; method: string; cookie: string }) => Response) {
			const requests: string[] = [];
			const fetchMock = async (url: string, init?: RequestInit) => {
				const request = {
					path: new URL(url).pathname,
					method: init?.method ?? "GET",
					cookie: new Headers(init?.headers).get("cookie") ?? "",
				};
				requests.push(`${request.method} ${request.path} ${request.cookie}`.trim());
				return answer(request);
			};
			const resolver: Resolver = {
				resolveHost: async () => ["93.184.216.34", "93.184.216.35"],
				assertPublicHostname: async () => {},
			};
			return {
				requests,
				client: new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch),
			};
		}
		const go = (location: string, status = 302, cookie?: string) =>
			new Response(null, {
				status,
				headers: { location, ...(cookie ? { "set-cookie": cookie } : {}) },
			});

		test("is requested again with the cookie that the first answer set", async () => {
			const { client, requests } = site(({ cookie }) =>
				cookie ? new Response("welcome") : go("/", 302, "visitor=1; Path=/"),
			);
			const response = await client.fetch({ url: "https://example.com/" });
			expect(await response.text()).toBe("welcome");
			expect(requests).toEqual(["GET /", "GET / visitor=1"]);
		});

		test("is requested again after a session page set the cookie", async () => {
			const { client, requests } = site(({ path, cookie }) => {
				if (path === "/session") return go("/", 302, "session=1; Path=/");
				return cookie ? new Response("welcome") : go("/session");
			});
			expect((await client.fetch({ url: "https://example.com/" })).status).toBe(200);
			expect(requests).toEqual(["GET /", "GET /session", "GET / session=1"]);
		});

		test("is read after a form was posted to it", async () => {
			const { client, requests } = site(({ method }) =>
				method === "POST" ? go("/form", 303) : new Response("thanks"),
			);
			const body = new TextEncoder().encode("name=miku");
			const response = await client.fetch({
				url: "https://example.com/form",
				method: "POST",
				body,
			});
			expect(await response.text()).toBe("thanks");
			expect(requests).toEqual(["POST /form", "GET /form"]);
		});

		test("ends at the hop limit when every answer sets a new cookie", async () => {
			let visits = 0;
			const { client, requests } = site(() => go("/", 302, `visit=${++visits}; Path=/`));
			await expect(client.fetch({ url: "https://example.com/" })).rejects.toThrow(
				"Too many redirects",
			);
			expect(requests).toHaveLength(11);
		});

		test("ends at once when a cookie changes nothing", async () => {
			const { client, requests } = site(() => go("/", 302, "visitor=1; Path=/"));
			await expect(client.fetch({ url: "https://example.com/" })).rejects.toThrow(
				"Redirect loop detected",
			);
			expect(requests).toEqual(["GET /", "GET / visitor=1"]);
		});
	});

	test("fails after the maximum redirect hop count", async () => {
		const resolver: Resolver = {
			resolveHost: async () => ["93.184.216.34"],
			assertPublicHostname: async () => {},
		};
		const fetchMock = mock(async (url: string) => {
			const current = new URL(url);
			const currentHop = Number.parseInt(current.pathname.slice(1) || "0", 10);
			return new Response(null, {
				status: 302,
				headers: {
					location: `https://example.com/${currentHop + 1}`,
				},
			});
		});
		const httpClient = new PinnedHttpClient(resolver, fetchMock as unknown as typeof fetch);

		await expect(
			httpClient.fetch({
				url: "https://example.com/0",
			}),
		).rejects.toThrow("Too many redirects");
		// One initial request plus ten followed redirects.
		expect(fetchMock).toHaveBeenCalledTimes(11);
	});
});

test("address fallback stops at the first response and preserves redirects without Location", async () => {
	const resolver: Resolver = {
		resolveHost: async () => ["192.0.2.1", "192.0.2.2", "192.0.2.3"],
		assertPublicHostname: async () => {},
	};
	const calls: string[] = [];
	const fetch = async (url: string, options: RequestInit) => {
		calls.push(url);
		expect(new Headers(options.headers).get("host")).toBe("example.com:8080");
		if (calls.length === 1) throw new Error("unavailable");
		return new Response(null, { status: 302 });
	};
	const response = await new PinnedHttpClient(
		resolver,
		fetch as unknown as typeof globalThis.fetch,
	).fetch({ url: "http://example.com:8080/a" });
	expect(calls).toEqual(["http://192.0.2.1:8080/a", "http://192.0.2.2:8080/a"]);
	expect(response.status).toBe(302);
	expect(response.url).toBe("http://example.com:8080/a");
});
