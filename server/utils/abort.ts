/** The error an aborted operation rejects with: the signal's reason when it is an Error. */
export function abortError(signal: AbortSignal, fallbackMessage = "Operation aborted"): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new Error(fallbackMessage, { cause: signal.reason });
}

/**
 * Settles with `promise`, or rejects as soon as `signal` aborts. The underlying
 * operation keeps running; callers that own it must release it themselves.
 */
export function raceAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
	reason: (signal: AbortSignal) => Error = abortError,
): Promise<T> {
	if (!signal) return promise;

	return new Promise<T>((resolve, reject) => {
		// Even an already cancelled caller may have started work that rejects later.
		const registration = onAbort(signal, () => reject(reason(signal)));
		promise.then(
			(value) => {
				registration[Symbol.dispose]();
				resolve(value);
			},
			(error: unknown) => {
				registration[Symbol.dispose]();
				reject(error);
			},
		);
	});
}

/**
 * Runs `listener` when `signal` aborts (immediately if it already has) until the
 * returned registration is disposed.
 */
export function onAbort(signal: AbortSignal | undefined, listener: () => void): Disposable {
	if (!signal) return { [Symbol.dispose]() {} };
	if (signal.aborted) {
		listener();
		return { [Symbol.dispose]() {} };
	}
	signal.addEventListener("abort", listener, { once: true });
	return {
		[Symbol.dispose]() {
			signal.removeEventListener("abort", listener);
		},
	};
}
