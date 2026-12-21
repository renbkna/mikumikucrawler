import { parentPort } from "node:worker_threads";
import type { ContentProcessingResult } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { extractHtml, type HtmlTask } from "./htmlExtraction.js";

const parent = parentPort;
if (!parent) throw new Error("HTML extraction requires a worker port");
parent.on("message", (task: HtmlTask) => {
	let result: ContentProcessingResult;
	try {
		result = { type: "processed", content: extractHtml(task) };
	} catch (error) {
		result = { type: "failed", message: getErrorMessage(error) };
	}
	parent.postMessage(result);
});
