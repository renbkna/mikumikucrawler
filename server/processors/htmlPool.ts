import { Worker } from "node:worker_threads";
import { TIMEOUT_CONSTANTS } from "../constants.js";
import type { ContentProcessingResult, ProcessedContent } from "../types.js";
import { raceAbort } from "../utils/abort.js";
import { runWithTimeout } from "../utils/timeout.js";
import { WorkPermitPool } from "../utils/WorkPermitPool.js";
import type { HtmlTask } from "./htmlExtraction.js";

// One outstanding message per worker. The item deadline bounds queueing;
// the five-second parsing budget starts only after admission.
const permits = new WorkPermitPool(2);
const idle = new Map<Worker, ReturnType<typeof setTimeout>>();

function forget(worker: Worker) {
	clearTimeout(idle.get(worker));
	idle.delete(worker);
}

function take() {
	const cached = idle.keys().next().value;
	if (cached) {
		forget(cached);
		cached.ref();
		return cached;
	}
	const worker = new Worker(new URL("./htmlWorker.ts", import.meta.url));
	worker.once("exit", () => forget(worker));
	return worker;
}

function park(worker: Worker) {
	worker.unref();
	const expiry = setTimeout(() => {
		forget(worker);
		void worker.terminate();
	}, 15000);
	expiry.unref();
	idle.set(worker, expiry);
}

async function extract(task: HtmlTask, signal: AbortSignal): Promise<ContentProcessingResult> {
	const worker = take();
	const result = Promise.withResolvers<ContentProcessingResult>();
	const fail = () => result.reject(new Error("HTML worker exited during extraction"));
	worker.once("message", result.resolve);
	worker.once("error", result.reject);
	worker.once("exit", fail);
	try {
		worker.postMessage(task);
		const response = await raceAbort(result.promise, signal);
		park(worker);
		return response;
	} catch (error) {
		// An interrupted synchronous parse must never reply to a later request.
		await worker.terminate();
		throw error;
	} finally {
		worker.off("message", result.resolve);
		worker.off("error", result.reject);
		worker.off("exit", fail);
	}
}

export async function processHtml(task: HtmlTask, signal?: AbortSignal): Promise<ProcessedContent> {
	const release = await permits.acquire(signal);
	try {
		const result = await runWithTimeout({
			timeoutMs: TIMEOUT_CONSTANTS.CONTENT_PROCESSING,
			operationName: `HTML processing for ${task.url}`,
			...(signal ? { signal } : {}),
			run: (active) => extract(task, active),
		});
		if (result.type === "failed") throw new Error(result.message);
		return result.content;
	} finally {
		release();
	}
}
