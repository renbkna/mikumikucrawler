import { expect, setDefaultTimeout, test } from "bun:test";
import { crawlOptions, link, settled, startScenario, storedPaths } from "./crawlFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

/** A page as a server sends it whose framework and proxy each add their own Content-Type line. */
function typedTwice(first: string, second: string, body: string | Buffer) {
	return new Response(typeof body === "string" ? body : new Uint8Array(body), {
		headers: [
			["content-type", first],
			["content-type", second],
		],
	});
}

test.each([
	["a static", false],
	["a rendered", true],
])("%s crawl reads pages that state their type twice", async (_, dynamic) => {
	const shiftJis = "text/html; charset=Shift_JIS";
	const nihongo = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
	await using site = startScenario({
		"/": () => typedTwice("text/html", "text/html; charset=utf-8", `<p>歌 ${link("/lyrics")}`),
		"/lyrics": () => typedTwice(shiftJis, shiftJis, Buffer.concat([Buffer.from("<p>"), nihongo])),
	});
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ dynamic, respectRobots: false }));
	await settled(site.storage, id, "completed", 25_000);
	expect(storedPaths(site.storage, id)).toEqual(["/", "/lyrics"]);
	expect(site.storage.repos.search.search(id, "日本語", 10).count).toBe(1);
});
