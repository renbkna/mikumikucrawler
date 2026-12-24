import { describe, expect, mock, test } from "bun:test";
import { DefaultResolver, OutboundPolicyError, TooManyRedirectsError } from "../HttpClient.js";
import { clientFor } from "./clientFixture.js";

const START = "https://example.com/start";
const go = (location: string, status = 302, cookie?: string) =>
	new Response(null, {
		status,
		headers: { location, ...(cookie ? { "set-cookie": cookie } : {}) },
	});
/** A site whose first page leads to `location`, where the redirects end. */
const leadingTo = (location: string, status = 302) =>
	clientFor(({ url }) => (url === START ? go(location, status) : new Response("ok")));

test.each([
	["is refused before it is followed", {}],
	["is not handed to a browser either", { redirect: "manual" }],
] as const)("a redirect to a private address %s", async (_, mode) => {
	const resolver = new DefaultResolver(async () => [{ address: "93.184.216.34", family: 4 }]);
	const { client, urls } = clientFor(
		() => go("http://169.254.169.254/latest/meta-data/"),
		resolver,
	);

	const refused = client.fetch({ url: START, ...mode });
	await expect(refused).rejects.toThrow("Private or reserved IP address");
	await expect(refused).rejects.toBeInstanceOf(OutboundPolicyError);
	expect(urls()).toEqual([START]);
});

test("limits localhost capability to an explicitly marked first hop", async () => {
	const resolver = new DefaultResolver(async () => [{ address: "93.184.216.34", family: 4 }], true);
	const seed = clientFor(() => new Response("local seed"), resolver);
	const allowed = { allowLocalhostOnInitialRequest: true };

	const response = await seed.client.fetch({ url: "http://localhost:3000/", ...allowed });
	expect(await response.text()).toBe("local seed");
	await expect(seed.client.fetch({ url: "http://localhost:3000/" })).rejects.toThrow(
		"Localhost targets are not allowed",
	);

	const redirecting = clientFor(() => go("http://localhost/admin"), resolver);
	for (const url of [START, "http://localhost:3000/"]) {
		await expect(redirecting.client.fetch({ url, ...allowed })).rejects.toThrow(
			"Localhost targets are not allowed",
		);
	}
	expect(redirecting.urls()).toEqual([START, "http://localhost:3000/"]);
});

test("records an HTTP redirect even when its destination cannot resolve", async () => {
	const onRedirect = mock((_url: string) => {});
	const { client, urls } = clientFor(() => go("https://missing.example/final"), {
		resolveHost: async (hostname) => {
			if (hostname === "missing.example") throw new Error("unresolved");
			return ["93.184.216.34"];
		},
	});
	await expect(client.fetch({ url: START, onRedirect })).rejects.toThrow("unresolved");
	expect(onRedirect.mock.calls).toEqual([["https://missing.example/final"]]);
	expect(urls()).toEqual([START]);
});

// Servers often forget to escape a Location. Browsers ask for the bytes that they got.
test.each([
	["UTF-8", Buffer.from("/初音?q=é"), "https://example.com/%E5%88%9D%E9%9F%B3?q=%C3%A9"],
	["Latin-1", Buffer.from("/café", "latin1"), "https://example.com/caf%E9"],
	["UTF-8 in its host", Buffer.from("https://bücher.example/"), "https://xn--bcher-kva.example/"],
])("a Location in unescaped %s leads where a browser goes", async (_, bytes, destination) => {
	const { client, urls } = leadingTo(bytes.toString("latin1"));

	expect((await client.fetch({ url: START })).url).toBe(destination);
	expect(urls()).toEqual([START, destination]);
});

test("exposes the validated logical URL after redirects", async () => {
	const { client } = leadingTo("https://final.example/docs/");

	expect((await client.fetch({ url: START })).url).toBe("https://final.example/docs/");
});

test("hands a redirect to a controlled browser, which then asks for the destination itself", async () => {
	const { client, urls } = leadingTo("/final");
	const authorize = mock((_url: string) => {});

	const response = await client.fetch({ url: START, redirect: "manual", authorize });

	expect(response.status).toBe(302);
	expect(response.url).toBe(START);
	expect(response.headers.get("location")).toBe("https://example.com/final");
	expect(authorize.mock.calls.map(([url]) => url)).toEqual([START]);
	expect(urls()).toEqual([START]);
});

test("a refused redirect destination gets no request", async () => {
	const { client, urls } = leadingTo("https://other.example/");

	await expect(
		client.fetch({
			url: START,
			authorize: (url) => {
				if (url === "https://other.example/") throw new OutboundPolicyError(`denied ${url}`);
			},
		}),
	).rejects.toThrow("denied https://other.example/");
	expect(urls()).toEqual([START]);
});

test.each([300, 304, 305, 306])(
	"does not follow non-redirect %i responses with Location",
	async (status) => {
		const { client, urls } = clientFor(() => go("/unexpected", status));
		const onRedirect = mock((_url: string) => {});

		const response = await client.fetch({ url: START, onRedirect });

		expect(response.status).toBe(status);
		expect(urls()).toEqual([START]);
		expect(onRedirect).not.toHaveBeenCalled();
	},
);

test.each([{}, { redirect: "manual" }] as const)(
	"cancels the body of a redirect with %o",
	async (mode) => {
		const cancel = mock(() => {});
		const { client } = clientFor(({ url }) =>
			url === START
				? new Response(new ReadableStream({ cancel }), {
						status: 302,
						headers: { location: "/final" },
					})
				: new Response("ok"),
		);

		await client.fetch({ url: START, ...mode });

		expect(cancel).toHaveBeenCalledTimes(1);
	},
);

