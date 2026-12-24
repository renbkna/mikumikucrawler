import type { CrawlLogLevel, CrawlSummary } from "../../shared/contracts/index.js";
import { isResumableCrawlStatus } from "../../shared/contracts/index.js";
import type { Logger } from "../config/logging.js";
import { DOMAIN_DELAY_CONSTANTS } from "../constants.js";
import { CrawlQueue, type QueueItem } from "../domain/crawl/CrawlQueue.js";
import { CrawlState, endsAtOnce, type StopRequest } from "../domain/crawl/CrawlState.js";
import { FetchService } from "../domain/crawl/FetchService.js";
import { HostSchedule } from "../domain/crawl/HostSchedule.js";
import { PagePipeline, type PageProcessResult } from "../domain/crawl/PagePipeline.js";
import type { RobotsService } from "../domain/crawl/RobotsService.js";
import type { CrawlRenderer } from "../domain/crawl/rendering/contracts.js";
import type { HttpClient } from "../outbound/HttpClient.js";
import type { StorageRepos } from "../storage/db.js";
import { raceAbort } from "../utils/abort.js";
import { getErrorMessage, toError } from "../utils/helpers.js";
import type { AcquireWork } from "../utils/WorkPermitPool.js";
import type { EventStream } from "./EventStream.js";
import { RunRecord } from "./RunRecord.js";

interface CrawlRuntimeDependencies {
	logger: Logger;
	repos: StorageRepos;
	/** Re-reserves durable capacity for the pages this crawl may still store. */
	reserveStorage(pagesScanned: number): void;
	eventStream: EventStream;
	httpClient: HttpClient;
	robotsService: RobotsService;
	/** Renders for this crawl alone, in the browser that all crawls share. */
	dynamicRenderer: CrawlRenderer;
	/** Limits how many PDFs all crawls together hold in memory. */
	acquirePdfWork: AcquireWork;
	/** The seed URL granted the localhost capability on its first request, if any. */
	localSeedUrl: string | null;
	onSettled: () => void;
}

/**
 * - initializing: restoring state and starting the renderer; no page work yet
 * - crawling: dispatching and settling page work
 * - settling: the run failed; late page results are discarded
 */
type RuntimeStage = "initializing" | "crawling" | "settling";

