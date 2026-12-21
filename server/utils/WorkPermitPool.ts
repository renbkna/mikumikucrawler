import { abortError, onAbort } from "./abort.js";

const admissionAbortError = (signal: AbortSignal) => abortError(signal, "Work admission aborted");

export type WorkLease = () => void;
export type AcquireWork = (signal?: AbortSignal) => Promise<WorkLease>;

export class WorkPermitPool {
	private active = 0;
	// Set preserves FIFO order and lets a cancelled waiter remove itself directly.
	private readonly waiters = new Set<() => void>();

	constructor(private readonly limit: number) {
		if (!Number.isSafeInteger(limit) || limit < 1)
			throw new Error("Work permit limit must be a positive safe integer");
	}

	acquire: AcquireWork = (signal) => {
		if (signal?.aborted) return Promise.reject(admissionAbortError(signal));
		if (this.active < this.limit) return Promise.resolve(this.lease());
		return new Promise<WorkLease>((resolve, reject) => {
			const grant = () => {
				registration[Symbol.dispose]();
				// A prior abort listener may have released a lease in this same event.
				if (signal?.aborted) reject(admissionAbortError(signal));
				else resolve(this.lease());
			};
			this.waiters.add(grant);
			const registration = onAbort(signal, () => {
				this.waiters.delete(grant);
				if (signal) reject(admissionAbortError(signal));
			});
		});
	};

	private lease(): WorkLease {
		this.active++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active--;
			for (const grant of this.waiters) {
				this.waiters.delete(grant);
				grant();
				if (this.active === this.limit) break;
			}
		};
	}
}
