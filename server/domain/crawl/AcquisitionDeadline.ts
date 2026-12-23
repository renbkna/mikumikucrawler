import type { DestinationAuthorizer, DocumentNavigation } from "./rendering/contracts.js";

/**
 * A time limit on the crawler's own work for a page. It stands still while the work waits for
 * its turn, because how long others take says nothing about the page.
 */
export class AcquisitionDeadline {
	private readonly controller = new AbortController();
	readonly signal: AbortSignal;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private started = 0;
	private waiting = 0;
	private disposed = false;
	private timedOut = false;

	constructor(
		private remaining: number,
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

	private arm() {
		this.started = performance.now();
		this.timer = setTimeout(() => {
			this.timedOut = true;
			this.cancel(new DOMException("Acquisition timed out", "TimeoutError"));
		}, this.remaining);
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
		if (this.waiting++ === 0) {
			clearTimeout(this.timer);
			this.remaining -= performance.now() - this.started;
		}
		try {
			return await wait();
		} finally {
			if (--this.waiting === 0 && !this.disposed && !this.signal.aborted) this.arm();
		}
	}

	/** The same navigation, with its waits taken out of this limit too. */
	wrap(navigation: DocumentNavigation): DocumentNavigation {
		const suspended =
			(authorize: DestinationAuthorizer): DestinationAuthorizer =>
			(url, signal) =>
				this.suspend(() => authorize(url, signal ?? (this.disposed ? undefined : this.signal)));
		return {
			onRedirect: navigation.onRedirect,
			queued: (wait) => this.suspend(() => navigation.queued(wait)),
			authorize: suspended(navigation.authorize),
			authorizeLeaving: suspended(navigation.authorizeLeaving),
		};
	}

	[Symbol.dispose]() {
		this.disposed = true;
		clearTimeout(this.timer);
	}
}
