import { parentPort } from "node:worker_threads";
import type { ContentProcessingResult, ProcessedContent } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { extractHtml, type HtmlTask } from "./htmlExtraction.js";
import { extractJson } from "./jsonExtraction.js";
import { extractPdf } from "./pdfExtraction.js";

/** One document for an extraction thread. */
export type ExtractionTask =
	| ({ kind: "html" } & HtmlTask)
	| { kind: "json"; source: string }
	| { kind: "pdf"; bytes: Uint8Array };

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

const parent = parentPort;
if (!parent) throw new Error("Document extraction requires a worker port");
parent.on("message", (task: ExtractionTask) => {
	void Promise.try(extract, task)
		.then(
			(content): ContentProcessingResult => ({ type: "processed", content }),
			(error): ContentProcessingResult => ({ type: "failed", message: getErrorMessage(error) }),
		)
		.then((result) => parent.postMessage(result));
});
