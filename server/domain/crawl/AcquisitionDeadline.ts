import type { DocumentNavigation, DocumentRequests } from "./rendering/contracts.js";

/**
 * A time limit on the crawler's own work for a page. It stands still while the work waits for
 * its turn, because how long others take says nothing about the page.
 */
export class AcquisitionDeadline {
	private readonly controller = new AbortController();
	readonly signal: AbortSignal;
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

	private arm() {
		this.timer = setTimeout(() => {
			this.timedOut = true;
			this.cancel(new DOMException("Acquisition timed out", "TimeoutError"));
		}, this.limitMs - this.spentBefore);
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
		if (this.waiting === 0) {
			clearTimeout(this.timer);
			this.spentBefore = this.spentMs;
		}
		this.waiting++;
		try {
			return await wait();
		} finally {
			if (--this.waiting === 0) {
				this.started = performance.now();
				if (!this.disposed && !this.signal.aborted) this.arm();
			}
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
