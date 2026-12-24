import type { CrawlOptions } from "../../../shared/contracts/index.js";
import type { DocumentLink } from "../../../shared/links.js";
import { normalizeCanonicalHttpUrl } from "../../../shared/url.js";
import { publicHostnameError } from "../../outbound/publicAddress.js";

const SKIPPED_EXTENSIONS =
	/\.(7z|apk|appimage|bz2|csv|css|deb|dmg|exe|git|gitignore|gz|ico|iso|js|md|msi|msix|pkg|rar|rpm|svg|tar|tgz|txt|xml|xz|zip|zst)$/i;

export interface CrawlUrlIdentity {
	canonicalUrl: string;
	hostname: string;
	originKey: string;
	domainBudgetKey: string;
	skippedByExtension: boolean;
}

export type CrawlUrlIdentityResult = CrawlUrlIdentity | { error: string };

export function getCrawlUrlIdentity(url: string): CrawlUrlIdentityResult {
	const normalized = normalizeCanonicalHttpUrl(url);
	if ("error" in normalized) {
		return normalized;
	}
	const parsed = new URL(normalized.url);
	const originKey = parsed.origin;

	return {
		canonicalUrl: normalized.url,
		hostname: parsed.hostname,
		originKey,
		domainBudgetKey: parsed.hostname,
		skippedByExtension: SKIPPED_EXTENSIONS.test(parsed.pathname),
	};
}

/** True when `domain` is exactly the budget key a crawl URL on that host would carry. */
export function isCanonicalDomainBudgetKey(domain: string): boolean {
	const identity = getCrawlUrlIdentity(`http://${domain}/`);
	return !("error" in identity) && identity.domainBudgetKey === domain;
}

/** The page a link leads to when the crawl may follow it from this document, else null. */
export function admissibleLink(
	link: DocumentLink,
	options: Pick<CrawlOptions, "followExternalLinks">,
	document: CrawlUrlIdentity,
): CrawlUrlIdentity | null {
	if (link.nofollow) return null;
	const identity = getCrawlUrlIdentity(link.url);
	if ("error" in identity || identity.skippedByExtension) return null;
	if (publicHostnameError(identity.hostname) !== null) return null;
	const internal = identity.originKey === document.originKey;
	return internal || options.followExternalLinks ? identity : null;
}
