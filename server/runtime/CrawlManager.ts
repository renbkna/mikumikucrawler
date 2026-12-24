import { setTimeout as sleep } from "node:timers/promises";
import type {
	CrawlOptions,
	CrawlStatus,
	CrawlSummary,
	StopCrawlMode,
} from "../../shared/contracts/index.js";
import {
	crawlOptionsEqual,
	isActiveCrawlStatus,
	isResumableCrawlStatus,
	isTerminalCrawlStatus,
} from "../../shared/contracts/index.js";
import type { Logger } from "../config/logging.js";
import { CRAWL_QUEUE_CONSTANTS, PDF_CONSTANTS } from "../constants.js";
import { DynamicRenderer } from "../domain/crawl/DynamicRenderer.js";
import { RobotsService } from "../domain/crawl/RobotsService.js";
import { BrowserHost } from "../domain/crawl/rendering/BrowserHost.js";
import type { HttpClient } from "../outbound/HttpClient.js";
import type { DurableStorageBudget } from "../storage/DurableStorageBudget.js";
import type { StorageRepos } from "../storage/db.js";
import { getErrorMessage } from "../utils/helpers.js";
import { WorkPermitPool } from "../utils/WorkPermitPool.js";
import { CrawlRuntime } from "./CrawlRuntime.js";
import type { EventStream } from "./EventStream.js";

const SETTLEMENT_RETRY_MS = 1_000;
const REMEMBERED_UNRENDERED_CRAWLS = 1_000;

interface CreateCrawlManagerOptions {
	logger: Logger;
	repos: StorageRepos;
	eventStream: EventStream;
	httpClient: HttpClient;
	storageBudget: DurableStorageBudget;
	allowLocalhostSeed?: boolean;
}

interface RuntimeOwner {
	discard(): void;
	start(): void;
}

export type ResumeCrawlResult =
	| { type: "not-found" }
	| { type: "not-resumable"; crawl: CrawlSummary }
	| { type: "already-active"; crawl: CrawlSummary }
	| { type: "resumed"; crawl: CrawlSummary };

export type StopCrawlResult =
	| { type: "not-found" }
	| { type: "not-active"; crawl: CrawlSummary }
	| { type: "stopped"; crawl: CrawlSummary };

export type DeleteCrawlResult =
	{ type: "not-found" } | { type: "active"; crawl: CrawlSummary } | { type: "deleted" };

export class CrawlManagerClosingError extends Error {
	constructor() {
		super("Crawl service is shutting down");
		this.name = "CrawlManagerClosingError";
	}
}

export class CrawlIdentityConflictError extends Error {
	constructor(readonly crawlId: string) {
		super(`Crawl identity ${crawlId} is already bound to different options`);
		this.name = "CrawlIdentityConflictError";
	}
}

export class CrawlRuntimeCapacityError extends Error {
	constructor(readonly limit = CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES) {
		super(`Active crawl capacity reached (${limit})`);
		this.name = "CrawlRuntimeCapacityError";
	}
}

export class CrawlManager {
	private closing = false;
	private readonly browserHost: BrowserHost;
	private readonly robotsService: RobotsService;
	private readonly pdfWorkBudget = new WorkPermitPool(PDF_CONSTANTS.MAX_CONCURRENT);
	private readonly runtimes = new Map<string, CrawlRuntime>();
	/** Crawls whose latest run went on without a browser. A tab may read one only after its end. */
	private readonly unrenderedCrawls = new Set<string>();

	constructor(private readonly deps: CreateCrawlManagerOptions) {
		this.browserHost = new BrowserHost(deps.logger);
		this.robotsService = new RobotsService(deps.httpClient, deps.logger);
	}

	/** Reserves durable capacity for the pages a crawl may still store. */
	private reserveStorage(
		crawlId: string,
		options: CrawlOptions,
		pagesScanned: number,
		establish?: () => void,
	): void {
		this.deps.storageBudget.reserve(
			crawlId,
			{ maxPages: options.maxPages, pagesScanned },
			establish,
		);
	}

	/**
	 * Reserves capacity and establishes a runtime in one storage transaction, then
	 * starts it. Any failure releases the reservation and the runtime.
	 */
	private admitRuntime(
		crawlId: string,
		options: CrawlOptions,
		pagesScanned: number,
		establish: () => { owner: RuntimeOwner; rollback?: () => void },
	): void {
		let admitted: ReturnType<typeof establish> | undefined;
		try {
			this.reserveStorage(crawlId, options, pagesScanned, () => {
				admitted = establish();
			});
			admitted?.owner.start();
		} catch (error) {
			try {
				admitted?.owner.discard();
				admitted?.rollback?.();
			} finally {
				this.deps.storageBudget.release(crawlId);
			}
			throw error;
		}
	}