export class CrawlRuntime {
	private readonly record: RunRecord;
	private readonly state: CrawlState;
	private readonly queue: CrawlQueue;
	private readonly pipeline: PagePipeline;
	private readonly activeTasks = new Set<Promise<void>>();
	private wakeScheduler: (() => void) | undefined;
	private readonly lifecycleController = new AbortController();
	private runPromise: Promise<void> | null = null;
	private stage: RuntimeStage = "initializing";
	private activeTaskFailure: Error | undefined;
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
		this.state = new CrawlState(options, {
			initialCounters: initial.counters,
			...(startedAt === null ? {} : { startedAtMs: Date.parse(startedAt) }),
		});
		this.record = new RunRecord(initial, {
			repos: deps.repos,
			eventStream: deps.eventStream,
			withStorage: (operation) => this.withStorage(operation),
			progress: () =>
				this.state.buildProgress({
					activeRequests: this.queue.activeCount,
					queueLength: this.queue.pendingCount,
				}),
		});
		const eventSink = {
			log: (message: string, level: CrawlLogLevel = "info") =>
				this.record.publish("crawl.log", { message, level }),
		};
		const hosts = new HostSchedule(options.crawlDelay, {
			records: this.resume ? deps.repos.crawlDomainState.listByCrawlId(id) : [],
			onChanged: (record) => this.withStorage(() => deps.repos.crawlDomainState.upsert(id, record)),
			onClosed: (host, until) => {
				const seconds = Math.ceil((until - Date.now()) / 1000);
				eventSink.log(`[Crawler] Postponed: ${host} asked to wait ${seconds}s`);
			},
			onLineCleared: () => this.wakeScheduler?.(),
		});
		const fetchService = new FetchService({
			onAcquisition: (mode, url) => eventSink.log(`[${mode}] ${url}`),
			logger: deps.logger,
			httpClient: deps.httpClient,
			dynamicRenderer: deps.dynamicRenderer,
			acquirePdfWork: deps.acquirePdfWork,
		});
		this.queue = new CrawlQueue(
			options,
			this.state,
			hosts,
			{
				enqueue: (item) => this.withStorage(() => deps.repos.crawlQueue.enqueue(id, item)),
				shortenPath: (item) => this.withStorage(() => deps.repos.crawlQueue.shortenPath(id, item)),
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
			localSeedUrl: deps.localSeedUrl,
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
				this.stop({ intent: "interrupt", reason: `Storage failed: ${getErrorMessage(error)}` });
			}
			throw error;
		}
	}

	get eventSequence(): number {
		return this.record.eventSequence;
	}

	get isActive(): boolean {
		return !this.record.isFinal;
	}

	private get phase(): RuntimeStage | "inactive" {
		return this.record.isFinal ? "inactive" : this.stage;
	}

	/** Asks the run to end early and returns the request that decides how it ends. */
	private stop(request: StopRequest): StopRequest {
		const decided = this.state.requestStop(request);
		if (endsAtOnce(decided)) this.lifecycleController.abort(new Error(decided.reason));
		this.wakeScheduler?.();
		return decided;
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

	async requestPause(): Promise<void> {
		const { intent, reason } = this.stop({ intent: "pause", reason: "Pause requested" });
		if (intent === "pause" && this.phase === "crawling") this.record.saveStatus("pausing", reason);
		await this.waitUntilSettled();
	}

	async requestForceStop(): Promise<void> {
		const { intent, reason } = this.stop({
			intent: "force-stop",
			reason: "Force stop requested",
		});
		if (intent === "force-stop") {
			if (this.phase === "crawling" || this.phase === "initializing") {
				this.record.saveStatus("stopping", reason);
			}
			this.queue.discard();
			await this.deps.dynamicRenderer.close();
		}
		await this.waitUntilSettled();
	}

	async interrupt(reason: string): Promise<void> {
		this.stop({ intent: "interrupt", reason });
		await this.deps.dynamicRenderer.close();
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
			if (!this.state.stop && this.queue.activeCount < this.initial.options.maxConcurrentRequests) {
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
			this.record.publishProgress();
			return;
		}
		const { counters } = this.record.savePage(item.url, result, (commit) => {
			this.state.applyCommittedTerminal(commit);
			this.queue.markDone(item);
		});
		this.withStorage(() => this.deps.reserveStorage(counters.pagesScanned));
	}

	private async initializeRuntime(): Promise<void> {
		const { signal } = this.lifecycleController;
		signal.throwIfAborted();
		this.record.saveStatus("starting", null);
		await this.seedInitialQueue();
		signal.throwIfAborted();
		if (this.queue.pendingCount > 0) {
			const warning = await raceAbort(this.deps.dynamicRenderer.initialize(signal), signal);
			signal.throwIfAborted();
			if (warning) this.record.publish("crawl.log", { message: warning, level: "warn" });
		}
		// A fallback notification can synchronously initiate shutdown.
		signal.throwIfAborted();
		this.stage = "crawling";
		const { stop } = this.state;
		this.record.saveStatus(stop ? "pausing" : "running", stop?.reason ?? null);
		this.record.publish("crawl.started", {
			target: this.initial.options.target,
			resume: this.resume,
			// A renderer that never had work to start stays available; only a failed start disables it.
			dynamicRendering: this.deps.dynamicRenderer.isEnabled(),
		});
		this.record.publishProgress();
	}

	/** Settles a run that has to end early; false when it may complete. */
	private finalizeRequestedLifecycle(): boolean {
		if (!this.isActive) return true;
		if (this.state.stop?.intent === "pause") {
			this.record.publish("crawl.log", { message: this.state.stop.reason, level: "info" });
			this.record.publishProgress();
		}
		// A subscriber can turn the pause into another stop during either notification.
		const { stop } = this.state;
		switch (stop?.intent) {
			case undefined:
				return false;
			case "pause":
				this.record.settle({ status: "paused", reason: stop.reason });
				return true;
			case "policy":
			case "force-stop":
				this.record.settle({ status: "stopped", reason: stop.reason });
				return true;
			case "interrupt":
				this.record.interrupt(stop.reason);
				return true;
		}
	}

	private async run(): Promise<void> {
		try {
			await this.initializeRuntime();

			await this.dispatch();
			await this.deps.dynamicRenderer.close();
			if (this.finalizeRequestedLifecycle()) return;

			this.record.settle({ status: "completed", reason: null });
		} catch (error) {
			if (!this.isActive) throw error;
			this.stage = "settling";
			// Only a force stop or an interrupt aborts earlier. It already decided how the run ends.
			const endRequested = this.lifecycleController.signal.aborted;
			this.lifecycleController.abort(toError(error));
			await Promise.allSettled(this.activeTasks);
			await this.deps.dynamicRenderer.close();
			if (endRequested && this.finalizeRequestedLifecycle()) return;
			this.record.settle({ status: "failed", reason: getErrorMessage(error) });
		} finally {
			if (!this.isActive) this.deps.onSettled();
		}
	}
}
