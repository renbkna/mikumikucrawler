import { PinnedHttpClient, type Resolver } from "../HttpClient.js";

interface SentRequest {
	/** The URL with the name of its host, which the pinned request carries in a header. */
	url: string;
	pinnedUrl: string;
	method: string;
	headers: Headers;
	init: BunFetchRequestInit;
}

export const publicResolver: Resolver = { resolveHost: async () => ["93.184.216.34"] };

/** A client whose requests reach `answer` instead of the network, and the requests it sent. */
export function clientFor(
	answer: (request: SentRequest) => Response,
	resolver: Resolver = publicResolver,
) {
	const requests: SentRequest[] = [];
	const client = new PinnedHttpClient(resolver, async (pinnedUrl, init) => {
		const headers = new Headers(init.headers);
		const logical = new URL(pinnedUrl);
		logical.host = headers.get("host") ?? "";
		const request = { url: logical.href, pinnedUrl, method: init.method ?? "GET", headers, init };
		requests.push(request);
		return answer(request);
	});
	return { client, requests, urls: () => requests.map(({ url }) => url) };
}
