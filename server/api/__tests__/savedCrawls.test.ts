import { expect, spyOn, test } from "bun:test";
import type { Browser } from "playwright";
import { htmlDocumentResponse, waitFor } from "../../__tests__/runtimeFixture.js";
import { BrowserHost } from "../../domain/crawl/rendering/BrowserHost.js";
import {
	crawlBody,
	expectValidationError,
	holdSite,
	startApi,
	trackHeldConnections,
} from "./apiFixture.js";

test("a finished crawl is listed with its pages, results and content", async () => {
	const html =
		"<html><body><main>Hello api contract</main><title>API Contract</title></body></html>";
	await using api = startApi({ httpClient: { fetch: async () => htmlDocumentResponse(html) } });
	const { id, target } = await api.completeCrawl();
	const read = async (path: string) => {
		const response = await api.get(path);
		expect(response.status, path).toBe(200);
		return response.json();
	};

	expect(await read(`/api/crawls/${id}`)).toMatchObject({ id, status: "completed" });
	const { crawls } = await read("/api/crawls?status=completed");
	expect(crawls.map((crawl: { id: string }) => crawl.id)).toEqual([id]);
	expect(await read("/api/crawls?status=failed")).toEqual({ crawls: [] });

	const pages = [expect.objectContaining({ id: expect.any(Number), url: target })];
	expect(await read(`/api/crawls/${id}/pages`)).toEqual({ count: 1, pages });
	const snapshot = await read(`/api/crawls/${id}/snapshot`);
	expect(snapshot).toEqual({
		crawl: expect.objectContaining({ id, status: "completed" }),
		pageCount: 1,
		pages,
		dynamicRendering: false,
		results: [
			expect.objectContaining({
				url: target,
				outcome: "success",
				statusCode: 200,
				redirectUrl: null,
				responseMs: expect.any(Number),
				depth: 0,
				parentUrl: null,
				effectiveUrl: target,
				reason: null,
			}),
		],
	});
	expect(await read(`/api/crawls/${id}/pages/${snapshot.pages[0].id}/content`)).toEqual({
		status: "ok",
		content: html,
		effectiveUrl: target,
	});
	expect(await read(`/api/search?crawlId=${id}&q=contract`)).toMatchObject({ count: 1 });
});

test("only paused and interrupted crawls are offered for resuming", async () => {
	await using api = startApi();
	for (const status of ["paused", "pausing", "interrupted", "completed"] as const)
		api.storeCrawl(status, status);
	const response = await api.get("/api/crawls/resumable");
	expect(response.status).toBe(200);
	const listed = (await response.json()).crawls.map((crawl: { id: string }) => crawl.id);
	expect(listed.sort()).toEqual(["interrupted", "paused"]);
	for (const path of ["/api/crawls", "/api/crawls/resumable"]) {
		const limited = await api.get(`${path}?limit=1`);
		expect((await limited.json()).crawls).toHaveLength(1);
	}
});

test("lists refuse unknown filters and compare their bounds as instants", async () => {
	await using api = startApi();
	for (const query of ["status=unknown", "from=yesterday", "to=yesterday"])
		await expectValidationError(await api.get(`/api/crawls?${query}`));

	api.storeCrawl("dates", "completed");
	for (const [key, bound, count] of [
		["to", "9999-12-31T23:59:59-01:00", 1],
		["from", "9999-12-31T23:59:59.1Z", 0],
		["from", "0000-01-01T00:00:00+01:00", 1],
		["to", "0000-01-01T00:00:00+01:00", 0],
	] as const) {
		const response = await api.get(`/api/crawls?${new URLSearchParams({ [key]: bound })}`);
		expect(response.status, bound).toBe(200);
		expect((await response.json()).crawls, bound).toHaveLength(count);
	}
});

test("resuming answers with everything that is saved, before anything new happens", async () => {
	await using api = startApi(holdSite());
	const page = { url: "https://example.com/prior", title: "Prior durable page" };
	api.storeCrawl("held", "paused", page);
	const response = await api.post("/api/crawls/held/resume");
	expect(response.status).toBe(200);
	const resumed = await response.json();
	expect(resumed.crawl.id).toBe("held");
	expect(resumed.pageCount).toBe(1);
	expect(resumed.pages).toEqual([expect.objectContaining(page)]);
});

