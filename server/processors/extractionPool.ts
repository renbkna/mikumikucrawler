import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EXTRACTION_CONSTANTS, PDF_CONSTANTS, TIMEOUT_CONSTANTS } from "../constants.js";
import type { ProcessedContent } from "../types.js";
import { raceAbort } from "../utils/abort.js";
import { runWithTimeout } from "../utils/timeout.js";
import { WorkPermitPool } from "../utils/WorkPermitPool.js";
import type { ExtractionReply, ExtractionTask } from "./extractionWorker.js";

const IDLE_MS = 15000;
const WORKER_FILE = fileURLToPath(new URL("./extractionWorker.ts", import.meta.url));

const startWorker = () =>
	fork(WORKER_FILE, {
		// Ends the worker whenever the server ends, also when the server crashes or is killed.
		execArgv: ["--no-orphans"],
		serialization: "advanced",
		stdio: ["ignore", "inherit", "inherit", "ipc"],
	});

/** Ends a worker, also in the middle of a document, and resolves once its process is gone. */
async function stop(worker: ChildProcess): Promise<void> {
	if (worker.pid === undefined || worker.exitCode !== null || worker.signalCode !== null) return;
	const gone = Promise.withResolvers<void>();
	worker.once("exit", () => gone.resolve());
	worker.kill("SIGKILL");
	await gone.promise;
}

/** Rejects when the worker cannot answer or `signal` aborts. The worker is unusable after that. */
async function ask(
	worker: ChildProcess,
	task: ExtractionTask,
	signal: AbortSignal,
): Promise<ExtractionReply> {
	const reply = Promise.withResolvers<ExtractionReply>();
	const exited = (_code: number | null, killedBy: NodeJS.Signals | null) =>
		reply.reject(
			new Error(
				// A worker ends itself this way at its memory ceiling, and so does a system without memory.
				killedBy === "SIGKILL"
					? `${task.kind.toUpperCase()} processing ran out of memory`
					: "Extraction worker exited without a result",
			),
		);
	worker.once("message", reply.resolve);
	worker.once("error", reply.reject);
	worker.once("exit", exited);
	try {
		// A worker that could not start has no channel. Its error follows and says why.
		if (worker.pid !== undefined) worker.send(task);
		return await raceAbort(reply.promise, signal);
	} finally {
		worker.off("message", reply.resolve);
		worker.off("error", reply.reject);
		worker.off("exit", exited);
	}
}

/**
 * Processes that read documents one at a time. Parsing never yields and can take any amount of
 * memory, so only the end of its process interrupts it and frees everything. A worker is reused
 * after it has read a document successfully, if at least half of its memory is free for the next.
 */
class ExtractionWorkers {
	private readonly permits: WorkPermitPool;
	private readonly idle = new Map<ChildProcess, ReturnType<typeof setTimeout>>();

	constructor(
		limit: number,
		private readonly timeoutMs: number,
	) {
		this.permits = new WorkPermitPool(limit);
	}

	/** The caller's signal bounds the wait for a worker. The time limit starts once there is one. */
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
		let reusable = false;
		try {
			const { result, residentBytes } = await ask(worker, task, signal);
			if (result.type === "failed") throw new Error(result.message);
			reusable = residentBytes <= EXTRACTION_CONSTANTS.MAX_WORKER_BYTES / 2;
			return result.content;
		} finally {
			if (reusable) this.park(worker);
			else await stop(worker);
		}
	}

	private take(): ChildProcess {
		const cached = this.idle.keys().next().value;
		if (cached) {
			this.forget(cached);
			cached.ref();
			return cached;
		}
		const worker = startWorker();
		// An error can also come after the answer. Unheard, it would end the server.
		worker.on("error", () => this.retire(worker));
		worker.once("exit", () => this.forget(worker));
		return worker;
	}

	private park(worker: ChildProcess): void {
		worker.unref();
		const expiry = setTimeout(() => this.retire(worker), IDLE_MS);
		expiry.unref();
		this.idle.set(worker, expiry);
	}

	private retire(worker: ChildProcess): void {
		this.forget(worker);
		void stop(worker);
	}

	private forget(worker: ChildProcess): void {
		clearTimeout(this.idle.get(worker));
		this.idle.delete(worker);
	}
}

// A PDF can take long. With a worker of its own it does not hold up other pages.
const textWorkers = new ExtractionWorkers(2, TIMEOUT_CONSTANTS.CONTENT_PROCESSING);
const workers: Record<ExtractionTask["kind"], ExtractionWorkers> = {
	html: textWorkers,
	json: textWorkers,
	pdf: new ExtractionWorkers(PDF_CONSTANTS.MAX_CONCURRENT, PDF_CONSTANTS.PROCESSING_TIMEOUT_MS),
};

/** Reads one document outside the server's process. Rejects once its worker has stopped. */
export const extractDocument = (
	task: ExtractionTask,
	signal?: AbortSignal,
): Promise<ProcessedContent> => workers[task.kind].run(task, signal);
