import { expect, test } from "bun:test";
import { isActiveCrawlStatus } from "../../../shared/contracts/index.js";
import { createInMemoryStorage, fillDisk } from "../../__tests__/storageFixture.js";
import { CRAWL_QUEUE_CONSTANTS } from "../../constants.js";
import { crawlBody, expectValidationError, holdSite, startApi } from "./apiFixture.js";

test("a crawl is saved as active before its first page has answered", async () => {
	const site = holdSite();
	await using api = startApi(site);
	const response = await api.create();
	expect(response.status).toBe(200);
	const created = await response.json();
	expect(isActiveCrawlStatus(created.status)).toBe(true);
	expect(created.status).not.toBe("pending");
	await site.requested;
	expect(api.crawlManager.get(created.id)?.status).toBe("running");
	expect(await (await api.get("/health")).json()).toMatchObject({ activeCrawls: 1 });
	site.answer();
	await api.reached(created.id, "completed");
	expect(await (await api.get("/health")).json()).toMatchObject({ activeCrawls: 0 });
});

test("the target is saved in its canonical form", async () => {
	await using api = startApi();
	const response = await api.create({ ...crawlBody, target: "example.com/path?b=2&a=1#fragment" });
	expect(response.status).toBe(200);
	const created = await response.json();
	expect(created.target).toBe("http://example.com/path?b=2&a=1");
	expect(created.options.target).toBe("http://example.com/path?b=2&a=1");
});

test("a repeated request starts one crawl, and its ID cannot start another", async () => {
	await using api = startApi();
	const id = crypto.randomUUID();
	for (let attempt = 0; attempt < 2; attempt++) {
		const response = await api.create(crawlBody, id);
		expect(response.status).toBe(200);
		expect((await response.json()).id).toBe(id);
	}
	expect(api.storage.repos.crawlRuns.list({ limit: 25 })).toHaveLength(1);
	const conflict = await api.create({ ...crawlBody, maxPages: crawlBody.maxPages + 1 }, id);
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toMatchObject({ code: "CRAWL_IDENTITY_CONFLICT" });
});

test("options outside the contract are refused before any work", async () => {
	await using api = startApi();
	const { countMedia, followExternalLinks, ...withoutNewOptions } = crawlBody;
	const legacy = { crawlMethod: "links", saveMedia: true };
	for (const options of [
		{ ...withoutNewOptions, ...legacy },
		{ ...crawlBody, ...legacy },
		{ ...crawlBody, unknown: true },
		{ ...crawlBody, followExternalLinks: "archive" },
		{ ...crawlBody, crawlDepth: 1.5 },
		{ ...crawlBody, crawlDelay: 200.2 },
		{ ...crawlBody, maxPages: 1.1 },
		{ ...crawlBody, maxPagesPerDomain: 0.5 },
		{ ...crawlBody, maxConcurrentRequests: 1.5 },
		{ ...crawlBody, retryLimit: 0.5 },
	]) {
		await expectValidationError(await api.create(options));
	}
	for (const [target, error] of [
		["mailto:test@example.com", "Only HTTP and HTTPS URLs are supported"],
		// Encoded, each of these characters takes nine.
		[
			`https://example.com/${"図書館".repeat(100)}`,
			"URL exceeds maximum length of 2000 characters",
		],
	]) {
		const response = await api.create({ ...crawlBody, target });
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ error, code: "INVALID_TARGET" });
	}
	expect(api.storage.repos.crawlRuns.list({ limit: 25 })).toEqual([]);
});

test("a server that shuts down starts and resumes nothing", async () => {
	await using api = startApi();
	api.storeCrawl("paused", "paused");
	const shutdown = api.crawlManager.shutdownAll();
	for (const response of [await api.create(), await api.post("/api/crawls/paused/resume")]) {
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "Crawl service is shutting down",
			code: "SERVICE_CLOSING",
		});
	}
	await shutdown;
	expect(api.crawlManager.get("paused")?.status).toBe("paused");
	expect(api.crawlManager.activeRuntimeCount).toBe(0);
});

test("a crawl that the storage limit has no room for is refused", async () => {
	await using api = startApi({ storage: createInMemoryStorage({ maxBytes: 8 * 1024 * 1024 }) });
	const id = crypto.randomUUID();
	const response = await api.create(crawlBody, id);
	expect(response.status).toBe(507);
	expect(await response.json()).toMatchObject({ code: "STORAGE_CAPACITY_EXHAUSTED" });
	expect(api.crawlManager.get(id)).toBeNull();
});

test("a crawl that the disk has no room for is refused like one above the storage limit", async () => {
	await using api = startApi();
	using _disk = fillDisk(api.storage);
	const id = crypto.randomUUID();
	// The address alone needs more space than the pages of the database have left.
	const target = `https://example.com/${"a".repeat(1900)}`;
	const response = await api.create({ ...crawlBody, target }, id);
	expect(response.status).toBe(507);
	expect(await response.json()).toEqual({
		error: "Insufficient durable storage capacity: the disk is full",
		code: "STORAGE_CAPACITY_EXHAUSTED",
	});
	expect(api.crawlManager.get(id)).toBeNull();
	expect(api.crawlManager.activeRuntimeCount).toBe(0);
});

test("a crawl above the number that can run at once is refused", async () => {
	await using api = startApi(holdSite());
	for (let index = 0; index < CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES; index += 1) {
		expect((await api.create()).status).toBe(200);
	}
	const id = crypto.randomUUID();
	const response = await api.create(crawlBody, id);
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({
		error: `Active crawl capacity reached (${CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES})`,
		code: "RUNTIME_CAPACITY_REACHED",
	});
	expect(api.crawlManager.get(id)).toBeNull();
});

test.each(["create", "resume"] as const)(
	"an unexpected storage error during %s stays internal",
	async (command) => {
		await using api = startApi();
		const id = crypto.randomUUID();
		if (command === "resume") api.storeCrawl(id, "paused");
		api.storage.budget.reserve = () => {
			throw new Error("reservation writer failed");
		};
		const response = await (command === "create"
			? api.create(crawlBody, id)
			: api.post(`/api/crawls/${id}/resume`));
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: "Internal Server Error" });
		expect(api.crawlManager.get(id)?.status).toBe(command === "resume" ? "paused" : undefined);
	},
);
