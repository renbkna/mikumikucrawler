import { expect, test } from "bun:test";
import { Value } from "typebox/value";
import { getTestDatabase } from "../../__tests__/storageFixture.js";
import { startApi } from "./apiFixture.js";

/** The specification that a developer's server hands out, and the server itself. */
async function documentedApi() {
	const api = startApi({ exposeApiDocumentation: true });
	const response = await api.get("/openapi/json");
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toContain("application/json");
	return { ...api, spec: await response.json() };
}

test("documentation is served during development only", async () => {
	await using production = startApi();
	for (const path of ["/openapi", "/openapi/json"])
		expect((await production.get(path)).status).toBe(404);

	await using development = startApi({ exposeApiDocumentation: true });
	const response = await development.get("/openapi");
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toContain("text/html");
	const html = await response.text();
	expect(html).toContain("/openapi/json");
	expect(html).toContain("@scalar/api-reference@");
});

test("every operation has a summary, one described group and a documented answer", async () => {
	await using api = await documentedApi();
	const { spec } = api;
	expect(spec.openapi).toBe("3.1.0");
	for (const field of ["title", "version", "description"]) expect(spec.info[field]).toBeTruthy();
	expect(spec.tags.map(({ name }: { name: string }) => name).sort()).toEqual([
		"Crawls",
		"Health",
		"Search",
	]);
	for (const tag of spec.tags) expect(tag.description).toBeTruthy();
	for (const path of Object.keys(spec.paths)) {
		const group =
			path === "/health" ? "Health" : path.startsWith("/api/search") ? "Search" : "Crawls";
		for (const method of ["get", "post", "delete"]) {
			const operation = spec.paths[path][method];
			if (!operation) continue;
			const label = `${method} ${path}`;
			expect(operation.summary, label).toBeTruthy();
			expect(operation.tags, label).toEqual([group]);
			expect(operation.responses[200]?.content, label).toBeDefined();
		}
	}
	// Elysia's runtime schema tags are not JSON Schema and must not reach documentation readers.
	expect(JSON.stringify(spec)).not.toContain("~elyTyp");
	const references = JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g);
	for (const [, name = ""] of references) expect(spec.components?.schemas).toHaveProperty(name);
});

test("parameters, defaults and media types are documented as the server treats them", async () => {
	await using api = await documentedApi();
	const { paths } = api.spec;
	const parameter = (path: string, name: string) =>
		paths[path].get.parameters.find((entry: { name?: string }) => entry.name === name);
	expect(parameter("/api/crawls/", "limit")?.schema.default).toBe(25);
	expect(parameter("/api/crawls/resumable", "limit")?.schema.default).toBe(25);
	expect(parameter("/api/search", "limit")?.schema.default).toBe(20);
	expect(parameter("/api/crawls/{id}/events", "Last-Event-ID")).toBeUndefined();
	expect(parameter("/api/crawls/{id}/export", "format")).toMatchObject({
		in: "query",
		required: false,
		schema: { type: "string", default: "json", enum: ["json", "csv"] },
	});
	for (const path of ["/api/crawls/{id}/events", "/api/crawls/{id}/export"]) {
		expect(parameter(path, "id")).toMatchObject({ in: "path", required: true });
		for (const status of [404, 422])
			expect(paths[path].get.responses[status].content).toHaveProperty("application/json");
	}

	const events = paths["/api/crawls/{id}/events"].get.responses;
	expect(events["200"].content["text/event-stream"].schema).toEqual({ type: "string" });
	expect(events["200"].content).not.toHaveProperty("text/plain");
	expect(events).toHaveProperty("204");
	expect(events["204"]).not.toHaveProperty("content");
	expect(events["429"].content).toHaveProperty("application/json");
	const downloads = paths["/api/crawls/{id}/export"].get.responses["200"].content;
	expect(Object.keys(downloads).sort()).toEqual(["application/json", "text/csv"]);
	expect(downloads["text/csv"].schema).toEqual({ type: "string" });
});

test("an exported row matches its documented schema, and nothing less does", async () => {
	await using api = await documentedApi();
	const { paths, components } = api.spec;
	const documented =
		paths["/api/crawls/{id}/export"].get.responses["200"].content["application/json"].schema;
	const schema = documented.$ref
		? components.schemas[documented.$ref.split("/").at(-1)]
		: documented;

	api.storeCrawl("exported", "completed", { url: "https://example.com/nullable", content: null });
	// The SQL contract permits absent metadata, including data not produced by today's extractor.
	getTestDatabase(api.storage).run(
		"UPDATE pages SET title = NULL, description = NULL, content_type = NULL",
	);
	const [row] = await (await api.get("/api/crawls/exported/export")).json();
	expect(row).toMatchObject({ title: null, description: null, contentType: null, content: null });
	expect(schema.type).toBe("array");
	expect(Value.Check(schema, [row])).toBe(true);

	// A client must be able to rely on every column, its type, and its nullability.
	expect(schema.items.required).toEqual([
		"id",
		"url",
		"title",
		"description",
		"contentType",
		"domain",
		"content",
		"crawledAt",
	]);
	for (const field of schema.items.required) {
		const { [field]: _, ...missing } = row;
		expect(Value.Check(schema, [missing])).toBe(false);
		expect(Value.Check(schema, [{ ...row, [field]: false }])).toBe(false);
	}
	expect(Value.Check(schema, [{ ...row, unexpected: "column" }])).toBe(false);
});
