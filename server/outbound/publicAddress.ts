import ipaddr from "ipaddr.js";
import {
	type NormalizedUrlResult,
	normalizeCanonicalHttpUrl,
	normalizeHostname,
} from "../../shared/url.js";

type HostOptions = { allowLocalhost?: boolean };

/** Removes the brackets URL syntax puts around IPv6 literals. */
export function unbracketIpLiteral(address: string): string {
	return address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
}

function parseIpLiteral(address: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
	const literal = unbracketIpLiteral(address);
	// process() unwraps IPv4-mapped IPv6 so the IPv4 range policy applies to it.
	return ipaddr.isValid(literal) ? ipaddr.process(literal) : null;
}

export function isPublicIpAddressLiteral(address: string): boolean {
	return parseIpLiteral(address)?.range() === "unicast";
}

/** Rejects hosts that are not publicly routable by name or literal address. */
export function publicHostnameError(hostname: string, options: HostOptions = {}): string | null {
	if (!options.allowLocalhost && normalizeHostname(hostname) === "localhost") {
		return "Localhost targets are not allowed";
	}
	const address = parseIpLiteral(hostname);
	if (address && address.range() !== "unicast") {
		return "Private or reserved IP addresses are not allowed";
	}
	return null;
}

export function validatePublicHttpUrl(url: string, options: HostOptions = {}): NormalizedUrlResult {
	const normalized = normalizeCanonicalHttpUrl(url);
	if ("error" in normalized) return normalized;

	const hostError = publicHostnameError(new URL(normalized.url).hostname, options);
	return hostError === null ? normalized : { error: hostError };
}
