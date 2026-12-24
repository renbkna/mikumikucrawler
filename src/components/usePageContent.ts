import { LRUCache } from "lru-cache";
import { type RefObject, useEffect, useState } from "react";
import { documentKind, isXhtml } from "../../shared/documentKind";
import { getApiErrorMessage } from "../api/errors";
import { getPageContent } from "../api/pages";
import { inspectHtml } from "./pageDocument";

export type HtmlDocument = ReturnType<typeof inspectHtml>;
type StoredPage = {
	type: "loaded";
	source: string | null;
	document: HtmlDocument | null;
	error?: string;
};
type Content = { type: "loading" } | { type: "error"; message: string } | StoredPage;

// Saved bodies are immutable. Bound the raw and derived strings together and
// discard them with this inspector, including results without source.
export function createPageCache() {
	return new LRUCache<string, StoredPage>({
		max: 16,
		maxSize: 16 * 1024 * 1024,
		sizeCalculation: ({ source, document }) =>
			1 +
			2 *
				((source?.length ?? 0) +
					(document?.reader?.length ?? 0) +
					(document?.origin.length ?? 0) +
					(document?.links.reduce((n, link) => n + link.url.length, 0) ?? 0)),
	});
}

function storedPage(source: string | null, effectiveUrl: string, contentType?: string): StoredPage {
	const html = contentType
		? documentKind(contentType) === "html"
		: source?.trimStart().startsWith("<");
	if (!source || !html) return { type: "loaded", source, document: null };
	try {
		const xhtml = contentType !== undefined && isXhtml(contentType);
		return { type: "loaded", source, document: inspectHtml(source, effectiveUrl, xhtml) };
	} catch (error) {
		return {
			type: "loaded",
			source,
			document: null,
			error: getApiErrorMessage(error, "Could not prepare a reading copy of this page."),
		};
	}
}

export function pageIdentity(crawlId: string, pageId: number) {
	return `${crawlId}:${pageId}`;
}

// A fast crawl saves several pages a second. Reading each of them would soon use up the requests that
// the server allows, and nobody could look at them.
const FOLLOW_INTERVAL_MS = 2_000;

/**
 * Reads a saved page: at once when the user chose it, and at a slow pace while the inspector only
 * follows the crawl. `lastFollowed` holds when it last read a page that it followed.
 */
export function usePageContent(
	cache: ReturnType<typeof createPageCache>,
	crawlId: string,
	pageId: number,
	contentType: string | undefined,
	following: boolean,
	lastFollowed: RefObject<number>,
) {
	const cacheKey = pageIdentity(crawlId, pageId);
	const [content, setContent] = useState<Content>(() => cache.get(cacheKey) ?? { type: "loading" });
	const [due, setDue] = useState(!following);
	// Once due, a page stays due. So a request under way survives when the user pins or follows.
	if (!due && !following) setDue(true);

	useEffect(() => {
		if (due || content.type !== "loading") return;
		const timer = setTimeout(
			() => {
				lastFollowed.current = performance.now();
				setDue(true);
			},
			Math.max(0, lastFollowed.current + FOLLOW_INTERVAL_MS - performance.now()),
		);
		return () => clearTimeout(timer);
	}, [due, content.type, lastFollowed]);

	useEffect(() => {
		if (!due || content.type !== "loading") return;
		const controller = new AbortController();
		async function load() {
			try {
				const result = await getPageContent(crawlId, pageId, controller.signal);
				if (controller.signal.aborted) return;
				if (!result.ok) {
					setContent({ type: "error", message: result.error });
					return;
				}
				const stored = storedPage(result.data.content, result.data.effectiveUrl, contentType);
				cache.set(cacheKey, stored);
				setContent(stored);
			} catch (error) {
				if (!controller.signal.aborted)
					setContent({ type: "error", message: getApiErrorMessage(error) });
			}
		}
		void load();
		return () => controller.abort();
	}, [cache, cacheKey, crawlId, pageId, contentType, content.type, due]);
	return { content, retry: () => setContent({ type: "loading" }) };
}
