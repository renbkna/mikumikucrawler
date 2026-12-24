import { lookup } from "node:dns/promises";
import net from "node:net";
import { LRUCache } from "lru-cache";
import { CookieJar } from "tough-cookie";
import { normalizeCanonicalHttpUrl, normalizeHostname } from "../../shared/url.js";
import { abortError, raceAbort } from "../utils/abort.js";
import { toError } from "../utils/helpers.js";
import { disposeResponseBody } from "../utils/responseBody.js";
import { SingleFlight } from "../utils/singleFlight.js";
import { isPublicIpAddressLiteral, unbracketIpLiteral } from "./publicAddress.js";

const RESOLUTION_TTL_MS = 5 * 60 * 1000;
const RESOLUTION_CACHE_MAX_ENTRIES = 512;
const MAX_REDIRECT_HOPS = 10;
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const ORIGIN_BOUND_HEADERS = ["authorization", "proxy-authorization"];

type DnsLookupRecord = { address: string; family: number };
type LookupAll = (
	hostname: string,
	options: { all: true; verbatim: false },
) => Promise<DnsLookupRecord[]>;

export interface Resolver {
	/** At least one address that a request may go to. Refuses a host with any other address. */
	resolveHost(hostname: string, options?: ResolveHostOptions): Promise<readonly string[]>;
}

interface ResolveHostOptions {
	allowLocalhost?: boolean;
	signal?: AbortSignal | undefined;
}

/** A request that must not leave, whoever decided so. Trying again changes nothing. */
export class OutboundPolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OutboundPolicyError";
	}
}

export function isOutboundPolicyError(error: unknown): error is OutboundPolicyError {
	return error instanceof OutboundPolicyError;
}

/** A site answers with one redirect after another. It would do so again. */
export class TooManyRedirectsError extends Error {
	constructor(url: string) {
		super(`Too many redirects for ${url}`);
		this.name = "TooManyRedirectsError";
	}
}

/** The requests on the way from an address to the answer that its redirects lead to. */
export class RedirectChain {
	private readonly sent = new Set<string>();

	/**
	 * Refuses one redirect too many, and a request that would get the same answer again. Sites
	 * redirect to the same URL to set a cookie or after a form, so method and cookies count too.
	 */
	add(method: string, url: string, cookies: string): void {
		const request = `${method} ${url} ${cookies}`;
		if (this.sent.has(request) || this.sent.size > MAX_REDIRECT_HOPS)
			throw new TooManyRedirectsError(url);
		this.sent.add(request);
	}
}

/** Methods that carry a request body; only rendered pages' own scripts send them. */
export type BodyMethod = "POST" | "PUT";

/** A read carries no body; a write sends the body its page script supplied. */
type HttpClientRequestMethod =
	| { method?: "GET" | "HEAD"; body?: never }
	| { method: BodyMethod; body?: Uint8Array<ArrayBuffer> };

type HttpClientRequest = HttpClientRequestMethod & {
	url: string;
	headers?: Record<string, string>;
	signal?: AbortSignal | undefined;
	/** Returns a redirect to a public address, without its body, instead of following it. */
	redirect?: "manual";
	/** The redirects that led to this request, when a browser follows them one by one. */
	chain?: RedirectChain;
	/** Grants localhost only to this request's first hop; redirects remain public-only. */
	allowLocalhostOnInitialRequest?: boolean;
	/** Observe a normalized HTTP Location independently of whether it can be followed. */
	onRedirect?: (url: string) => void;
	/**
	 * Asked for the first request and for each followed redirect, once the address passed the
	 * network policy and right before the request leaves. It may refuse or take its time.
	 */
	authorize?: ((url: string, signal?: AbortSignal) => Promise<void> | void) | undefined;
};

/** How a request fails that no server received. */
const NOT_CONNECTED: ReadonlySet<string | undefined> = new Set([
	"ECONNREFUSED",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"EAFNOSUPPORT",
]);

/** Headers that describe a request body; a redirect that drops the body drops them too. */
const REQUEST_BODY_HEADERS = [
	"content-encoding",
	"content-language",
	"content-location",
	"content-type",
];

/**
 * The Fetch standard's redirect rule: 303 turns any write into GET, and 301/302 turn a
 * POST into GET, discarding the body; 307/308 repeat the request unchanged.
 */
function redirectRewritesToGet(status: number, method: string): boolean {
	return (
		(status === 303 && method !== "GET" && method !== "HEAD") ||
		((status === 301 || status === 302) && method === "POST")
	);
}

export interface HttpClient {
	fetch(request: HttpClientRequest): Promise<Response>;
}

export class DefaultResolver implements Resolver {
	private readonly cache = new LRUCache<string, readonly string[]>({
		max: RESOLUTION_CACHE_MAX_ENTRIES,
		ttl: RESOLUTION_TTL_MS,
	});
	private readonly inFlightResolutions = new SingleFlight<string, DnsLookupRecord[]>();

	constructor(
		private readonly lookupFn: LookupAll = lookup as LookupAll,
		private readonly allowLocalhost = false,
	) {}

