import { isApiError } from "../../shared/contracts/index.js";
import { getApiErrorMessage } from "./errors";

export interface ApiSuccess<T> {
	ok: true;
	data: T;
}

export interface ApiFailure {
	ok: false;
	error: string;
	/** HTTP status of the API's own refusal. Absent if the API gave no complete answer: it may have acted on the request. */
	status?: number;
}

export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

interface TreatyResponseLike {
	data: unknown;
	error: { status: number; value: unknown } | null;
}

interface ResponseContract<T> {
	isValid(value: unknown): value is T;
	invalidMessage: string;
	failureMessage?: string;
	/** Rejects a valid payload that answers a different request than the one sent. */
	identity?: { matches(data: T): boolean; message: string };
}

/** Settles one request. A dropped connection, a timeout and an unreadable body are failures without a status. */
export async function settleRequest<T>(send: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
	try {
		return await send();
	} catch (error) {
		return { ok: false, error: getApiErrorMessage(error) };
	}
}

/**
 * Reads an error answer. A proxy uses the same statuses while the API restarts or cannot be
 * reached, so a status counts only if the body is an error of the API.
 */
export function readFailure(status: number, body: unknown, failureMessage?: string): ApiFailure {
	return {
		ok: false,
		error: getApiErrorMessage(body, failureMessage),
		...(isApiError(body) ? { status } : {}),
	};
}

/** Sends one Eden request and settles it into a result that meets the response contract. */
export function requestApi<T>(
	send: () => Promise<TreatyResponseLike>,
	contract: ResponseContract<T>,
): Promise<ApiResult<T>> {
	return settleRequest(async () => validateResponse(await send(), contract));
}

function validateResponse<T>(
	{ data, error }: TreatyResponseLike,
	contract: ResponseContract<T>,
): ApiResult<T> {
	if (error) return readFailure(error.status, error.value, contract.failureMessage);
	if (!data) return { ok: false, error: getApiErrorMessage(data, contract.failureMessage) };
	if (!contract.isValid(data)) return { ok: false, error: contract.invalidMessage };
	if (contract.identity && !contract.identity.matches(data)) {
		return { ok: false, error: contract.identity.message };
	}
	return { ok: true, data };
}

export function mapApiResult<T, U>(result: ApiResult<T>, map: (data: T) => U): ApiResult<U> {
	return result.ok ? { ok: true, data: map(result.data) } : result;
}
