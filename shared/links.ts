import { normalizeCanonicalHttpUrl } from "./url.js";

export const MAX_EXTRACTED_LINKS_PER_PAGE = 1000;

export function resolveDocumentBase(pageUrl: string, href: string | null | undefined) {
	if (!href) return pageUrl;
	try {
		return new URL(href, pageUrl).href;
	} catch {
		return pageUrl;
	}
}

/** A link of a page, by its canonical URL. */
export interface DocumentLink {
	url: string;
	/** Every anchor to this URL carries rel="nofollow" or rel="ugc". */
	nofollow: boolean;
}

/** Apply the same candidate limit, resolution, deduplication and rel policy to
 * anchors from the crawler's parser and from saved HTML in the inspector. */
export function documentLinks<T>(
	anchors: ArrayLike<T>,
	base: string,
	attribute: (anchor: T, name: "href" | "rel") => string | null | undefined,
	onMalformed?: (error: unknown) => void,
): { links: DocumentLink[]; truncated: boolean } {
	const links = new Map<string, boolean>();
	const limit = Math.min(anchors.length, MAX_EXTRACTED_LINKS_PER_PAGE);
	for (let i = 0; i < limit; i++) {
		const anchor = anchors[i];
		if (!anchor) continue;
		const href = attribute(anchor, "href");
		if (!href) continue;
		try {
			const result = normalizeCanonicalHttpUrl(new URL(href, base).href);
			if ("error" in result) continue;
			const nofollow = /(?:^|[\t\n\f\r ])(?:nofollow|ugc)(?:$|[\t\n\f\r ])/i.test(
				attribute(anchor, "rel") ?? "",
			);
			links.set(result.url, nofollow && links.get(result.url) !== false);
		} catch (error) {
			onMalformed?.(error);
		}
	}
	return {
		links: Array.from(links, ([url, nofollow]) => ({ url, nofollow })),
		truncated: anchors.length > limit,
	};
}
