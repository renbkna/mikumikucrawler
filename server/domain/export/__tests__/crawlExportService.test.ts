import { describe, expect, test } from "bun:test";
import type { ExportPageRow } from "../../../../shared/contracts/index.js";
import { createCrawlExportResponse } from "../CrawlExportService.js";

const page: ExportPageRow = {
	id: 7,
	url: "https://example.com/a?x=1,2",
	title: 'A "quoted" title',
	description: "=SUM(A1:A2)",
	contentType: "text/html",
	domain: "example.com",
	content: "<main>Body</main>",
	crawledAt: "2026-04-30T10:00:00Z",
};
const pages = [page];

describe("crawl export service contract", () => {
	test("JSON export preserves stored page rows", async () => {
		const result = createCrawlExportResponse("crawl:unsafe/id", "json", () => pages);

		expect(await result.json()).toEqual(pages);
		expect(result.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(result.headers.get("content-disposition")).toBe(
			'attachment; filename="crawl_unsafe_id.json"',
		);
		expect(result.headers.get("cache-control")).toBe("no-transform");
	});

	test("exports nullable stored metadata without inventing values", async () => {
		const nullablePage = {
			...page,
			title: null,
			description: null,
			contentType: null,
		};

		expect(await createCrawlExportResponse("crawl-1", "json", () => [nullablePage]).json()).toEqual(
			[nullablePage],
		);
	});

	test("CSV export preserves header order and row mapping", async () => {
		const result = createCrawlExportResponse("crawl-1", "csv", () => pages);
		const body = await result.text();

		expect(body.split("\n")[0]).toBe(
			'"id","url","title","description","contentType","domain","crawledAt"',
		);
		expect(body.split("\n")[1]).toContain('"7"');
		expect(body.split("\n")[1]).toContain('"https://example.com/a?x=1,2"');
		expect(body.split("\n")[1]).toContain('"text/html"');
		expect(result.headers.get("content-type")).toBe("text/csv; charset=utf-8");
	});

	test("CSV escapes quotes and commas", async () => {
		const result = createCrawlExportResponse("crawl-1", "csv", () => pages);
		const body = await result.text();

		expect(body).toContain('"A ""quoted"" title"');
		expect(body).toContain('"https://example.com/a?x=1,2"');
	});

	test("CSV prefixes dangerous cells", async () => {
		const dangerousRows = ["=x", "+x", "-x", "@x", "|x", "\tx", "\r=x", "\n+x", " \t@x"].map(
			(value, index) => ({
				...page,
				id: index + 1,
				description: value,
			}),
		);

		const result = createCrawlExportResponse("crawl-1", "csv", () => dangerousRows);
		const body = await result.text();

		for (const value of ["'=x", "'+x", "'-x", "'@x", "'|x", "'\tx", "'\r=x", "'\n+x", "' \t@x"]) {
			expect(body).toContain(`"${value}"`);
		}

		const safeBody = await createCrawlExportResponse("crawl-1", "csv", () =>
			["", " "].map((description, index) => ({ ...page, id: index + 1, description })),
		).text();
		expect(safeBody).toContain(',"",');
		expect(safeBody).toContain('," ",');
	});

	test.each([
		["json", true],
		["csv", false],
	] as const)("%s export reads page text: %p", async (format, expected) => {
		let includeContent: boolean | undefined;
		await createCrawlExportResponse("crawl-1", format, (options) => {
			({ includeContent } = options);
			return pages;
		}).text();
		expect(includeContent).toBe(expected);
	});

	test("filename sanitization replaces unsafe characters", () => {
		const result = createCrawlExportResponse("crawl:/unsafe id", "csv", () => []);

		expect(result.headers.get("content-disposition")).toBe(
			'attachment; filename="crawl__unsafe_id.csv"',
		);
	});

	test.each(["json", "csv"] as const)(
		"%s export stops reading and releases the source on cancellation",
		async (format) => {
			let yielded = 0;
			let closed = false;
			function* rows() {
				try {
					for (let index = 0; index < 100; index++) {
						yielded += 1;
						yield page;
					}
				} finally {
					closed = true;
				}
			}

			const response = createCrawlExportResponse("crawl-stream", format, rows);
			expect(yielded).toBe(0);
			const reader = response.body?.getReader();
			if (!reader) throw new Error("Expected streaming response body");
			await reader.read();
			expect(yielded).toBe(0);
			await reader.read();
			expect(yielded).toBe(1);
			await reader.cancel();
			expect(closed).toBe(true);
			expect(yielded).toBe(1);
		},
	);

	test.each(["json", "csv"] as const)(
		"%s export propagates serialization failure and closes its source",
		async (format) => {
			let closed = false;
			function* rows(): Generator<ExportPageRow> {
				try {
					yield {
						...page,
						get title(): string {
							throw new Error("cannot serialize row");
						},
					};
				} finally {
					closed = true;
				}
			}
			await expect(createCrawlExportResponse("broken", format, rows).text()).rejects.toThrow(
				"cannot serialize row",
			);
			expect(closed).toBe(true);
		},
	);
});

test("multi-page JSON is one ordered array and CSV leaves absent metadata empty", async () => {
	const rows = [page, { ...page, id: 8, title: null, description: null, contentType: null }];
	expect(await createCrawlExportResponse("run", "json", () => rows).json()).toEqual(rows);
	const csv = await createCrawlExportResponse("run", "csv", () => rows).text();
	expect(csv.split("\n")[2]).toBe(
		'"8","https://example.com/a?x=1,2","","","","example.com","2026-04-30T10:00:00Z"',
	);
});
