import type {
	ActiveCrawlStatus,
	CrawlEventMap,
	CrawlEventType,
	CrawlLogLevel,
	CrawlResult,
	CrawlSummary,
} from "../../shared/contracts/index.js";
import { isResumableCrawlStatus, isSettledCrawlEventType } from "../../shared/contracts/index.js";
import type { Logger } from "../config/logging.js";
import { DOMAIN_DELAY_CONSTANTS } from "../constants.js";
import { CrawlQueue, type QueueItem } from "../domain/crawl/CrawlQueue.js";
import { CrawlState } from "../domain/crawl/CrawlState.js";
import { DynamicRenderer } from "../domain/crawl/DynamicRenderer.js";
import { FetchService } from "../domain/crawl/FetchService.js";
import { HostSchedule } from "../domain/crawl/HostSchedule.js";
import { PagePipeline, type PageProcessResult } from "../domain/crawl/PagePipeline.js";
import type { RobotsService } from "../domain/crawl/RobotsService.js";
import type { BrowserHost } from "../domain/crawl/rendering/BrowserHost.js";
import type { CrawlRenderer } from "../domain/crawl/rendering/contracts.js";
import type { HttpClient } from "../outbound/HttpClient.js";
import type { StorageRepos } from "../storage/db.js";
import { raceAbort } from "../utils/abort.js";
import { getErrorMessage, toError } from "../utils/helpers.js";
import type { AcquireWork } from "../utils/WorkPermitPool.js";
import type { EventStream } from "./EventStream.js";

interface CrawlRuntimeDependencies {
	logger: Logger;
	repos: StorageRepos;
	/** Re-reserves durable capacity for the pages this crawl may still store. */
	reserveStorage(pagesScanned: number): void;
	eventStream: EventStream;
	httpClient: HttpClient;
	robotsService: RobotsService;
	dynamicRenderer?: CrawlRenderer;
	browserHost?: BrowserHost;
	acquirePdfWork?: AcquireWork;
	allowLocalhostSeed?: boolean;
	onSettled: () => void;
}

/**
 * - initializing: restoring state and starting the renderer; no page work yet
 * - crawling: dispatching and settling page work
 * - settling: the run failed; late page results are discarded
 * - inactive: the final status is persisted; no further work or status writes
 */
type RuntimePhase = "initializing" | "crawling" | "settling" | "inactive";

/**
 * How a stop request ends the run. A force stop discards pending work; an interrupt
 * (process shutdown or a storage failure) keeps it resumable. Once interrupted, a force
 * stop is ignored, and an interrupt after a force stop still ends the run as stopped.
 */
type StopIntent = "pause" | "force-stop" | "interrupt";

export class CrawlRuntime {
	private readonly state: CrawlState;
	private readonly queue: CrawlQueue;
	private readonly dynamicRenderer: CrawlRenderer;
	private readonly pipeline: PagePipeline;
	private readonly activeTasks = new Set<Promise<void>>();
	private wakeScheduler: (() => void) | undefined;
	private readonly lifecycleController = new AbortController();
	private runPromise: Promise<void> | null = null;
	private phase: RuntimePhase = "initializing";
	private stopIntent: StopIntent | null = null;
	private activeTaskFailure: Error | undefined;
	private sequence: number;
	private readonly resume: boolean;

