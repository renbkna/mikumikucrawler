import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { ContentProcessingResult, ProcessedContent } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { extractHtml, type HtmlTask } from "./htmlExtraction.js";
import { extractJson } from "./jsonExtraction.js";
import { extractPdf } from "./pdfExtraction.js";

/** One document for an extraction worker. */
export type ExtractionTask =
	| ({ kind: "html" } & HtmlTask)
	| { kind: "json"; source: string }
	| { kind: "pdf"; bytes: Uint8Array };

/** What became of a document, and how much memory its worker occupies now. */
export interface ExtractionReply {
	result: ContentProcessingResult;
	residentBytes: number;
}

function extract(task: ExtractionTask): ProcessedContent | Promise<ProcessedContent> {
	switch (task.kind) {
		case "html":
			return extractHtml(task);
		case "json":
			return extractJson(task.source);
		case "pdf":
			return extractPdf(task.bytes);
	}
}

// pdf.js leaves promises behind that a damaged document rejects, sometimes after its answer. The
// answer stands without them. Unheard, a rejection would fail this document or the next one.
process.on("unhandledRejection", () => {});

// A terminal stops the server and its workers together. Only the server knows what a page that is
// being read becomes, so it ends the workers itself.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {});

// No document is read before something watches the memory it takes.
const ceiling = new Worker(new URL("./memoryCeiling.ts", import.meta.url));
await once(ceiling, "online");
ceiling.unref();

process.on("message", (task: ExtractionTask) => {
	void Promise.try(extract, task)
		.then(
			(content): ContentProcessingResult => ({ type: "processed", content }),
			(error): ContentProcessingResult => ({ type: "failed", message: getErrorMessage(error) }),
		)
		.then((result) => {
			const reply: ExtractionReply = { result, residentBytes: process.memoryUsage.rss() };
			process.send?.(reply);
		});
});
