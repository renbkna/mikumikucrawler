import { expect, test } from "bun:test";
import { expectValidationError, startApi } from "./apiFixture.js";

test("page content tells a page without source from an empty one", async () => {
	await using api = startApi();
	const pages = [
		{
			url: "https://example.com/empty",
			effectiveUrl: "https://final.example/docs/",
			content: "",
		},
		{ url: "https://example.com/metadata-only", content: null },
	];
	const [empty, metadataOnly] = api.storeCrawl("contents", "completed", ...pages);
	const read = async (pageId = Number.NaN) =>
		(await api.get(`/api/crawls/contents/pages/${pageId}/content`)).json();

	expect(await read(empty)).toEqual({
		status: "ok",
		content: "",
		effectiveUrl: "https://final.example/docs/",
	});
	expect(await read(metadataOnly)).toEqual({
		status: "ok",
		content: null,
		effectiveUrl: "https://example.com/metadata-only",
	});
});

test("page content is read only through the crawl that saved it", async () => {
	await using api = startApi();
	const [pageId] = api.storeCrawl("owner", "completed", { url: "https://example.com/private" });
	api.storeCrawl("other", "completed");
	expect((await api.get(`/api/crawls/owner/pages/${pageId}/content`)).status).toBe(200);
	const response = await api.get(`/api/crawls/other/pages/${pageId}/content`);
	expect(response.status).toBe(404);
	expect(await response.json()).toEqual({ error: "Page not found for crawl" });
	await expectValidationError(await api.get("/api/crawls/owner/pages/1.5/content"));
});

test("search returns the requested number of results and counts all matches", async () => {
	await using api = startApi();
	// Nothing but the text is kept of pages saved without their source.
	const pages = [1, 2, 3].map((index) => ({
		url: `https://example.com/page-${index}`,
		content: null,
		mainContent: `needle body ${index}`,
	}));
	api.storeCrawl("searched", "completed", ...pages);
	const response = await api.get(`/api/search?crawlId=searched&q=needle&limit=2`);
	expect(response.status).toBe(200);
	const search = await response.json();
	expect(search).toMatchObject({ count: 3, crawlId: "searched", query: "needle" });
	expect(search.results).toHaveLength(2);
	expect(search.results[0].snippet).toContain("needle body");
});

test("search refuses queries outside its contract and reads past a NUL", async () => {
	await using api = startApi();
	for (const query of ["crawlId=&q=term", "crawlId=run&q=", `crawlId=run&q=${"a".repeat(257)}`])
		await expectValidationError(await api.get(`/api/search?${query}`));

	api.storeCrawl("run", "completed", { url: "https://example.com/", mainContent: "hello world" });
	for (const [term, count] of [
		["world", 1],
		["absent", 0],
	] as const) {
		const response = await api.get(`/api/search?crawlId=run&q=hello%00${term}`);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ count });
	}
});

test("lists and search accept exactly the supported whole limits", async () => {
	await using api = startApi();
	api.storeCrawl("run", "completed");
	for (const path of ["/api/crawls?", "/api/crawls/resumable?", "/api/search?crawlId=run&q=a&"]) {
		for (const limit of [0, 1.5, 101])
			await expectValidationError(await api.get(`${path}limit=${limit}`));
		for (const limit of [1, 100]) expect((await api.get(`${path}limit=${limit}`)).status).toBe(200);
	}
});

test("a crawl is exported as JSON unless CSV is asked for, and as nothing else", async () => {
	await using api = startApi();
	api.storeCrawl("empty", "completed");
	expect(await (await api.get("/api/crawls/empty/export")).json()).toEqual([]);
	const page = { url: "https://example.com/", mainContent: "needle export body" };
	api.storeCrawl("exported", "completed", page);
	const download = (query: string) => api.get(`/api/crawls/exported/export${query}`);
	for (const query of ["", "?format=json"]) {
		const response = await download(query);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual([
			expect.objectContaining({ url: "https://example.com/", content: "needle export body" }),
		]);
	}
	const csv = await download("?format=csv");
	expect(csv.headers.get("content-type")).toContain("text/csv");
	expect(await csv.text()).toStartWith('"id","url"');
	await expectValidationError(await download("?format=xml"));
});
