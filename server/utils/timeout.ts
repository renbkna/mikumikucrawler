import { abortError, raceAbort } from "./abort.js";

export class OperationTimeoutError extends Error {
	constructor(operationName: string, timeoutMs: number, cause?: unknown) {
		super(
			`Timeout: ${operationName} exceeded ${timeoutMs}ms`,
			cause !== undefined ? { cause } : undefined,
		);
		this.name = "OperationTimeoutError";
	}
}

interface RunWithTimeoutOptions<T> {
	timeoutMs: number;
	operationName: string;
	signal?: AbortSignal;
	run: (signal: AbortSignal) => Promise<T>;
}

/**
 * Runs an operation with a single AbortSignal-based deadline model.
 *
 * The signal is created before the operation starts, so abort-aware operations
 * can stop work. A deadline is not settlement: after abort wins the race, this
 * owner waits for the operation to release its resources before returning.
 */
export async function runWithTimeout<T>({
	timeoutMs,
	operationName,
	signal,
	run,
}: RunWithTimeoutOptions<T>): Promise<T> {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const operationSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

	const operation = Promise.resolve().then(() => {
		operationSignal.throwIfAborted();
		return run(operationSignal);
	});
	try {
		return await raceAbort(operation, operationSignal, (aborted) =>
			timeoutSignal.aborted && aborted.reason === timeoutSignal.reason
				? new OperationTimeoutError(operationName, timeoutMs, aborted.reason)
				: abortError(aborted, `${operationName} aborted`),
		);
	} catch (error) {
		await Promise.allSettled([operation]);
		throw error;
	}
}
