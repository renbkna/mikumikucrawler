import { expect, setDefaultTimeout, test } from "bun:test";
import type { CrawlEventEnvelope } from "../../shared/contracts/index.js";
import { config } from "../config/env.js";
import {
	crawlOptions,
	interruptedRoutes,
	page,
	redirect,
	SITE,
	settled,
	startScenario,
	storedPaths,
} from "./crawlFixture.js";
import { waitFor } from "./runtimeFixture.js";

// Whole crawls through real Chromium, which alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

test.each([429, 404, 200])(
	"Chromium consumes a JSON %i once and preserves its status and numeric text",
	async (status) => {
		const source = '{"id":9007199254740993,"other":4041,"message":"not found"}';
		const { manager, storage, requested } = startScenario({
			"/": () =>
				new Response(source, {
					status,
					headers: { "content-type": "application/json", "retry-after": "60" },
				}),
		});
		const id = crypto.randomUUID();
		manager.create(id, crawlOptions({ dynamic: true, respectRobots: false, contentOnly: true }));
		await settled(storage, id, "completed");
		expect(requested).toEqual(["/"]);
		expect(storage.repos.crawlItems.listResults(id)).toMatchObject([
			{ statusCode: status, outcome: status === 200 ? "success" : "failure", retries: 0 },
		]);
		if (status === 200)
			expect(Array.from(storage.repos.pages.iterateForExport(id), (row) => row.content)).toEqual([
				source,
			]);
	},
	15000,
);

test("overlapping crawls isolate browser storage and closing one leaves the other usable", async () => {
	const release = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	const { manager, storage } = startScenario({
		"/first": async () => {
			await opened.promise;
			return page(
				"First",
				'<script>localStorage.setItem("crawl","first");document.querySelector("main").textContent="renderedfirst"</script>',
			);
		},
		"/second": async () => {
			opened.resolve();
			await release.promise;
			return page(
				"Second",
				'<script>document.querySelector("main").textContent=localStorage.getItem("crawl")||"isolatedsecond"</script>',
			);
		},
	});
	const start = (id: string) =>
		manager.create(
			id,
			crawlOptions({ target: `${SITE}/${id}`, respectRobots: false, dynamic: true, maxPages: 1 }),
		);
	try {
		start("first");
		start("second");
		await waitFor(
			() => manager.hasLiveRuntime("first"),
			(live) => !live,
			15000,
		);
		expect(storage.repos.search.search("first", "renderedfirst", 1).count).toBe(1);
		expect(manager.hasLiveRuntime("second")).toBe(true);
		release.resolve();
		await settled(storage, "second", "completed");
		expect(storage.repos.search.search("second", "isolatedsecond", 1).count).toBe(1);
	} finally {
		release.resolve();
		await manager.shutdownAll();
		storage.close();
	}
}, 30000);

test("Chromium discovers a script-created link and indexes the rendered page", async () => {
	const { manager, storage, requested, eventStream } = startScenario({
		"/robots.txt": () => new Response("User-agent: *\nAllow: /"),
		"/": () => page("Home", '<script src="/app.js"></script>'),
		"/app.js": () =>
			new Response(
				`
				const anchor = document.createElement("a");
				anchor.href = "/rendered";
				anchor.textContent = "Visit";
				document.querySelector("main").append(anchor);
			`,
				{ headers: { "content-type": "application/javascript" } },
			),
		"/rendered": () =>
			page(
				"Child",
				'<script>document.querySelector("main").textContent = "chromium" + "result";</script>',
			),
	});
	const id = crypto.randomUUID();
	const events: CrawlEventEnvelope[] = [];
	eventStream.subscribe(id, (event) => events.push(event));
	try {
		manager.create(id, crawlOptions({ dynamic: true, maxPages: 2 }));
		await waitFor(
			() => manager.hasLiveRuntime(id),
			(live) => !live,
			25_000,
		);
		expect(events.find((event) => event.type === "crawl.started")?.payload.dynamicRendering).toBe(
			true,
		);
		expect(requested).toContain("/app.js");
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "crawl.log",
				payload: { level: "info", message: `[Browser] ${SITE}/rendered` },
			}),
		);
		expect(storedPaths(storage, id)).toEqual(["/", "/rendered"]);
		expect(
			storage.repos.search.search(id, "chromiumresult", 10).results.map((row) => row.url),
		).toEqual([`${SITE}/rendered`]);
		expect(events.at(-1)?.type).toBe("crawl.completed");
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
}, 30_000);