	private assertRuntimeCapacity(): void {
		if (this.activeRuntimeCount >= CRAWL_QUEUE_CONSTANTS.MAX_ACTIVE_RUNTIMES) {
			throw new CrawlRuntimeCapacityError();
		}
	}

	/** True while a runtime publishes events for the crawl. */
	hasLiveRuntime(crawlId: string): boolean {
		return this.runtimes.get(crawlId)?.isActive === true;
	}

	/** Whether the crawl's latest run renders. A restarted server knows only what was requested. */
	rendersJavaScript({ id, options }: CrawlSummary): boolean {
		return options.dynamic && !this.unrenderedCrawls.has(id);
	}

	private rememberUnrendered(crawlId: string): void {
		this.unrenderedCrawls.add(crawlId);
		if (this.unrenderedCrawls.size <= REMEMBERED_UNRENDERED_CRAWLS) return;
		const [oldest] = this.unrenderedCrawls;
		if (oldest !== undefined) this.unrenderedCrawls.delete(oldest);
	}

	get activeRuntimeCount(): number {
		let count = 0;
		for (const runtime of this.runtimes.values()) if (runtime.isActive) count++;
		return count;
	}

	recoverOrphanedActiveCrawls(): void {
		for (const crawl of this.deps.repos.crawlRuns.listActive()) {
			if (this.hasLiveRuntime(crawl.id)) {
				continue;
			}

			this.settleWithoutRuntime(crawl, {
				interruption: crawl.stopReason ?? "Runtime interrupted by process restart",
				eventSequence: crawl.eventSequence,
			});
		}
	}

	/** Saves the end of a crawl whose runtime cannot: a force stop is done, anything else can resume. */
	private settleWithoutRuntime(
		crawl: CrawlSummary,
		{ interruption, eventSequence }: { interruption: string; eventSequence: number },
	): void {
		const forceStopping = crawl.status === "stopping";
		this.deps.repos.crawlRuns.transition(crawl.id, forceStopping ? "stopped" : "interrupted", {
			stopReason: forceStopping
				? (crawl.stopReason ?? "Force stop completed during process recovery")
				: interruption,
			eventSequence,
		});
	}

	private createRuntime(crawl: CrawlSummary): RuntimeOwner {
		const { id: crawlId, options } = crawl;
		const releaseOwnership = (): void => {
			// A paused-event subscriber can already have replaced this runtime.
			if (this.runtimes.get(crawlId) !== runtime) return;
			this.runtimes.delete(crawlId);
			this.deps.storageBudget.release(crawlId);
			// Subscribers exist only while a runtime publishes; a settled crawl is read from snapshots.
			this.deps.eventStream.closeCrawl(crawlId);
		};
		const { logger, httpClient } = this.deps;
		const runtime = new CrawlRuntime(crawl, {
			logger,
			httpClient,
			localSeedUrl: this.deps.allowLocalhostSeed ? options.target : null,
			repos: this.deps.repos,
			reserveStorage: (pagesScanned) => this.reserveStorage(crawlId, options, pagesScanned),
			eventStream: this.deps.eventStream,
			robotsService: this.robotsService,
			dynamicRenderer: new DynamicRenderer({
				logger,
				httpClient,
				enabled: options.dynamic,
				host: this.browserHost,
				onUnavailable: () => this.rememberUnrendered(crawlId),
			}),
			acquirePdfWork: this.pdfWorkBudget.acquire,
			onSettled: releaseOwnership,
		});
		this.runtimes.set(crawlId, runtime);
		return {
			discard: releaseOwnership,
			start: () => {
				this.unrenderedCrawls.delete(crawlId);
				void runtime
					.start()
					.catch((error) => this.settleFailedRuntime(crawlId, runtime, error, releaseOwnership));
			},
		};
	}

