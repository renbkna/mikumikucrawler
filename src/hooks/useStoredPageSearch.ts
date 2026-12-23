import { useEffect, useRef, useState } from "react";
import type { SearchResult } from "../../shared/contracts/index.js";
import { getApiErrorMessage } from "../api/errors";
import { searchStoredPages } from "../api/search";
import type { CrawlControllerState } from "./crawlControllerState";

/** Search once typing pauses. */
const TYPING_PAUSE_MS = 200;
/** While pages arrive, start at most one refresh per interval. */
const REFRESH_INTERVAL_MS = 2_000;

/** Query/crawl changes cancel requests; durable revisions coalesce behind the current request. */
export function useStoredPageSearch({
	crawlId,
	query: searchQuery,
	storedPageCount,
	runPhase,
}: {
	crawlId: string | null;
	query: string;
	storedPageCount: number;
	runPhase: CrawlControllerState["runPhase"];
}) {
	const requestPageSearchRef = useRef(() => {});
	const [pageSearch, setPageSearch] = useState<{
		results: SearchResult[];
		count: number;
		isLoading: boolean;
		error: string | null;
	}>({
		results: [],
		count: 0,
		isLoading: false,
		error: null,
	});
	useEffect(() => {
		const query = searchQuery.trim();

		if (!query || !crawlId) {
			setPageSearch({ results: [], count: 0, isLoading: false, error: null });
			return;
		}

		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let running = false;
		let queued = false;
		let nextStartAt = performance.now() + TYPING_PAUSE_MS;
		setPageSearch({ results: [], count: 0, isLoading: true, error: null });
		// A failed refresh says so and leaves the last results of the same search in place.
		const fail = (error: string) =>
			setPageSearch((current) => ({ ...current, isLoading: false, error }));

		// Keep one request in flight and coalesce page bursts into its next refresh.
		const schedule = () => {
			queued = true;
			if (running || timer !== undefined) return;
			timer = setTimeout(() => {
				timer = undefined;
				queued = false;
				running = true;
				nextStartAt = performance.now() + REFRESH_INTERVAL_MS;
				setPageSearch((current) => ({ ...current, isLoading: true, error: null }));
				void searchStoredPages(crawlId, query, controller.signal)
					.then((result) => {
						if (controller.signal.aborted) return;
						if (!result.ok) return fail(result.error);
						setPageSearch({
							results: result.data.results,
							count: result.data.count,
							isLoading: false,
							error: null,
						});
					})
					.catch((error: unknown) => {
						if (!controller.signal.aborted) fail(getApiErrorMessage(error));
					})
					.finally(() => {
						running = false;
						if (queued && !controller.signal.aborted) schedule();
					});
			}, nextStartAt - performance.now());
		};

		requestPageSearchRef.current = schedule;
		schedule();
		return () => {
			requestPageSearchRef.current = () => {};
			clearTimeout(timer);
			controller.abort();
		};
	}, [crawlId, searchQuery]);

	// These durable revisions invalidate results without cancelling an in-flight search.
	// biome-ignore lint/correctness/useExhaustiveDependencies: Membership and phase are invalidation signals, not request arguments.
	useEffect(() => {
		requestPageSearchRef.current();
	}, [storedPageCount, runPhase]);

	return pageSearch;
}
