import { expect, test } from "bun:test";
import { holdSite, startApi, trackHeldConnections } from "./apiFixture.js";

test("a crawl that nothing publishes events for answers 204, so clients read its snapshot", async () => {
	await using api = startApi();
	const completed = await api.completeCrawl();
	// An earlier process left this one behind.
	api.storeCrawl("orphaned", "running");
	for (const id of [completed.id, "orphaned"]) {
		const response = await api.get(`/api/crawls/${id}/events`);
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
	}
});

test("a watched crawl goes on after its watcher leaves", async () => {
	const { held, transport } = trackHeldConnections();
	const site = holdSite();
	await using api = startApi({ ...site, transport });
	const { id } = await (await api.create()).json();

	const response = await api.get(`/api/crawls/${id}/events`);
	expect(held).toEqual([`http://localhost/api/crawls/${id}/events`]);
	expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
	expect(response.headers.get("x-accel-buffering")).toBe("no");
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Expected an event stream");

	site.answer();
	let wire = "";
	while (!wire.includes("data: ")) {
		const { done, value } = await reader.read();
		expect(done).toBe(false);
		wire += typeof value === "string" ? value : new TextDecoder().decode(value);
	}
	expect(wire).toMatch(/event: crawl\.[a-z]+/);
	await reader.cancel();
	expect(held).toEqual([]);
	await api.reached(id, "completed");
});

test("one client cannot take every place of those who watch a crawl", async () => {
	await using api = startApi(holdSite());
	const { id } = await (await api.create()).json();
	const watch = () => api.get(`/api/crawls/${id}/events`);
	const admitted = [await watch(), await watch()];
	expect(admitted.map(({ status }) => status)).toEqual([200, 200]);
	const rejected = await watch();
	expect(rejected.status).toBe(429);
	expect(await rejected.json()).toEqual({
		error: "SSE subscriber capacity reached",
		code: "SSE_CAPACITY_REACHED",
	});
	for (const { body } of admitted) await body?.cancel();
});