	/**
	 * Settles a crawl when its runtime could not save its own end. While storage refuses that
	 * too, for example on a full disk, the failed runtime stays the owner and this tries again.
	 * A process restart recovers the crawl as well.
	 */
	private async settleFailedRuntime(
		crawlId: string,
		runtime: CrawlRuntime,
		error: unknown,
		releaseOwnership: () => void,
	): Promise<void> {
		for (let attempt = 1; this.runtimes.get(crawlId) === runtime; attempt++) {
			try {
				const persisted = this.deps.repos.crawlRuns.getById(crawlId);
				if (persisted && isActiveCrawlStatus(persisted.status)) {
					this.settleWithoutRuntime(persisted, {
						interruption: `Runtime settlement failed: ${getErrorMessage(error)}`,
						eventSequence: runtime.eventSequence,
					});
				}
				releaseOwnership();
			} catch (recoveryError) {
				if (attempt === 1) {
					this.deps.logger.error(
						`[Runtime] Failed to quarantine ${crawlId}; retrying until storage works or the process restarts: ${getErrorMessage(recoveryError)}`,
					);
				}
				if (this.closing) return;
				await sleep(SETTLEMENT_RETRY_MS, undefined, { ref: false });
			}
		}
	}

	create(crawlId: string, options: CrawlOptions): CrawlSummary {
		const existing = this.deps.repos.crawlRuns.getById(crawlId);
		if (existing) {
			if (!crawlOptionsEqual(existing.options, options)) {
				throw new CrawlIdentityConflictError(crawlId);
			}
			return existing;
		}
		if (this.closing) {
			throw new CrawlManagerClosingError();
		}
		this.assertRuntimeCapacity();

		this.admitRuntime(crawlId, options, 0, () => {
			const record = this.deps.repos.crawlRuns.createRun(crawlId, options);
			return {
				owner: this.createRuntime(record),
				rollback: () => this.deps.repos.crawlRuns.deleteRun(crawlId),
			};
		});
		const created = this.deps.repos.crawlRuns.getById(crawlId);
		if (!created) throw new Error(`Created crawl ${crawlId} is missing`);
		return created;
	}

	async stop(crawlId: string, mode: StopCrawlMode = "pause"): Promise<StopCrawlResult> {
		const record = this.deps.repos.crawlRuns.getById(crawlId);
		if (!record) return { type: "not-found" };
		if (isTerminalCrawlStatus(record.status)) {
			return { type: "stopped", crawl: record };
		}
		if (!isActiveCrawlStatus(record.status)) {
			return { type: "not-active", crawl: record };
		}

		const runtime = this.runtimes.get(crawlId);
		if (!runtime?.isActive) {
			return { type: "not-active", crawl: record };
		}

		if (mode === "force") {
			await runtime.requestForceStop();
		} else {
			await runtime.requestPause();
		}

		return {
			type: "stopped",
			crawl: this.deps.repos.crawlRuns.getById(crawlId) ?? record,
		};
	}

	resume(crawlId: string): ResumeCrawlResult {
		if (this.closing) {
			throw new CrawlManagerClosingError();
		}

		const record = this.deps.repos.crawlRuns.getById(crawlId);
		if (!record) return { type: "not-found" };
		if (this.hasLiveRuntime(crawlId)) {
			return { type: "already-active", crawl: record };
		}
		if (!isResumableCrawlStatus(record.status)) {
			return { type: "not-resumable", crawl: record };
		}
		this.assertRuntimeCapacity();
		this.admitRuntime(crawlId, record.options, record.counters.pagesScanned, () => ({
			owner: this.createRuntime(record),
		}));
		return {
			type: "resumed",
			crawl: this.deps.repos.crawlRuns.getById(crawlId) ?? record,
		};
	}

	get(crawlId: string) {
		return this.deps.repos.crawlRuns.getById(crawlId);
	}

	list(filters: { status?: CrawlStatus; from?: string; to?: string; limit: number }) {
		return this.deps.repos.crawlRuns.list(filters);
	}

	listResumable(limit: number) {
		return this.deps.repos.crawlRuns.listResumable(limit);
	}

	delete(crawlId: string): DeleteCrawlResult {
		const record = this.deps.repos.crawlRuns.getById(crawlId);
		if (!record) return { type: "not-found" };
		if (this.hasLiveRuntime(crawlId) || isActiveCrawlStatus(record.status)) {
			return { type: "active", crawl: record };
		}

		this.deps.repos.crawlRuns.deleteRun(crawlId);
		this.deps.storageBudget.release(crawlId);
		return { type: "deleted" };
	}

	async shutdownAll(): Promise<void> {
		this.closing = true;
		const runtimes = [...this.runtimes.values()].filter((runtime) => runtime.isActive);
		const robotsShutdown = this.robotsService.close();
		const interruptions: Promise<void>[] = [];
		for (const runtime of runtimes) {
			interruptions.push(runtime.interrupt("Process shutdown"));
		}

		await Promise.allSettled([robotsShutdown, ...interruptions]);
		await Promise.allSettled(runtimes.map((runtime) => runtime.waitUntilSettled()));
	}
}
