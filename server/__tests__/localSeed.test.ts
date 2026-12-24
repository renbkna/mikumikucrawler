import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { DefaultResolver, PinnedHttpClient } from "../outbound/HttpClient.js";
import { CrawlManager } from "../runtime/CrawlManager.js";
import { EventStream } from "../runtime/EventStream.js";
import { crawlOptions, link, page, redirect, type SiteRoutes, settled } from "./crawlFixture.js";
import { silentLogger } from "./runtimeFixture.js";
import { createInMemoryStorage } from "./storageFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

/** A site on this machine, whose first page is the one that the crawl may read there. */
const routes: SiteRoutes = {
	"/robots.txt": () => new Response("User-agent: *\nDisallow:"),
	"/": () => page("Local draft", link("/admin")),
	"/moved": () => redirect("/admin"),
	"/admin": () => page("Admin", "secrets"),
};
let requested: string[] = [];
const site = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: async ({ url, headers }) => {
		const { pathname } = new URL(url);
		requested.push(pathname);
		return (await routes[pathname]?.({ headers })) ?? new Response("not found", { status: 404 });
	},
});
afterAll(() => site.stop(true));

/** Crawls a page of the site with nothing replaced, and returns its result and all requests. */
async function crawlSeed(path: string, dynamic: boolean, allowLocalhostSeed: boolean) {
	requested = [];
	const storage = createInMemoryStorage();
	const manager = new CrawlManager({
		logger: silentLogger,
		repos: storage.repos,
		eventStream: new EventStream(),
		httpClient: new PinnedHttpClient(new DefaultResolver(undefined, true)),
		storageBudget: storage.budget,
		allowLocalhostSeed,
	});
	try {
		const id = crypto.randomUUID();
		const target = `http://localhost:${site.port}${path}`;
		manager.create(id, crawlOptions({ target, dynamic }));
		await settled(storage, id, "completed", 25_000);
		return { results: storage.repos.crawlItems.listResults(id), requested };
	} finally {
		await manager.shutdownAll();
		storage.close();
	}
}

test.each([
	["static", false],
	["rendered", true],
])("a %s crawl reads its local seed and nothing else on this machine", async (_, dynamic) => {
	const seed = await crawlSeed("/", dynamic, true);
	expect(seed.results).toMatchObject([{ outcome: "success", statusCode: 200, linksFound: 1 }]);
	expect(seed.requested).toEqual(["/robots.txt", "/"]);

	const moved = await crawlSeed("/moved", dynamic, true);
	expect(moved.results).toMatchObject([
		{ outcome: "failure", reason: "Localhost targets are not allowed" },
	]);
	expect(moved.requested).toEqual(["/robots.txt", "/moved"]);
});

test("a seed on this machine is refused where the server does not allow it", async () => {
	const { results, requested } = await crawlSeed("/", false, false);
	expect(results).toMatchObject([
		{ outcome: "failure", reason: expect.stringContaining("Localhost targets are not allowed") },
	]);
	expect(requested).toEqual([]);
});
