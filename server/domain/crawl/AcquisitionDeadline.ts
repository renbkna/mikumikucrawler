import type { DocumentNavigation } from "./rendering/contracts.js";

// Destination authorization can wait for robots and hostname scheduling. The outer
// item deadline stays live while the acquisition clock is suspended.
export class AcquisitionDeadline {
	private readonly controller = new AbortController();
	readonly signal: AbortSignal;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private started = 0;
	private waiting = 0;
	private disposed = false;

	constructor(
		private remaining: number,
		parent?: AbortSignal,
	) {
		this.signal = parent
			? AbortSignal.any([parent, this.controller.signal])
			: this.controller.signal;
		this.arm();
	}

	private arm() {
		this.started = performance.now();
		this.timer = setTimeout(
			() => this.controller.abort(new DOMException("Acquisition timed out", "TimeoutError")),
			this.remaining,
		);
	}

	wrap(navigation?: DocumentNavigation): DocumentNavigation | undefined {
		if (!navigation) return;
		return {
			onRedirect: navigation.onRedirect,
			authorize: async (url, signal) => {
				if (this.disposed) return navigation.authorize(url, signal);
				this.signal.throwIfAborted();
				if (this.waiting++ === 0) {
					clearTimeout(this.timer);
					this.remaining -= performance.now() - this.started;
				}
				try {
					await navigation.authorize(url, signal ?? this.signal);
				} finally {
					if (--this.waiting === 0 && !this.disposed && !this.signal.aborted) this.arm();
				}
			},
		};
	}

	[Symbol.dispose]() {
		this.disposed = true;
		clearTimeout(this.timer);
	}
}