test("a snapshot says that the latest run lost its browser, and the next run starts over", async () => {
	using connect = spyOn(BrowserHost.prototype, "connect");
	// Chromium starts, is gone when the first page needs it, and does not start again.
	connect.mockResolvedValueOnce({ isConnected: () => false } as Browser);
	connect.mockRejectedValue(new Error("Chromium did not start"));
	const site = holdSite();
	await using api = startApi(site);
	const options = { ...crawlBody, dynamic: true, respectRobots: false };
	const { id } = await (await api.create(options)).json();
	await site.requested;
	const running = await api.get(`/api/crawls/${id}/snapshot`);
	expect(await running.json()).toMatchObject({ dynamicRendering: false });

	const pausing = api.post(`/api/crawls/${id}/stop`);
	site.answer();
	expect(await (await pausing).json()).toMatchObject({
		crawl: { status: "paused" },
		dynamicRendering: false,
	});
	const resumed = await api.post(`/api/crawls/${id}/resume`);
	expect(await resumed.json()).toMatchObject({ dynamicRendering: true });
});

test("a snapshot leaves open whether a run before the last restart rendered", async () => {
	await using api = startApi();
	const { crawlRuns } = api.storage.repos;
	crawlRuns.createRun("earlier", { ...crawlBody, dynamic: true });
	crawlRuns.transition("earlier", "paused", { stopReason: null, eventSequence: 7 });
	const snapshot = await (await api.get("/api/crawls/earlier/snapshot")).json();
	expect(snapshot).toMatchObject({ crawl: { status: "paused", options: { dynamic: true } } });
	expect(snapshot).not.toHaveProperty("dynamicRendering");
});

test("a crawl that runs or has ended cannot be resumed", async () => {
	const site = holdSite();
	await using api = startApi(site);
	const { id } = await (await api.create()).json();
	const running = await api.post(`/api/crawls/${id}/resume`);
	expect(running.status).toBe(409);
	expect(await running.json()).toEqual({ error: "Crawl is already running" });
	site.answer();
	await api.reached(id, "completed");
	expect((await api.post(`/api/crawls/${id}/resume`)).status).toBe(409);
});

test("stopping an ended crawl answers with how it ended", async () => {
	await using api = startApi();
	const { id, target } = await api.completeCrawl();
	const response = await api.post(`/api/crawls/${id}/stop`, { mode: "pause" });
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		crawl: { id, status: "completed" },
		pageCount: 1,
		pages: [expect.objectContaining({ url: target })],
		results: [expect.objectContaining({ url: target, outcome: "success" })],
	});
});

test("stopping a paused crawl is refused", async () => {
	await using api = startApi();
	api.storeCrawl("held", "paused");
	const response = await api.post("/api/crawls/held/stop");
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ error: "Only active crawls can be stopped" });
});

test("a stop request holds its connection open only while the active page finishes", async () => {
	const { held, transport } = trackHeldConnections();
	const site = holdSite();
	await using api = startApi({ ...site, transport });
	const { id } = await (await api.create()).json();
	await site.requested;

	// The body is optional. Bun drops a request without one that waits longer than the idle timeout.
	const stopped = api.post(`/api/crawls/${id}/stop`);
	await waitFor(
		() => held,
		(urls) => urls.includes(`http://localhost/api/crawls/${id}/stop`),
		500,
	);
	site.answer();
	expect(await (await stopped).json()).toMatchObject({ crawl: { status: "paused" } });
	// An answered client can leave its connection open. Only the idle timeout ends it.
	expect(held).toEqual([]);

	expect((await api.post(`/api/crawls/${crypto.randomUUID()}/stop`)).status).toBe(404);
	expect(held).toEqual([]);
});

test("an active crawl cannot be deleted, even if no runtime is left", async () => {
	await using api = startApi();
	api.storeCrawl("orphaned", "running");
	const response = await api.remove("/api/crawls/orphaned");
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ error: "Active crawls cannot be deleted" });
	expect(api.crawlManager.get("orphaned")?.status).toBe("running");
});

test("deleting a crawl again reports that it is already gone", async () => {
	await using api = startApi();
	api.storeCrawl("held", "paused");
	for (const outcome of ["deleted", "already-absent"]) {
		const response = await api.remove("/api/crawls/held");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "ok", outcome });
	}
});

test("every route of an unknown crawl says that it was not found", async () => {
	await using api = startApi();
	const crawl = "/api/crawls/missing";
	const paths = ["", "/events", "/snapshot", "/pages", "/pages/1/content", "/export"];
	for (const path of [...paths.map((path) => crawl + path), "/api/search?crawlId=missing&q=a"]) {
		const response = await api.get(path);
		expect(response.status, path).toBe(404);
		expect(await response.json()).toEqual({ error: "Crawl not found" });
	}
	for (const command of ["stop", "resume"]) {
		const response = await api.post(`/api/crawls/missing/${command}`);
		expect(response.status, command).toBe(404);
		expect(await response.json()).toEqual({ error: "Crawl not found" });
	}
});