test("Chromium waits for readable content after consent and on a delayed app route", async () => {
	const html = (body: string) =>
		new Response(`<html><body>${body}</body></html>`, {
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	const { manager, storage, requested } = startScenario({
		"/robots.txt": () => new Response("User-agent: *\nAllow: /"),
		"/": () =>
			html(`
				<div>Before you continue<button>Accept all</button></div>
				<script>
					document.querySelector("button").onclick = () => {
						document.body.replaceChildren();
						setTimeout(() => { document.body.textContent = "Back"; }, 180);
						setTimeout(() => {
							document.body.innerHTML = '<main><a href="/app">Open article</a></main>';
						}, 350);
					};
				</script>
			`),
		"/app": () =>
			html(`
				<nav>Home</nav><div aria-busy="true">Fetching</div><main><span>Load</span><span>ing</span><span>.</span><span>.</span><span>.</span></main>
				<script>
					setTimeout(() => {
						const main = document.querySelector("main");
						main.textContent = "delayed" + "article";
						document.querySelector("[aria-busy]").remove();
					}, 350);
				</script>
			`),
	});
	const id = crypto.randomUUID();
	try {
		manager.create(id, crawlOptions({ dynamic: true, maxPages: 2 }));
		await waitFor(
			() => manager.hasLiveRuntime(id),
			(live) => !live,
			15_000,
		);
		expect(requested.filter((path) => path === "/" || path === "/app")).toEqual(["/", "/app"]);
		expect(storedPaths(storage, id)).toEqual(["/", "/app"]);
		expect(
			storage.repos.search.search(id, "delayedarticle", 10).results.map((row) => row.url),
		).toEqual([`${SITE}/app`]);
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
}, 20_000);

test.each([
	"",
	"<main>Loading...</main>",
	'<div role="status">Loading...</div><noscript>Enable javascript</noscript><main aria-busy="true">Fetching</main><span hidden>Inactive draft</span><template>Skeleton</template>',
])(
	"an app stuck at %j settles as one failure without refetching",
	async (placeholder) => {
		const { manager, storage, requested, eventStream } = startScenario({
			"/robots.txt": () => new Response("User-agent: *\nAllow: /"),
			"/": () =>
				new Response(`<body>${placeholder}<script>window.ready = false</script></body>`, {
					headers: { "content-type": "text/html" },
				}),
		});
		const id = crypto.randomUUID();
		const errors: string[] = [];
		eventStream.subscribe(id, (event) => {
			if (event.type === "crawl.log" && event.payload.level === "error")
				errors.push(event.payload.message);
		});
		try {
			manager.create(id, crawlOptions({ dynamic: true }));
			await waitFor(
				() => manager.hasLiveRuntime(id),
				(live) => !live,
				10_000,
			);
			expect(requested.filter((path) => path === "/")).toHaveLength(1);
			expect(errors).toEqual([`[Crawler] No usable page content: ${SITE}/`]);
			expect(storage.repos.crawlRuns.getById(id)?.counters).toMatchObject({
				failureCount: 1,
				successCount: 0,
			});
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	},
	15_000,
);

test("a browser history change updates link resolution without creating a redirect", async () => {
	const { manager, storage, requested } = startScenario({
		"/": () =>
			page(
				"Article",
				'<script>history.replaceState(null,"","/folder/")</script><a href="child">Child</a>',
			),
		"/folder/child": () => redirect("/article"),
		"/article": () => page("Child", "Hello"),
	});
	const id = crypto.randomUUID();
	try {
		manager.create(id, crawlOptions({ dynamic: true, respectRobots: false, maxPages: 2 }));
		await waitFor(
			() => manager.hasLiveRuntime(id),
			(live) => !live,
			15_000,
		);
		expect(requested).toContain("/folder/child");
		expect(storage.repos.crawlItems.listResults(id)[1]).toMatchObject({
			url: `${SITE}/folder/child`,
			redirectUrl: `${SITE}/article`,
			statusCode: 200,
		});
		expect(storage.repos.crawlItems.listResults(id)[0]).toMatchObject({
			url: `${SITE}/`,
			effectiveUrl: `${SITE}/folder/`,
			redirectUrl: null,
			statusCode: 200,
		});
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
}, 20_000);

test("visible navigation settles without a full blank-page wait and indexes only rendered article text", async () => {
	const { manager, storage, requested } = startScenario({
		"/": () =>
			new Response('<main><nav><a href="/article">Article</a></nav></main>', {
				headers: { "content-type": "text/html" },
			}),
		"/article": () =>
			page(
				"Updates",
				'<style>.gone{display:none}</style><span class="gone">csssecret</span><span hidden>hiddensecret</span><span>publictext</span>',
			),
	});
	const id = crypto.randomUUID();
	try {
		manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));
		await waitFor(
			() => manager.hasLiveRuntime(id),
			(live) => !live,
			15000,
		);
		expect(requested).toContain("/article");
		const [hub, article] = storage.repos.crawlItems.listResults(id);
		expect(hub).toMatchObject({ outcome: "skip", linksFound: 1 });
		expect(hub?.responseMs).toBeLessThan(3000);
		expect(article?.outcome).toBe("success");
		const pages = Array.from(storage.repos.pages.iterateForExport(id));
		expect(pages).toHaveLength(1);
		expect(pages[0]?.content).toContain("publictext");
		expect(pages[0]?.content).not.toContain("secret");
		expect(storage.repos.pages.getContentById(id, pages[0]?.id ?? 0)?.content).toContain(
			"csssecret",
		);
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
}, 20_000);

test.each([false, true])(
	"HTTP status survives broken body reads (rendering %p)",
	async (dynamic) => {
		const { manager, storage } = startScenario(interruptedRoutes);
		const id = crypto.randomUUID();
		try {
			manager.create(id, crawlOptions({ dynamic, respectRobots: false }));
			await waitFor(
				() => manager.hasLiveRuntime(id),
				(live) => !live,
				15000,
			);
			expect(storage.repos.crawlItems.listResults(id)).toEqual([
				expect.objectContaining({
					outcome: "failure",
					statusCode: 200,
					redirectUrl: `${SITE}/partial`,
					effectiveUrl: `${SITE}/partial`,
				}),
			]);
		} finally {
			await manager.shutdownAll();
			storage.close();
		}
	},
	20000,
);

test("a page script asks with its own Accept header and the crawler's identity", async () => {
	const { manager, storage } = startScenario({
		"/": () =>
			page(
				"App",
				`<script>
					fetch("/api", { headers: { Accept: "application/json" } })
						.then((response) => response.json())
						.then(({ text }) => { document.querySelector("h1").textContent = text; });
				</script>`,
			),
		// Negotiates like many frameworks: anything that does not ask for JSON gets the HTML shell.
		"/api": ({ headers }) =>
			headers.get("accept") === "application/json"
				? Response.json({ text: `loaded by ${headers.get("user-agent")}` })
				: page("Shell", "not data"),
	});
	const id = crypto.randomUUID();
	try {
		manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));
		await settled(storage, id, "completed", 15_000);
		expect(Array.from(storage.repos.pages.iterateForExport(id), (row) => row.content)).toEqual([
			expect.stringContaining(`loaded by ${config.userAgent}`),
		]);
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
});
