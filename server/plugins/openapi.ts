import { toOpenAPISchema } from "@elysia/openapi";
import { ScalarRender } from "@elysia/openapi/scalar";
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia/base";
import packageJson from "../../package.json" with { type: "json" };
import {
	API_PATHS,
	CRAWL_EXPORT_FORMAT_VALUES,
	CRAWL_ROUTE_SEGMENTS,
	type CrawlExportFormat,
	CrawlExportSchema,
} from "../../shared/contracts/index.js";
import { CRAWL_EXPORT_FORMATS } from "../domain/export/CrawlExportService.js";

const info = {
	title: "MikuMikuCrawler API",
	version: packageJson.version,
	description: "HTTP + SSE backend for crawl execution, persistence, and search.",
};
const exportSchemas = {
	json: { $ref: "#/components/schemas/CrawlExport" },
	csv: { type: "string" },
} as const satisfies Record<CrawlExportFormat, object>;
const specPath = `${API_PATHS.openapi}/json`;
const openapi = "3.1.0";

/** Project the registered API before static routes are added. Only streaming
 * successes bypass Elysia's response schemas and need explicit media types. */
function specification(app: AnyElysia): string {
	const { paths, components } = toOpenAPISchema(app, undefined, undefined, undefined, openapi);
	components.schemas.CrawlExport = CrawlExportSchema;

	function streamResponses(
		segment: typeof CRAWL_ROUTE_SEGMENTS.events | typeof CRAWL_ROUTE_SEGMENTS.export,
	) {
		const path = API_PATHS.crawls + segment.replace(":id", "{id}");
		const responses = paths[path]?.get?.responses;
		if (!responses) throw new Error(`Missing OpenAPI responses for GET ${path}`);
		return responses;
	}

	streamResponses(CRAWL_ROUTE_SEGMENTS.events)[200] = {
		description: "Server-sent crawl event stream",
		content: { "text/event-stream": { schema: { type: "string" } } },
	};
	streamResponses(CRAWL_ROUTE_SEGMENTS.export)[200] = {
		description: "Exported crawl pages",
		content: Object.fromEntries(
			CRAWL_EXPORT_FORMAT_VALUES.map((format) => [
				CRAWL_EXPORT_FORMATS[format].mediaType,
				{ schema: exportSchemas[format] },
			]),
		),
	};

	const tags = [
		{ name: "Crawls", description: "Crawl lifecycle control and state" },
		{ name: "Search", description: "Run-scoped search across stored pages" },
		{ name: "Health", description: "Runtime health endpoints" },
	];
	// Elysia's runtime type tags are not JSON Schema keywords.
	return JSON.stringify({ openapi, info, tags, paths, components }, (key, value: unknown) =>
		key === "~elyTyp" ? undefined : value,
	);
}

export function openapiPlugin(app: AnyElysia) {
	const json = specification(app);
	const html = ScalarRender(info, {
		url: specPath,
		cdn: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.88.0/dist/browser/standalone.js",
	});
	return new Elysia()
		.get(
			API_PATHS.openapi,
			() => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
		)
		.get(specPath, () => new Response(json, { headers: { "content-type": "application/json" } }));
}