	constructor(
		private readonly initial: CrawlSummary,
		private readonly deps: CrawlRuntimeDependencies,
	) {
		const { id, options, status, startedAt } = initial;
		this.resume = isResumableCrawlStatus(status);
		if (status !== "pending" && !this.resume) {
			throw new Error(`Cannot start runtime from ${status} crawl ${id}`);
		}
		this.sequence = initial.eventSequence;
		this.state = new CrawlState(options, {
			initialCounters: initial.counters,
			...(startedAt === null ? {} : { startedAtMs: Date.parse(startedAt) }),
		});
		const hosts = new HostSchedule(options.crawlDelay, {
			records: this.resume ? deps.repos.crawlDomainState.listByCrawlId(id) : [],
			onChanged: (record) => this.withStorage(() => deps.repos.crawlDomainState.upsert(id, record)),
			onLineCleared: () => this.wakeScheduler?.(),
		});
		const seed = deps.allowLocalhostSeed ? { localSeedUrl: options.target } : {};
		const transport = { logger: deps.logger, httpClient: deps.httpClient, ...seed };
		this.dynamicRenderer =
			deps.dynamicRenderer ??
			new DynamicRenderer({
				enabled: options.dynamic,
				...(deps.browserHost ? { host: deps.browserHost } : {}),
				...transport,
			});
		const eventSink = {
			log: (message: string, level: CrawlLogLevel = "info") =>
				this.publish("crawl.log", {
					message,
					level,
				}),
		};
		const fetchService = new FetchService({
			onAcquisition: (mode, url) => eventSink.log(`[${mode}] ${url}`),
			...transport,
			dynamicRenderer: this.dynamicRenderer,
			...(deps.acquirePdfWork === undefined ? {} : { acquirePdfWork: deps.acquirePdfWork }),
		});
		this.queue = new CrawlQueue(
			options,
			this.state,
			hosts,
			{
				enqueueMany: (items) =>
					this.withStorage(() => deps.repos.crawlQueue.enqueueMany(id, items)),
				reschedule: (item) => this.withStorage(() => deps.repos.crawlQueue.reschedule(id, item)),
				clear: () => deps.repos.crawlQueue.clear(id),
			},
			() => this.wakeScheduler?.(),
		);
		this.pipeline = new PagePipeline({
			options,
			state: this.state,
			hosts,
			queue: this.queue,
			fetchService,
			robotsService: deps.robotsService,
			eventSink,
			logger: deps.logger,
			...seed,
		});
	}

	/**
	 * Runs one storage operation of this crawl. A failed one leaves the saved crawl as it was,
	 * so the run ends interrupted and keeps its queue. Some operations run inside transport
	 * callbacks. Abort here, before a transport can turn the error into a retry or page failure.
	 */
	private withStorage<T>(operation: () => T): T {
		try {
			return operation();
		} catch (error) {
			if (!this.lifecycleController.signal.aborted) {
				this.stopIntent = "interrupt";
				this.state.requestStop(`Storage failed: ${getErrorMessage(error)}`, {
					overrideReason: true,
				});
				this.lifecycleController.abort(this.stopSignalReason);
				this.wakeScheduler?.();
			}
			throw error;
		}
	}

	/** Last allocated sequence, including any delivery gap clients must recover. */
	get eventSequence(): number {
		return this.sequence;
	}

	/** Page and settlement transactions already committed the sequence with their data. */
	private publish<TType extends CrawlEventType>(type: TType, payload: CrawlEventMap[TType]): void {
		const sequence = this.sequence + 1;
		if (type !== "crawl.page" && !isSettledCrawlEventType(type)) {
			this.withStorage(() =>
				this.deps.repos.crawlRuns.advanceEventSequence(this.initial.id, sequence),
			);
		}
		this.sequence = sequence;
		this.deps.eventStream.publish(this.initial.id, sequence, type, payload);
	}

	private get stopSignalReason(): Error {
		return new Error(this.state.stopReason ?? "Runtime stop requested");
	}

	private persistActiveStatus(status: Exclude<ActiveCrawlStatus, "pending">): void {
		const stopReason = status === "pausing" || status === "stopping" ? this.state.stopReason : null;
		this.withStorage(() =>
			this.deps.repos.crawlRuns.transition(this.initial.id, status, {
				stopReason,
				eventSequence: this.sequence,
			}),
		);
	}

	/** Persists a settled status carrying the sequence of the event about to announce it. */
	private persistSettledStatus(
		status: "paused" | "completed" | "stopped" | "failed",
		stopReason: string | null,
	) {
		const settled = this.withStorage(() =>
			this.deps.repos.crawlRuns.transition(this.initial.id, status, {
				stopReason,
				eventSequence: this.sequence + 1,
			}),
		);
		this.phase = "inactive";
		return settled;
	}

	private emitProgress(result?: CrawlResult) {
		this.publish("crawl.progress", {
			...(result ? { result } : {}),
			...this.state.buildProgress({
				activeRequests: this.queue.activeCount,
				queueLength: this.queue.pendingCount,
			}),
		});
	}

	private async seedInitialQueue(): Promise<void> {
		if (this.resume) {
			this.state.restoreTerminals(
				this.withStorage(() => this.deps.repos.crawlItems.listTerminalUrls(this.initial.id)),
			);
		}

		const pending = this.withStorage(() => this.deps.repos.crawlQueue.listPending(this.initial.id));
		if (pending.length === 0 && !this.resume) {
			throw new Error("New crawl is missing its durably committed initial queue item");
		}
		this.queue.restore(pending);
	}

