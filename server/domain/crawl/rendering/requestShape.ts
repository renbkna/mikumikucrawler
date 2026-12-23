import { isOneOf } from "../../../../shared/isOneOf.js";
import { FETCH_HEADERS } from "../../../constants.js";
import type { BodyMethod } from "../../../outbound/HttpClient.js";
import type { PausedRoute } from "./pausedRoute.js";

type PausedRequest = ReturnType<PausedRoute["request"]>;

/** The headers of an answer as the browser gets them: decoded, and with every cookie. */
export function createRouteFulfillHeaders(headers: Headers): Record<string, string> {
	const fulfilledHeaders = new Headers(headers);
	fulfilledHeaders.delete("content-encoding");
	fulfilledHeaders.delete("content-length");
	const cookies = fulfilledHeaders.getSetCookie();
	fulfilledHeaders.delete("set-cookie");
	return {
		...Object.fromEntries(fulfilledHeaders),
		...(cookies.length ? { "set-cookie": cookies.join("\n") } : {}),
	};
}

/** Who is asking is always the crawler. What a page asks for, such as Accept, stays its own. */
const IDENTITY_HEADERS = {
	"user-agent": FETCH_HEADERS["User-Agent"],
	"accept-encoding": FETCH_HEADERS["Accept-Encoding"],
	dnt: "1",
};

export function createOutboundHeaders(request: PausedRequest): Record<string, string> {
	return {
		"accept-language": FETCH_HEADERS["Accept-Language"],
		...request.headers(),
		...IDENTITY_HEADERS,
	};
}

/** Requests a rendered page's own scripts make; the crawler never initiates these. */
const SCRIPT_RESOURCE_TYPES: ReadonlySet<string> = new Set(["fetch", "xhr"]);
const SCRIPT_BODY_METHODS = ["POST", "PUT"] as const satisfies readonly BodyMethod[];

/**
 * Every browser request may read. Only the page's own scripts may also send POST or PUT,
 * as rendering crawlers allow so script-driven pages can load their data; navigations
 * (including form submissions), beacons, and other methods stay read-only.
 */
export function requestMethodPolicy(
	request: PausedRequest,
): { method: "GET" | "HEAD" } | { method: BodyMethod; body?: Uint8Array<ArrayBuffer> } | null {
	const method = request.method().toUpperCase();
	if (method === "GET" || method === "HEAD") return { method };
	if (!SCRIPT_RESOURCE_TYPES.has(request.resourceType()) || !isOneOf(SCRIPT_BODY_METHODS, method)) {
		return null;
	}
	const body = request.postDataBuffer();
	return {
		method,
		...(body ? { body: new Uint8Array(body) } : {}),
	};
}
