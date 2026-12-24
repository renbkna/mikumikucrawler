import { isPrivateOrReservedIpAddressLiteral } from "./ipPolicy.js";

/**
 * URL normalization contract:
 * - input: user-entered or discovered URL text
 * - output: normalized HTTP(S) URL string of at most MAX_URL_LENGTH characters or an explicit error
 * - shared invariants: lowercase hostname, no fragment, default ports removed,
 *   one terminal DNS dot removed, and otherwise lossless path/query preservation:
 *   a crawler must not merge distinct resources by guessing which path or query
 *   components an origin considers significant.
 *   Normalizing a normalized URL never yields a different one.
 * - forbidden states: non-HTTP(S) schemes, unparsable URLs and hosts that end in
 *   several dots. Such a host has an empty last label, which no DNS name can have.
 */
export type NormalizedUrlResult = { url: string } | { error: string };

export type ValidateUrlOptions = { allowLocalhost?: boolean };

/** Maximum length of a URL, both as untrusted text and with its other scripts encoded. */
export const MAX_URL_LENGTH = 2000;
const TOO_LONG = { error: `URL exceeds maximum length of ${MAX_URL_LENGTH} characters` };

export function validatePublicHttpUrl(
	url: string,
	options: ValidateUrlOptions = {},
): NormalizedUrlResult {
	const normalized = normalizeCanonicalHttpUrl(url);
	if ("error" in normalized) {
		return normalized;
	}

	const hostError = publicHostnameError(new URL(normalized.url).hostname, options);
	return hostError === null ? normalized : { error: hostError };
}

/** Lowercases a DNS hostname and removes its one terminal root dot. */
export function normalizeHostname(hostname: string): string {
	return hostname.toLowerCase().replace(/\.$/, "");
}

/** Rejects hosts that are not publicly routable by name or literal address. */
export function publicHostnameError(
	hostname: string,
	options: ValidateUrlOptions = {},
): string | null {
	if (!options.allowLocalhost && normalizeHostname(hostname) === "localhost") {
		return "Localhost targets are not allowed";
	}
	if (isPrivateOrReservedIpAddressLiteral(hostname)) {
		return "Private or reserved IP addresses are not allowed";
	}
	return null;
}

export function normalizeCanonicalHttpUrl(url: string): NormalizedUrlResult {
	if (!url) {
		return { error: "URL is required" };
	}
	if (url.length > MAX_URL_LENGTH) return TOO_LONG;

	let candidate = url.trim();
	const hasExplicitHttpScheme = /^https?:\/\//i.test(candidate);
	const hasSchemeLikePrefix = /^[a-z][a-z0-9+.-]*:/i.test(candidate);
	const looksLikeHostWithPort =
		/^(?:localhost|(?:[^./?#:\s]+\.)+[^./?#:\s]+|\[[^\]]+\]):\d+(?:[/?#]|$)/i.test(candidate);

	if (hasSchemeLikePrefix && !hasExplicitHttpScheme && !looksLikeHostWithPort) {
		return { error: "Only HTTP and HTTPS URLs are supported" };
	}

	if (!hasExplicitHttpScheme) {
		candidate = `http://${candidate}`;
	}

	try {
		// The scheme is HTTP or HTTPS by now, and URL drops the default port of either.
		const parsed = new URL(candidate);
		parsed.hostname = normalizeHostname(parsed.hostname);
		if (parsed.hostname.endsWith(".")) return { error: "Invalid URL format" };

		parsed.hash = "";
		return parsed.href.length > MAX_URL_LENGTH ? TOO_LONG : { url: parsed.href };
	} catch {
		return { error: "Invalid URL format" };
	}
}