	start(): Promise<void> {
		this.runPromise ??= this.run();
		return this.runPromise;
	}

	waitUntilSettled(): Promise<void> {
		return this.runPromise ?? Promise.resolve();
	}

	async requestPause(reason = "Pause requested"): Promise<void> {
		if (this.stopIntent === "force-stop" || this.stopIntent === "interrupt") {
			return this.waitUntilSettled();
		}

		this.stopIntent = "pause";
		this.state.requestStop(reason);
		this.wakeScheduler?.();
		if (this.phase === "crawling") {
			this.persistActiveStatus("pausing");
		}
		await this.waitUntilSettled();
	}

	async requestForceStop(reason = "Force stop requested"): Promise<void> {
		if (this.stopIntent === "interrupt") {
			return this.waitUntilSettled();
		}

		this.stopIntent = "force-stop";
		this.state.requestStop(reason, { overrideReason: true });
		this.lifecycleController.abort(this.stopSignalReason);
		this.wakeScheduler?.();
		if (this.phase === "crawling" || this.phase === "initializing") {
			this.persistActiveStatus("stopping");
		}
		this.queue.discard();
		await this.dynamicRenderer.close();
		await this.waitUntilSettled();
	}

	async interrupt(reason = "Runtime interrupted"): Promise<void> {
		const forceStopping = this.stopIntent === "force-stop";
		if (!forceStopping) this.stopIntent = "interrupt";
		this.state.requestStop(reason, { overrideReason: !forceStopping });
		this.lifecycleController.abort(this.stopSignalReason);
		this.wakeScheduler?.();

		await this.dynamicRenderer.close();
	}

	private launchWork(item: QueueItem): void {
		const task = this.runWorker(item).finally(() => {
			this.activeTasks.delete(task);
			this.wakeScheduler?.();
		});
		this.activeTasks.add(task);
	}

	private async runWorker(item: QueueItem): Promise<void> {
		const { signal } = this.lifecycleController;
		try {
			const result = await this.pipeline.process(item, signal).catch((error: unknown) => {
				if (!signal.aborted) throw error;
				return null;
			});
			if (this.phase !== "crawling" || this.activeTaskFailure) return;
			this.finalizeItem(item, signal.aborted ? null : result);
		} catch (error) {
			// Record a failed commit before another ready worker can apply its result.
			this.activeTaskFailure ??= toError(error);
		}
	}

	/** One cancellable wait for the next eligible page, worker settlement or stop request. */
	private async dispatch(): Promise<void> {
		while (true) {
			if (this.activeTaskFailure) throw this.activeTaskFailure;
			let waitMs = 0;
			if (
				!this.state.isStopRequested &&
				this.queue.activeCount < this.initial.options.maxConcurrentRequests
			) {
				const ready = this.queue.nextReady();
				if (ready.item) {
					this.launchWork(ready.item);
					continue;
				}
				waitMs = ready.waitMs;
			}
			if (!waitMs && this.activeTasks.size === 0) return;

			const wake = Promise.withResolvers<void>();
			this.wakeScheduler = wake.resolve;
			const timer =
				waitMs > 0
					? setTimeout(wake.resolve, Math.min(waitMs, DOMAIN_DELAY_CONSTANTS.MAX_MS))
					: undefined;
			await wake.promise;
			clearTimeout(timer);
			this.wakeScheduler = undefined;
		}
	}

	private finalizeItem(item: QueueItem, result: PageProcessResult | null): void {
		if (!result || result.outcome === "rescheduled") {
			this.state.releaseAttempt(item.url);
			this.queue.markDone(item);
			this.emitProgress();
			return;
		}
		const pageSequence = this.sequence + (result.outcome === "success" ? 1 : 0);
		const commit = this.withStorage(() =>
			this.deps.repos.crawlItems.commitCompletedItem({
				crawlId: this.initial.id,
				url: item.url,
				eventSequence: pageSequence,
				...result,
			}),
		);
		try {
			this.state.applyCommittedTerminal(commit);
			if (result.outcome === "success") {
				if (commit.type !== "page-persisted")
					throw new Error("Page completion did not return its persisted identity");
				this.publish("crawl.page", {
					...result.eventPayload,
					id: commit.pageId,
					// Each success inserts one page and increments this counter in the same transaction.
					pageCount: commit.counters.successCount,
				});
			}
			this.queue.markDone(item);
			this.emitProgress(commit.result);
		} catch (error) {
			// The result is durable. Never reuse its missing progress sequence for
			// crawl.failed, which would leave subscribers unaware they need a snapshot.
			this.sequence = pageSequence + 1;
			throw error;
		}
		this.withStorage(() => this.deps.reserveStorage(commit.counters.pagesScanned));
	}

