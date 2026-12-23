import { getApiErrorMessage } from "./errors";

export interface ApiSuccess<T> {
	ok: true;
	data: T;
}

export interface ApiFailure {
	ok: false;
	error: string;
	/** HTTP status of a rejection. Absent if no complete answer arrived: the server may have acted on the request. */
	status?: number;
}

export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

interface TreatyResponseLike {
	data: unknown;
	error: { value: unknown } | null;
	response?: { status: number } | undefined;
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

/** Sends one Eden request and settles it into a result that meets the response contract. */
export function requestApi<T>(
	send: () => Promise<TreatyResponseLike>,
	contract: ResponseContract<T>,
): Promise<ApiResult<T>> {
	return settleRequest(async () => validateResponse(await send(), contract));
}

function validateResponse<T>(
	{ data, error, response }: TreatyResponseLike,
	contract: ResponseContract<T>,
): ApiResult<T> {
	if (error || !data) {
		return {
			ok: false,
			error: getApiErrorMessage(error?.value, contract.failureMessage),
			// Eden invents status 503 for a request that got no response.
			...(error && response ? { status: response.status } : {}),
		};
	}
	if (!contract.isValid(data)) return { ok: false, error: contract.invalidMessage };
	if (contract.identity && !contract.identity.matches(data)) {
		return { ok: false, error: contract.identity.message };
	}
	return { ok: true, data };
}

export function mapApiResult<T, U>(result: ApiResult<T>, map: (data: T) => U): ApiResult<U> {
	return result.ok ? { ok: true, data: map(result.data) } : result;
}
