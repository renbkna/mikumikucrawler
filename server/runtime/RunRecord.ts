import type {
	ActiveCrawlStatus,
	CrawlEventMap,
	CrawlEventType,
	CrawlSummary,
	SettledCrawlEventType,
} from "../../shared/contracts/index.js";
import type { CommittedTerminal } from "../domain/crawl/completion.js";
import type { PageProcessResult } from "../domain/crawl/PagePipeline.js";
import type { StorageRepos } from "../storage/db.js";
import type { EventStream } from "./EventStream.js";

type Progress = CrawlEventMap["crawl.progress"];
type FinishedPage = Exclude<PageProcessResult, { outcome: "rescheduled" }>;

/** How a run ends for its subscribers. An interrupted run ends without an event. */
type RunEnd =
	| { status: "completed"; reason: null }
	| { status: "paused" | "stopped" | "failed"; reason: string };

interface RunRecordDependencies {
	repos: Pick<StorageRepos, "crawlRuns" | "crawlItems">;
	eventStream: EventStream;
	/** Runs one storage operation, and ends the run when it fails. */
	withStorage<T>(operation: () => T): T;
	progress(): Progress;
}

/**
 * What a run saves about itself, and the numbered events that tell its subscribers. The number of
 * an event is saved before its delivery, together with whatever the event announces. A client that
 * finds a number missing reads the saved crawl again.
 */
export class RunRecord {
	private readonly id: string;
	private sequence: number;
	private ended = false;

	constructor(
		{ id, eventSequence }: Pick<CrawlSummary, "id" | "eventSequence">,
		private readonly deps: RunRecordDependencies,
	) {
		this.id = id;
		this.sequence = eventSequence;
	}

	/** The last number given away, including those of events that were never delivered. */
	get eventSequence(): number {
		return this.sequence;
	}

	/** Whether the final status is saved. Nothing is written for this run afterwards. */
	get isFinal(): boolean {
		return this.ended;
	}

	/** Tells subscribers something that is not saved itself. */
	publish<TType extends Exclude<CrawlEventType, "crawl.page" | SettledCrawlEventType>>(
		type: TType,
		payload: CrawlEventMap[TType],
	): void {
		const { repos, withStorage } = this.deps;
		withStorage(() => repos.crawlRuns.advanceEventSequence(this.id, this.sequence + 1));
		this.deliver(type, payload);
	}

	publishProgress(result?: Progress["result"]): void {
		this.publish("crawl.progress", { ...(result ? { result } : {}), ...this.deps.progress() });
	}

	/** Delivers the event whose number, the next one, is already saved. */
	private deliver<TType extends CrawlEventType>(type: TType, payload: CrawlEventMap[TType]): void {
		this.sequence += 1;
		this.deps.eventStream.publish(this.id, this.sequence, type, payload);
	}

	saveStatus(status: Exclude<ActiveCrawlStatus, "pending">, stopReason: string | null): void {
		const { repos, withStorage } = this.deps;
		withStorage(() =>
			repos.crawlRuns.transition(this.id, status, { stopReason, eventSequence: this.sequence }),
		);
	}

	/**
	 * Saves how a page ended and tells subscribers. In between, `committed` brings the crawl in
	 * memory up to date.
	 */
	savePage(
		url: string,
		result: FinishedPage,
		committed: (commit: CommittedTerminal) => void,
	): CommittedTerminal {
		const { repos, withStorage } = this.deps;
		const pageSequence = this.sequence + (result.outcome === "success" ? 1 : 0);
		const commit = withStorage(() =>
			repos.crawlItems.commitCompletedItem({
				crawlId: this.id,
				url,
				eventSequence: pageSequence,
				...result,
			}),
		);
		try {
			committed(commit);
			if (result.outcome === "success") {
				if (commit.type !== "page-persisted")
					throw new Error("Page completion did not return its persisted identity");
				const { parentUrl } = commit.result;
				this.deliver("crawl.page", {
					...result.eventPayload,
					...(parentUrl === null ? {} : { parentUrl }),
					id: commit.pageId,
					// Each success inserts one page and increments this counter in the same transaction.
					pageCount: commit.counters.successCount,
				});
			}
			this.publishProgress(commit.result);
		} catch (error) {
			// The result is durable. Never reuse its missing progress sequence for
			// crawl.failed, which would leave subscribers unaware they need a snapshot.
			this.sequence = pageSequence + 1;
			throw error;
		}
		return commit;
	}

	/** Saves how the run ended together with the number of the event that says so. */
	settle({ status, reason }: RunEnd): void {
		const { repos, withStorage } = this.deps;
		const { counters } = withStorage(() =>
			repos.crawlRuns.transition(this.id, status, {
				stopReason: reason,
				eventSequence: this.sequence + 1,
			}),
		);
		// A subscriber of the paused event can resume the crawl at once.
		this.ended = true;
		switch (status) {
			case "completed":
				this.deliver("crawl.completed", { counters });
				break;
			case "paused":
				this.deliver("crawl.paused", { stopReason: reason, counters });
				break;
			case "stopped":
				this.deliver("crawl.stopped", { stopReason: reason, counters });
				break;
			case "failed":
				this.deliver("crawl.failed", { error: reason, counters });
				break;
		}
	}

	/** Saves that the run was cut off. Its live streams end without an event. */
	interrupt(stopReason: string): void {
		this.deps.repos.crawlRuns.transition(this.id, "interrupted", {
			stopReason,
			eventSequence: this.sequence,
		});
		this.ended = true;
	}
}
