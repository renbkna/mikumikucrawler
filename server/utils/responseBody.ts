import { abortError, raceAbort } from "./abort.js";

const readAbortError = (signal: AbortSignal) => abortError(signal, "Response body read aborted");

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

export type LimitedResponseBody = { type: "body"; bytes: Uint8Array } | { type: "tooLarge" };

export async function disposeResponseBody(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => undefined);
}

function parseContentLength(value: string | null): number | null {
	if (!value || !/^\d+$/.test(value.trim())) return null;
	return Number.parseInt(value, 10);
}

/** Reads up to `maxBytes` and cancels the rest. `charge` can end the read earlier by returning false. */
async function readUpTo(
	response: Response,
	maxBytes: number,
	signal?: AbortSignal,
	charge?: (bytes: number) => boolean,
): Promise<{ bytes: Uint8Array; complete: boolean }> {
	if (signal?.aborted) {
		await disposeResponseBody(response);
		signal.throwIfAborted();
	}
	const reader = response.body?.getReader();
	if (!reader) return { bytes: new Uint8Array(), complete: true };

	const chunks: Uint8Array[] = [];
	let length = 0;
	let complete = false;
	try {
		for (;;) {
			const { done, value } = await raceAbort(reader.read(), signal, readAbortError);
			if (done) {
				complete = true;
				break;
			}
			if (!value) continue;
			const withinSharedLimit = charge?.(value.byteLength) ?? true;
			if (!withinSharedLimit) break;
			chunks.push(value.subarray(0, maxBytes - length));
			length += value.byteLength;
			if (length > maxBytes) break;
		}
	} finally {
		if (!complete) await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
	return { bytes: Buffer.concat(chunks), complete };
}

/** `charge` counts each received chunk against a limit shared with other bodies; false ends the read. */
export async function readLimitedResponseBody(
	response: Response,
	maxBytes: number,
	signal?: AbortSignal,
	charge?: (bytes: number) => boolean,
): Promise<LimitedResponseBody> {
	const declaredLength = parseContentLength(response.headers.get("content-length"));
	if (declaredLength !== null && declaredLength > maxBytes) {
		await disposeResponseBody(response);
		return { type: "tooLarge" };
	}
	const { bytes, complete } = await readUpTo(response, maxBytes, signal, charge);
	return complete ? { type: "body", bytes } : { type: "tooLarge" };
}

/** Reads a text to its end or, when it is larger than `maxBytes`, its complete lines within that. */
export async function readResponseLines(
	response: Response,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<string> {
	const { bytes, complete } = await readUpTo(response, maxBytes, signal);
	const end = complete
		? bytes.length
		: Math.max(bytes.lastIndexOf(LINE_FEED), bytes.lastIndexOf(CARRIAGE_RETURN)) + 1;
	return new TextDecoder().decode(bytes.subarray(0, end));
}
