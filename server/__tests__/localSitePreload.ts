/**
 * Preloaded into the real server, so that a crawl of public addresses reaches a local site:
 *
 *   SITE_PORT=<port> bun --preload server/__tests__/localSitePreload.ts server/server.ts
 *
 * Nothing else is replaced. The site tells its hosts apart by the Host header.
 */
const { fetch: send } = globalThis;
globalThis.fetch = ((input: string, init?: RequestInit) => {
	const { pathname, search } = new URL(input);
	return send(`http://127.0.0.1:${process.env.SITE_PORT}${pathname}${search}`, init);
}) as typeof fetch;
