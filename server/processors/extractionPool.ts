import { Worker } from "node:worker_threads";
import { PDF_CONSTANTS, TIMEOUT_CONSTANTS } from "../constants.js";
import type { ContentProcessingResult, ProcessedContent } from "../types.js";
import { raceAbort } from "../utils/abort.js";
import { runWithTimeout } from "../utils/timeout.js";
import { WorkPermitPool } from "../utils/WorkPermitPool.js";
import type { ExtractionTask } from "./extractionWorker.js";

const IDLE_MS = 15000;

function send(worker: Worker, task: ExtractionTask) {
	if (task.kind !== "pdf") return worker.postMessage(task);
	// A transfer empties the sender's memory, and small Buffers share theirs. Move a copy instead.
	const bytes = new Uint8Array(task.bytes);
	worker.postMessage({ ...task, bytes } satisfies ExtractionTask, [bytes.buffer]);
}

/**
 * Threads that read documents one at a time. Parsing never yields, so ending the thread is the
 * only way to interrupt it. A thread is reused only after it has read a document successfully.
 */
class ExtractionThreads {
	private readonly permits: WorkPermitPool;
	private readonly idle = new Map<Worker, ReturnType<typeof setTimeout>>();

	constructor(
		limit: number,
		private readonly timeoutMs: number,
	) {
		this.permits = new WorkPermitPool(limit);
	}

	/** The caller's signal bounds the wait for a thread. The time limit starts once there is one. */
	async run(task: ExtractionTask, signal?: AbortSignal): Promise<ProcessedContent> {
		const release = await this.permits.acquire(signal);
		try {
			return await runWithTimeout({
				timeoutMs: this.timeoutMs,
				operationName: `${task.kind.toUpperCase()} processing`,
				...(signal ? { signal } : {}),
				run: (active) => this.extract(task, active),
			});
		} finally {
			release();
		}
	}

	private async extract(task: ExtractionTask, signal: AbortSignal): Promise<ProcessedContent> {
		const worker = this.take();
		const reply = Promise.withResolvers<ContentProcessingResult>();
		const exited = () => reply.reject(new Error("Extraction worker exited without a result"));
		worker.once("message", reply.resolve);
		worker.once("error", reply.reject);
		worker.once("exit", exited);
		try {
			send(worker, task);
			const result = await raceAbort(reply.promise, signal);
			if (result.type === "failed") throw new Error(result.message);
			this.park(worker);
			return result.content;
		} catch (error) {
			await worker.terminate();
			throw error;
		} finally {
			worker.off("message", reply.resolve);
			worker.off("error", reply.reject);
			worker.off("exit", exited);
		}
	}

	private take(): Worker {
		const cached = this.idle.keys().next().value;
		if (cached) {
			this.forget(cached);
			cached.ref();
			return cached;
		}
		const worker = new Worker(new URL("./extractionWorker.ts", import.meta.url));
		// pdf.js can throw once more after its answer. Unheard, that error would reach the server.
		worker.on("error", () => this.forget(worker));
		worker.once("exit", () => this.forget(worker));
		return worker;
	}

	private park(worker: Worker): void {
		worker.unref();
		const expiry = setTimeout(() => {
			this.forget(worker);
			void worker.terminate();
		}, IDLE_MS);
		expiry.unref();
		this.idle.set(worker, expiry);
	}

	private forget(worker: Worker): void {
		clearTimeout(this.idle.get(worker));
		this.idle.delete(worker);
	}
}

// A PDF can take long. On a thread of its own it does not hold up other pages.
const textThreads = new ExtractionThreads(2, TIMEOUT_CONSTANTS.CONTENT_PROCESSING);
const threads: Record<ExtractionTask["kind"], ExtractionThreads> = {
	html: textThreads,
	json: textThreads,
	pdf: new ExtractionThreads(1, PDF_CONSTANTS.PROCESSING_TIMEOUT_MS),
};

/** Reads one document away from the server's thread. Rejects once its thread has stopped. */
export const extractDocument = (
	task: ExtractionTask,
	signal?: AbortSignal,
): Promise<ProcessedContent> => threads[task.kind].run(task, signal);