test("cross-origin redirects strip origin-bound headers", async () => {
	const { client, requests } = leadingTo("https://other.example/landing");

	await client.fetch({
		url: START,
		headers: {
			Authorization: "Bearer secret",
			"Proxy-Authorization": "Basic secret",
			Cookie: "session=secret",
			"X-Public": "kept",
		},
	});

	const [first, second] = requests;
	expect(first?.headers.get("authorization")).toBe("Bearer secret");
	expect(first?.headers.get("cookie")).toBe("session=secret");
	expect(second?.method).toBe("GET");
	expect(second?.headers.get("authorization")).toBeNull();
	expect(second?.headers.get("proxy-authorization")).toBeNull();
	expect(second?.headers.get("cookie")).toBeNull();
	expect(second?.headers.get("x-public")).toBe("kept");
	expect(second?.headers.get("host")).toBe("other.example");
	expect(requests).toHaveLength(2);
});

test.each([
	["GET", 302],
	["GET", 303],
	["HEAD", 302],
	["HEAD", 303],
] as const)("preserves crawler %s across %i redirects", async (method, status) => {
	const { client, requests } = leadingTo("/next", status);

	await client.fetch({ url: START, method });

	expect(requests.map((request) => request.method)).toEqual([method, method]);
});

test.each([
	["POST", 302, "GET"],
	["POST", 301, "GET"],
	["POST", 303, "GET"],
	["PUT", 303, "GET"],
	["PUT", 301, "PUT"],
	["POST", 307, "POST"],
	["PUT", 308, "PUT"],
] as const)(
	"a %s redirected with %i continues as %s, like a browser",
	async (method, status, expected) => {
		const { client, requests } = leadingTo("/next", status);

		await client.fetch({
			url: START,
			method,
			headers: { "content-type": "application/json" },
			body: new TextEncoder().encode('{"q":1}'),
		});

		const [first, second] = requests;
		expect(first?.method).toBe(method);
		expect(first?.init.body).toBeDefined();
		expect(second?.method).toBe(expected);
		const keepsBody = expected === method;
		expect(second?.init.body !== undefined).toBe(keepsBody);
		expect(second?.headers.has("content-type")).toBe(keepsBody);
	},
);

test("fails after the maximum redirect hop count", async () => {
	const { client, requests } = clientFor(({ url }) =>
		go(`/${Number(new URL(url).pathname.slice(1)) + 1}`),
	);

	await expect(client.fetch({ url: "https://example.com/0" })).rejects.toBeInstanceOf(
		TooManyRedirectsError,
	);
	// One initial request plus ten followed redirects.
	expect(requests).toHaveLength(11);
});

describe("a URL that comes back in a redirect chain", () => {
	/** A site whose answer depends on the whole request, as with logins and first visits. */
	function site(answer: (request: { path: string; method: string; cookie: string }) => Response) {
		const log: string[] = [];
		const { client } = clientFor(({ url, method, headers }) => {
			const path = new URL(url).pathname;
			const cookie = headers.get("cookie") ?? "";
			log.push(`${method} ${path} ${cookie}`.trim());
			return answer({ path, method, cookie });
		});
		return { client, log };
	}

	test("fails fast when the request is the same", async () => {
		const { client, log } = site(() => go("/"));
		await expect(client.fetch({ url: "https://example.com/" })).rejects.toBeInstanceOf(
			TooManyRedirectsError,
		);
		expect(log).toEqual(["GET /"]);
	});

	test("is requested again with the cookie that the first answer set", async () => {
		const { client, log } = site(({ cookie }) =>
			cookie ? new Response("welcome") : go("/", 302, "visitor=1; Path=/; HttpOnly"),
		);
		const response = await client.fetch({ url: "https://example.com/" });
		expect(await response.text()).toBe("welcome");
		expect(log).toEqual(["GET /", "GET / visitor=1"]);
	});

	test("is requested again after a session page set the cookie", async () => {
		const { client, log } = site(({ path, cookie }) => {
			if (path === "/session") return go("/", 302, "session=1; Path=/");
			return cookie ? new Response("welcome") : go("/session");
		});
		expect((await client.fetch({ url: "https://example.com/" })).status).toBe(200);
		expect(log).toEqual(["GET /", "GET /session", "GET / session=1"]);
	});

	test("is read after a form was posted to it", async () => {
		const { client, log } = site(({ method }) =>
			method === "POST" ? go("/form", 303) : new Response("thanks"),
		);
		const body = new TextEncoder().encode("name=miku");
		const response = await client.fetch({
			url: "https://example.com/form",
			method: "POST",
			body,
		});
		expect(await response.text()).toBe("thanks");
		expect(log).toEqual(["POST /form", "GET /form"]);
	});

	test("ends at the hop limit when every answer sets a new cookie", async () => {
		let visits = 0;
		const { client, log } = site(() => go("/", 302, `visit=${++visits}; Path=/`));
		await expect(client.fetch({ url: "https://example.com/" })).rejects.toBeInstanceOf(
			TooManyRedirectsError,
		);
		expect(log).toHaveLength(11);
	});

	test("ends at once when a cookie changes nothing", async () => {
		const { client, log } = site(() => go("/", 302, "visitor=1; Path=/"));
		await expect(client.fetch({ url: "https://example.com/" })).rejects.toBeInstanceOf(
			TooManyRedirectsError,
		);
		expect(log).toEqual(["GET /", "GET / visitor=1"]);
	});
});