	private async initializeRuntime(): Promise<void> {
		const { signal } = this.lifecycleController;
		signal.throwIfAborted();
		this.persistActiveStatus("starting");
		await this.seedInitialQueue();
		signal.throwIfAborted();
		if (this.queue.pendingCount > 0) {
			const initResult = await raceAbort(this.dynamicRenderer.initialize(signal), signal);
			signal.throwIfAborted();
			if (!initResult.dynamicEnabled && initResult.fallbackLog) {
				this.publish("crawl.log", { message: initResult.fallbackLog, level: "warn" });
			}
		}
		// A fallback notification can synchronously initiate shutdown.
		signal.throwIfAborted();
		this.phase = "crawling";
		this.persistActiveStatus(this.state.isStopRequested ? "pausing" : "running");
		this.publish("crawl.started", {
			target: this.initial.options.target,
			resume: this.resume,
			// A renderer that never had work to start stays available; only a failed start disables it.
			dynamicRendering: this.dynamicRenderer.isEnabled(),
		});
		this.emitProgress();
	}

	private finishStopped(): void {
		const stopReason = this.state.stopReason ?? "Crawl stopped";
		const stopped = this.persistSettledStatus("stopped", stopReason);
		this.publish("crawl.stopped", {
			stopReason,
			counters: stopped.counters,
		});
	}

	get isActive(): boolean {
		return this.phase !== "inactive";
	}

	/** Settles a run that ended by request; false when nothing requested an early end. */
	private finalizeRequestedLifecycle(): boolean {
		if (this.phase === "inactive") return true;
		// Subscribers can escalate a pause during either synchronous notification.
		// Read the winning intent only after both notifications have returned.
		if (this.stopIntent === "pause") {
			this.publish("crawl.log", {
				message: this.state.stopReason ?? "Crawl paused",
				level: "info",
			});
			this.emitProgress();
		}
		switch (this.stopIntent) {
			case "force-stop":
				this.finishStopped();
				return true;
			case "interrupt":
				this.deps.repos.crawlRuns.transition(this.initial.id, "interrupted", {
					stopReason: this.state.stopReason ?? "Process shutdown",
					eventSequence: this.sequence,
				});
				this.phase = "inactive";
				return true;
			case "pause": {
				const paused = this.persistSettledStatus("paused", this.state.stopReason);
				this.publish("crawl.paused", {
					stopReason: this.state.stopReason,
					counters: paused.counters,
				});
				return true;
			}
			case null:
				// The crawl state can stop itself (page budget, circuit breaker) without a request.
				if (!this.state.isStopRequested) return false;
				this.finishStopped();
				return true;
		}
	}

	private async run(): Promise<void> {
		try {
			await this.initializeRuntime();

			await this.dispatch();
			await this.dynamicRenderer.close();
			if (this.finalizeRequestedLifecycle()) return;

			const completed = this.persistSettledStatus("completed", null);
			this.publish("crawl.completed", {
				counters: completed.counters,
			});
		} catch (error) {
			if (!this.isActive) throw error;
			this.phase = "settling";
			// Only a force stop or an interrupt aborts earlier. It already decided how the run ends.
			const endRequested = this.lifecycleController.signal.aborted;
			this.lifecycleController.abort(toError(error));
			await Promise.allSettled(this.activeTasks);
			await this.dynamicRenderer.close();
			if (endRequested && this.finalizeRequestedLifecycle()) return;
			const message = getErrorMessage(error);
			const failed = this.persistSettledStatus("failed", message);
			this.publish("crawl.failed", {
				error: message,
				counters: failed.counters,
			});
		} finally {
			if (!this.isActive) this.deps.onSettled();
		}
	}
}
