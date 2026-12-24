import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CRAWL_OPTION_BOUNDS } from "../../../shared/crawl.js";
import { spaStaticPlugin } from "../../plugins/spaStatic.js";
import { holdSite, startApi } from "./apiFixture.js";

test("the health check answers without a built frontend", async () => {
	await using api = startApi();
	const health = await api.get("/health");
	expect(health.status).toBe(200);
	expect(await health.json()).toEqual({
		status: "ok",
		activeCrawls: 0,
		uptime: expect.any(Number),
	});
	expect((await api.get("/", { accept: "text/html" })).status).toBe(404);
});

test("another allowed origin reads answers and file names, but gets no credentials", async () => {
	await using api = startApi();
	const { id } = await api.completeCrawl();
	const response = await api.get(`/api/crawls/${id}/export?format=csv`, {
		origin: "http://localhost:5173",
	});
	expect(response.status).toBe(200);
	expect(response.headers.get("content-disposition")).toContain(`${id}.csv`);
	expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
	expect(response.headers.get("access-control-expose-headers")).toBe("content-disposition");
	expect(response.headers.get("access-control-allow-credentials")).toBeNull();
});

test.each<[string, (api: ReturnType<typeof startApi>, index: number) => Promise<Response>]>([
	["streams of unknown crawls", (api, n) => api.get(`/api/crawls/missing/events?n=${n}`)],
	[
		"queries that only look like a stream",
		(api, n) => api.get(`/api/search?crawlId=a&q=/events&n=${n}`),
	],
	["bodies outside the contract", (api, n) => api.post("/api/crawls", { invalid: n })],
])("%s count towards the limit of a client", async (_, send) => {
	await using api = startApi();
	for (let index = 0; index < 100; index += 1)
		expect((await send(api, index)).status).not.toBe(429);
	expect((await send(api, 100)).status).toBe(429);
});

test("a client that used up its reads can still stop its crawl", async () => {
	const site = holdSite();
	await using api = startApi(site);
	const { id } = await (await api.create()).json();
	await site.requested;
	const search = () => api.get(`/api/search?crawlId=${id}&q=a`);
	for (let index = 0; index < 100; index += 1) expect((await search()).status).toBe(200);
	expect((await search()).status).toBe(429);

	const stopped = await api.post(`/api/crawls/${id}/stop`, { mode: "force" });
	expect(stopped.status).toBe(200);
	expect(await stopped.json()).toMatchObject({ crawl: { status: "stopped" } });
});

test("a client that read every page of the largest crawl can read on, and always export it", async () => {
	await using api = startApi();
	const urls = Array.from(
		{ length: CRAWL_OPTION_BOUNDS.maxPages.max },
		(_, index) => `https://example.com/${index}`,
	);
	const pageIds = api.storeCrawl("largest", "completed", ...urls.map((url) => ({ url })));
	const read = async (pageId = pageIds[0]) =>
		(await api.get(`/api/crawls/largest/pages/${pageId}/content`)).status;
	for (const pageId of pageIds) expect(await read(pageId)).toBe(200);
	for (const pageId of pageIds.slice(0, 10)) expect(await read(pageId)).toBe(200);

	// Reading pages has a limit as well, and reaching it takes nothing else away.
	const more: number[] = [];
	while (!more.includes(429) && more.length < 1000) more.push(await read());
	expect(more).toContain(429);
	const exported = await api.get("/api/crawls/largest/export");
	expect(exported.status).toBe(200);
	expect(await exported.json()).toHaveLength(urls.length);
});

test("a client that used up its reads can still open the app", async () => {
	using dist = mkdtempDisposableSync(path.join(tmpdir(), "miku-dist-"));
	await Bun.write(path.join(dist.path, "index.html"), "<!doctype html>The app");
	await Bun.write(path.join(dist.path, "assets", "app.js"), "script");
	await using api = startApi();
	api.app.use(await spaStaticPlugin({ distPath: dist.path }));
	for (let index = 0; index < 100; index += 1) await api.get("/api/crawls");
	expect((await api.get("/api/crawls")).status).toBe(429);

	const app = await api.get("/", { accept: "text/html" });
	expect(app.status).toBe(200);
	expect(await app.text()).toContain("The app");
	expect((await api.get("/assets/app.js")).status).toBe(200);
});
