import { expect, test } from "bun:test";
import { crawlOptions, ended, link, page, SITE, startScenario } from "./crawlFixture.js";

/** `Response` cannot be built with these codes, so a real socket answers with them. */
function answering(statusLine: string) {
	const body = "Request denied";
	return Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket) {
				socket.end(
					`HTTP/1.1 ${statusLine}\r\ncontent-type: text/html\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
				);
			},
		},
	});
}

// RFC 9110 section 15: a status outside 100-599 counts as a server error, so it fails one page.
test.each([
	["999 Request denied", 999],
	["600 Unusual", 600],
	["099 Unusual", 99],
])("a linked page that answers HTTP %s is one failed page", async (statusLine, code) => {
	using listener = answering(statusLine);
	await using site = startScenario({
		"/": () => page("Home", link("/moved") + link("/about")),
		"/moved": () => Response.redirect(`${SITE}/profile`),
		"/profile": () => fetch(`http://127.0.0.1:${listener.port}/`),
		"/about": () => page("About", "crawled after the refusal"),
	});
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ respectRobots: false, maxConcurrentRequests: 1 }));
	expect(await ended(site.storage, id)).toMatchObject({
		status: "completed",
		stopReason: null,
		counters: { successCount: 2, failureCount: 1 },
	});
	expect(
		site.storage.repos.crawlItems.listResults(id).find(({ url }) => url === `${SITE}/moved`),
	).toMatchObject({
		outcome: "failure",
		statusCode: null,
		effectiveUrl: `${SITE}/profile`,
		reason: `Server returned HTTP ${code}`,
	});
});
