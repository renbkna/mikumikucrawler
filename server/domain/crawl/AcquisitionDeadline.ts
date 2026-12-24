import type { DocumentNavigation, DocumentRequests } from "./rendering/contracts.js";

/**
 * A time limit on the crawler's own work for a page. It stands still while the work waits for
 * its turn, because how long others take says nothing about the page. The limits on its stages
 * stand still with it.
 */
export class AcquisitionDeadline {
	private readonly controller = new AbortController();
	readonly signal: AbortSignal;
	private readonly stages: AcquisitionDeadline[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** When the work began or last went on. */
	private started = performance.now();
	private spentBefore = 0;
	private waiting = 0;
	private disposed = false;
	private timedOut = false;

	constructor(
		private readonly limitMs: number,
		parent?: AbortSignal,
	) {
		this.signal = parent
			? AbortSignal.any([parent, this.controller.signal])
			: this.controller.signal;
		this.arm();
	}

	/** Whether the limit itself ran out, rather than the work being cancelled. */
	get expired(): boolean {
		return this.timedOut;
	}

	/** How long the crawler has worked, without its waits. */
	get spentMs(): number {
		return this.spentBefore + (this.waiting > 0 ? 0 : performance.now() - this.started);
	}

	/** What is left of the limit. */
	get remainingMs(): number {
		return this.limitMs - this.spentMs;
	}

	/** Limits the next part of the work. It ends with the whole, or earlier when its own time is up. */
	stage(limitMs: number): AcquisitionDeadline {
		const stage = new AcquisitionDeadline(limitMs, this.signal);
		if (this.waiting > 0) stage.pause();
		this.stages.push(stage);
		return stage;
	}

	private arm() {
		this.timer = setTimeout(() => {
			this.timedOut = true;
			this.cancel(new DOMException("Acquisition timed out", "TimeoutError"));
		}, this.remainingMs);
	}

	private pause() {
		if (this.waiting === 0) {
			clearTimeout(this.timer);
			this.spentBefore = this.spentMs;
			for (const stage of this.stages) stage.pause();
		}
		this.waiting++;
	}

	private resume() {
		if (--this.waiting > 0) return;
		this.started = performance.now();
		if (!this.disposed && !this.signal.aborted) this.arm();
		for (const stage of this.stages) stage.resume();
	}

	/** Ends the limited work early. */
	cancel(reason: Error): void {
		clearTimeout(this.timer);
		this.controller.abort(reason);
	}

	/** Runs a wait for a turn without spending the limit. */
	async suspend<T>(wait: () => Promise<T> | T): Promise<T> {
		if (this.disposed) return wait();
		this.signal.throwIfAborted();
		this.pause();
		try {
			return await wait();
		} finally {
			this.resume();
		}
	}

	/** The same navigation, with its waits taken out of this limit too. */
	wrap(navigation: DocumentNavigation): DocumentNavigation {
		const suspended = <Requests extends DocumentRequests>(requests: Requests): Requests => ({
			...requests,
			authorize: (url, signal) =>
				this.suspend(() =>
					requests.authorize(url, signal ?? (this.disposed ? undefined : this.signal)),
				),
		});
		return {
			...suspended(navigation),
			leave: () => suspended(navigation.leave()),
			queued: (wait) => this.suspend(() => navigation.queued(wait)),
		};
	}

	[Symbol.dispose]() {
		this.disposed = true;
		clearTimeout(this.timer);
	}
}
