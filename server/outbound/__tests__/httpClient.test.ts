import { expect, mock, test } from "bun:test";
import { PinnedHttpClient, type Resolver } from "../HttpClient.js";
import { clientFor } from "./clientFixture.js";

test("pins fetches to the resolved IP while preserving host header and TLS server name", async () => {
	const { client, requests } = clientFor(() => new Response("ok"));
	const { signal } = new AbortController();

	await client.fetch({
		signal,
		url: "https://example.com/docs",
		headers: { Accept: "text/html" },
	});

	expect(requests).toHaveLength(1);
	expect(requests[0]?.pinnedUrl).toBe("https://93.184.216.34/docs");
	expect(requests[0]?.headers.get("host")).toBe("example.com");
	expect(requests[0]?.headers.get("accept")).toBe("text/html");
	expect(requests[0]?.init.tls?.serverName).toBe("example.com");
	expect(requests[0]?.init.redirect).toBe("manual");
	expect(requests[0]?.init.signal).toBe(signal);
});

test("preserves secure-prefixed browser cookies on the initial HTTPS request", async () => {
	const { client, requests } = clientFor(() => new Response("ok"));

	await client.fetch({
		url: "https://example.com/private",
		headers: { Cookie: "__Host-session=secret" },
	});

	expect(requests[0]?.headers.get("cookie")).toBe("__Host-session=secret");
});

test("rejects non-http protocols before resolving or fetching", async () => {
	const resolveHost = mock(async () => ["93.184.216.34"]);
	const { client, requests } = clientFor(() => new Response("ok"), { resolveHost });

	await expect(client.fetch({ url: "ftp://example.com/file" })).rejects.toThrow(
		"Only HTTP and HTTPS URLs are supported",
	);
	expect(resolveHost).not.toHaveBeenCalled();
	expect(requests).toEqual([]);
});

test("asks for permission after the address lookup, so nothing delays an allowed request", async () => {
	const events: string[] = [];
	const resolver: Resolver = {
		resolveHost: async (hostname) => {
			events.push(`resolve ${hostname}`);
			return ["93.184.216.34"];
		},
	};
	const { client } = clientFor(({ url }) => {
		events.push(`request ${url}`);
		return url === "https://example.com/start"
			? new Response(null, { status: 302, headers: { location: "https://other.example/" } })
			: new Response("ok");
	}, resolver);
	await client.fetch({
		url: "https://example.com/start",
		authorize: (url) => {
			events.push(`authorize ${url}`);
		},
	});
	expect(events).toEqual([
		"resolve example.com",
		"authorize https://example.com/start",
		"request https://example.com/start",
		"resolve other.example",
		"authorize https://other.example/",
		"request https://other.example/",
	]);
});

test("address fallback stops at the first response and preserves redirects without Location", async () => {
	const { client, requests } = clientFor(
		({ pinnedUrl }) => {
			if (pinnedUrl.includes("192.0.2.1")) throw new Error("unavailable");
			return new Response(null, { status: 302 });
		},
		{ resolveHost: async () => ["192.0.2.1", "192.0.2.2", "192.0.2.3"] },
	);
	const response = await client.fetch({ url: "http://example.com:8080/a" });
	expect(requests.map(({ pinnedUrl }) => pinnedUrl)).toEqual([
		"http://192.0.2.1:8080/a",
		"http://192.0.2.2:8080/a",
	]);
	expect(requests.map(({ headers }) => headers.get("host"))).toEqual([
		"example.com:8080",
		"example.com:8080",
	]);
	expect(response.status).toBe(302);
	expect(response.url).toBe("http://example.com:8080/a");
});

test.each([
	["a POST that may have arrived is not sent again", "POST", false, 1],
	["a GET is sent to the next address", "GET", false, 2],
	["a POST that no server accepted is sent to the next address", "POST", true, 2],
] as const)("%s after a failed connection", async (_, method, refused, tries) => {
	let received = 0;
	const hangingUp = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket) {
				received++;
				socket.end();
			},
		},
	});
	try {
		const server = `http://127.0.0.1:${refused ? 1 : hangingUp.port}/`;
		const send = mock((_url: string, init: RequestInit) => fetch(server, init));
		const resolver = { resolveHost: async () => ["93.184.216.34", "93.184.216.35"] };
		const body = method === "POST" ? { method, body: new Uint8Array([1]) } : {};
		await expect(
			new PinnedHttpClient(resolver, send).fetch({ url: "http://example.com/order", ...body }),
		).rejects.toMatchObject({ code: refused ? "ECONNREFUSED" : "ECONNRESET" });
		expect(send).toHaveBeenCalledTimes(tries);
		expect(received).toBe(refused ? 0 : tries);
	} finally {
		hangingUp.stop(true);
	}
});
