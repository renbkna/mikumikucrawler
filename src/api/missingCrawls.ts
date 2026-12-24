import { CRAWL_NOT_FOUND } from "../../shared/contracts/http.js";
import type { ApiFailure, ApiResult } from "./result";

type Listener = (crawlId: string, reason: string) => void;

const listeners = new Set<Listener>();

/** Whether the API answered that it does not have the crawl. A page that a crawl lacks is another answer. */
export function isCrawlMissing({ status, error }: ApiFailure): boolean {
	return status === 404 && error === CRAWL_NOT_FOUND.error;
}

/** Calls `listener` whenever an answer says that the API does not have a crawl, whatever was asked about it. */
export function onCrawlMissing(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Every request about one crawl passes through here. The listeners hear of a missing crawl before the caller does. */
export async function aboutCrawl<T>(
	crawlId: string,
	request: Promise<ApiResult<T>>,
): Promise<ApiResult<T>> {
	const result = await request;
	if (!result.ok && isCrawlMissing(result)) {
		for (const listener of listeners) listener(crawlId, result.error);
	}
	return result;
}
