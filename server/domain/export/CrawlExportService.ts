import {
	type CrawlExportFormat,
	CSV_EXPORT_PAGE_FIELDS,
	EXPORT_PAGE_FIELDS,
	type ExportPageRow,
} from "../../../shared/contracts/index.js";

const encoder = new TextEncoder();
// Bun implements ReadableStream.from(), which lib.dom does not yet declare.
const Stream = ReadableStream as typeof ReadableStream & {
	from<T>(iterable: Iterable<T>): ReadableStream<T>;
};

function safeExportFilename(crawlId: string, format: CrawlExportFormat): string {
	return `${crawlId.replace(/[^a-zA-Z0-9_-]/g, "_")}.${format}`;
}

function needsCsvInjectionPrefix(value: string): boolean {
	if (value.charCodeAt(0) === 9) return true;
	let index = 0;
	while (index < value.length && value.charCodeAt(index) <= 0x20) index += 1;
	return index < value.length && "=+-@|".includes(value[index] ?? "");
}

function escapeCsvCell(value: string | null | undefined): string {
	const raw = value ?? "";
	const sanitized = needsCsvInjectionPrefix(raw) ? `'${raw}` : raw;
	return `"${sanitized.replaceAll('"', '""')}"`;
}

function* jsonChunks(pages: Iterable<ExportPageRow>): Generator<Uint8Array> {
	yield encoder.encode("[");
	let firstRow = true;
	for (const page of pages) {
		const projected = Object.fromEntries(EXPORT_PAGE_FIELDS.map((field) => [field, page[field]]));
		yield encoder.encode(`${firstRow ? "\n" : ",\n"}${JSON.stringify(projected)}`);
		firstRow = false;
	}
	yield encoder.encode(firstRow ? "]" : "\n]");
}

function* csvChunks(pages: Iterable<ExportPageRow>): Generator<Uint8Array> {
	yield encoder.encode(CSV_EXPORT_PAGE_FIELDS.map((cell) => escapeCsvCell(cell)).join(","));
	for (const page of pages) {
		const row = CSV_EXPORT_PAGE_FIELDS.map((field) => String(page[field] ?? ""));
		yield encoder.encode(`\n${row.map(escapeCsvCell).join(",")}`);
	}
}

interface ExportFormat {
	mediaType: string;
	/** Whether the pages are read with their text, which can be most of the database. */
	includeContent: boolean;
	chunks(pages: Iterable<ExportPageRow>): Iterable<Uint8Array>;
}

export const CRAWL_EXPORT_FORMATS = {
	json: { mediaType: "application/json", includeContent: true, chunks: jsonChunks },
	csv: { mediaType: "text/csv", includeContent: false, chunks: csvChunks },
} satisfies Record<CrawlExportFormat, ExportFormat>;

export function createCrawlExportResponse(
	crawlId: string,
	format: CrawlExportFormat,
	readPages: (options: { includeContent: boolean }) => Iterable<ExportPageRow>,
): Response {
	const { mediaType, includeContent, chunks } = CRAWL_EXPORT_FORMATS[format];
	return new Response(Stream.from(chunks(readPages({ includeContent }))), {
		headers: {
			"content-type": `${mediaType}; charset=utf-8`,
			"content-disposition": `attachment; filename="${safeExportFilename(crawlId, format)}"`,
			"cache-control": "no-transform",
		},
	});
}