	async resolveHost(
		hostname: string,
		options: ResolveHostOptions = {},
	): Promise<readonly string[]> {
		options.signal?.throwIfAborted();
		const normalizedHost = normalizeHostname(unbracketIpLiteral(hostname));

		if (normalizedHost === "localhost") {
			if (this.allowLocalhost && options.allowLocalhost === true) {
				return Object.freeze(["127.0.0.1"]);
			}
			throw new OutboundPolicyError("Localhost targets are not allowed");
		}

		const ipType = net.isIP(normalizedHost);
		if (ipType > 0) {
			if (!isPublicIpAddressLiteral(normalizedHost)) {
				throw new OutboundPolicyError(`Private or reserved IP address: ${normalizedHost}`);
			}

			return Object.freeze([normalizedHost]);
		}

		const cached = this.cache.get(normalizedHost);
		if (cached) {
			return cached;
		}

		const pending = this.inFlightResolutions.run(normalizedHost, () =>
			this.lookupFn(normalizedHost, { all: true, verbatim: false }),
		);
		const records = await raceAbort(pending, options.signal, (signal) =>
			abortError(signal, "DNS resolution aborted"),
		);
		options.signal?.throwIfAborted();
		const addresses = records.map((record) => record.address);
		if (addresses.length === 0) {
			throw new Error(`No DNS records for ${normalizedHost}`);
		}
		if (addresses.some((address) => !isPublicIpAddressLiteral(address))) {
			throw new OutboundPolicyError(
				`Hostname ${normalizedHost} resolves to a private or reserved IP`,
			);
		}

		const immutableAddresses = Object.freeze(addresses);
		this.cache.set(normalizedHost, immutableAddresses);
		return immutableAddresses;
	}
}

type PinnedRequestInit = RequestInit & { tls?: { serverName: string } };

export class PinnedHttpClient implements HttpClient {
	constructor(
		private readonly resolver: Resolver,
		private readonly fetchFn: (
			url: string,
			init: PinnedRequestInit,
		) => Promise<Response> = globalThis.fetch,
	) {}

	async fetch(request: HttpClientRequest): Promise<Response> {
		const { signal } = request;
		signal?.throwIfAborted();
		let url = normalizeOutboundUrl(request.url);
		let method: string = request.method ?? "GET";
		let body = request.body;
		const headers = new Headers(request.headers);
		const cookies = await createCookieJar(headers.get("cookie"), url);
		headers.delete("cookie");
		let addresses = await this.resolver.resolveHost(url.hostname, {
			allowLocalhost: request.allowLocalhostOnInitialRequest === true,
			signal,
		});

		const chain = request.chain ?? new RedirectChain();
		for (;;) {
			signal?.throwIfAborted();
			const cookie = await cookies.getCookieString(url.href);
			chain.add(method, url.href, cookie);
			await request.authorize?.(url.href, signal);

			const hopHeaders = new Headers(headers);
			hopHeaders.set("host", url.host);
			if (cookie) hopHeaders.set("cookie", cookie);
			const response = await this.send(url, addresses, {
				method,
				headers: hopHeaders,
				...(body ? { body } : {}),
				redirect: "manual",
				signal: signal ?? null,
				...(url.protocol === "https:" ? { tls: { serverName: url.hostname } } : {}),
			});
			for (const setCookie of response.headers.getSetCookie()) {
				await cookies.setCookie(setCookie, url.href, { ignoreError: true });
			}
			const location = redirectLocation(response);
			if (!location) return withEffectiveUrl(response, url.href);

			await disposeResponseBody(response);
			const next = normalizeOutboundUrl(new URL(location, url).href);
			request.onRedirect?.(next.href);
			addresses = await this.resolver.resolveHost(next.hostname, { signal });

			if (request.redirect === "manual") {
				const { status, statusText } = response;
				const redirect = new Response(null, { status, statusText, headers: response.headers });
				redirect.headers.set("location", next.href);
				return withEffectiveUrl(redirect, url.href);
			}
			if (url.origin !== next.origin) {
				for (const name of ORIGIN_BOUND_HEADERS) headers.delete(name);
			}
			if (redirectRewritesToGet(response.status, method)) {
				method = "GET";
				body = undefined;
				for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
			}
			url = next;
		}
	}

	/** The answer of the first address that gives one. A write that may have arrived ends the search. */
	private async send(
		url: URL,
		addresses: readonly string[],
		init: PinnedRequestInit,
	): Promise<Response> {
		const isWrite = init.method !== "GET" && init.method !== "HEAD";
		let lastError: unknown;
		for (const address of addresses) {
			const pinned = new URL(url);
			pinned.hostname = address.includes(":") ? `[${address}]` : address;
			try {
				return await this.fetchFn(pinned.href, init);
			} catch (error) {
				init.signal?.throwIfAborted();
				lastError = error;
				if (isWrite && !NOT_CONNECTED.has((error as NodeJS.ErrnoException).code)) break;
			}
		}
		throw toError(lastError);
	}
}

/**
 * Where a response redirects to. Null also for a redirect without an address, which browsers show
 * like any other answer. Servers that forget to escape the address write its bytes as they are,
 * mostly UTF-8. Headers give one character for each byte, and browsers ask for exactly these bytes.
 */
export function redirectLocation({ status, headers }: Response): string | null {
	const location = REDIRECT_STATUS_CODES.has(status) && headers.get("location");
	if (!location) return null;
	return location.replace(
		/[\x80-\xff]/g,
		(byte) => `%${byte.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

/** The cookies of one request and its redirects, beginning with those that the caller sends. */
async function createCookieJar(cookieHeader: string | null, url: URL): Promise<CookieJar> {
	const jar = new CookieJar();
	const secure = url.protocol === "https:" ? "; Secure" : "";
	for (const pair of cookieHeader?.split(";") ?? []) {
		if (pair.trim())
			await jar.setCookie(`${pair.trim()}; Path=/${secure}`, url.href, { ignoreError: true });
	}
	return jar;
}

function withEffectiveUrl(response: Response, effectiveUrl: string): Response {
	Object.defineProperty(response, "url", {
		value: effectiveUrl,
		configurable: false,
		enumerable: true,
	});
	return response;
}

function normalizeOutboundUrl(url: string): URL {
	const normalized = normalizeCanonicalHttpUrl(url);
	if ("error" in normalized) {
		throw new OutboundPolicyError(normalized.error);
	}
	return new URL(normalized.url);
}
