import { expect, setDefaultTimeout, test } from "bun:test";
import { redirect, renderOnce, SITE, type SiteRoute, type SiteRoutes } from "./crawlFixture.js";
import { unanswered } from "./runtimeFixture.js";

// What a rendered page asks of the sites it loads from, and what it gets when some don't answer.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const html = (body: string) =>
	new Response(`<!doctype html><title>App</title><main></main>${body}`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});

const script = (source: BodyInit) =>
	new Response(source, { headers: { "content-type": "application/javascript" } });

const show = (text: string) => `document.querySelector("main").textContent = "${text}";`;

test.each<[string, SiteRoute]>([
	["never answer", () => new Promise(() => {})],
	[
		"never finish their answer",
		() =>
			script(new ReadableStream({ start: (controller) => controller.enqueue(Buffer.from("//")) })),
	],
])("twenty advertisement hosts that %s do not withhold the page's own script", async (_, tag) => {
	const tags = Array.from({ length: 20 }, (_, index) => `https://ads${index}.test/tag.js`);
	const { result, text } = await renderOnce({
		"/": () =>
			html(
				`${tags.map((url) => `<script async src="${url}"></script>`).join("")}
				 <script defer src="/app.js"></script>`,
			),
		"/app.js": () => script(show("The article itself.")),
		...Object.fromEntries(tags.map((url) => [url, tag])),
	});
	expect(result).toMatchObject({ outcome: "success", reason: null });
	expect(text).toBe("The article itself.");
	// An early answer: the page is neither given up after 10 s nor fetched again.
	expect(result?.responseMs).toBeLessThan(4_000);
});

test("a site is never asked for more than four things of a page at once, on all its hosts and through redirects", async () => {
	let open = 0;
	let most = 0;
	const fourOpen = Promise.withResolvers<void>();
	const answer: SiteRoute = async () => {
		most = Math.max(most, ++open);
		if (open === 4) fourOpen.resolve();
		await fourOpen.promise;
		// Requests leave a host 50 ms apart, so a fifth would arrive in this time.
		await Bun.sleep(120);
		open--;
		return new Response("", { headers: { "access-control-allow-origin": "*" } });
	};
	const indexes = [0, 1, 2, 3, 4];
	const urls = indexes.flatMap((index) => [`${SITE}/part-${index}`, `https://go.test/${index}`]);
	const routes: SiteRoutes = {
		"/": () =>
			html(`<script>
				Promise.all(${JSON.stringify(urls)}.map((url) => fetch(url))).then(() => {
					${show("All parts are here.")}
				});
			</script>`),
	};
	for (const index of indexes) {
		const moved = `https://cdn.site.test/part-${index}`;
		Object.assign(routes, {
			[`/part-${index}`]: answer,
			[`https://go.test/${index}`]: () => redirect(moved),
			[moved]: answer,
		});
	}
	const { text } = await renderOnce(routes);
	expect(text).toBe("All parts are here.");
	expect(most).toBe(4);
});

test("a page that goes on ends what its last document waited for, and has every place again", async () => {
	let open = 0;
	let most = 0;
	/** Lets all requests of a document be open together before anything of them is answered. */
	const fourTogether = (answer: SiteRoute) => {
		const together = Promise.withResolvers<void>();
		const route: SiteRoute = async (request) => {
			most = Math.max(most, ++open);
			if (open === 4) together.resolve();
			try {
				await Promise.race([together.promise, unanswered(request)]);
				return await answer(request);
			} finally {
				open--;
			}
		};
		return { route, reached: together.promise };
	};
	const live = fourTogether(unanswered);
	const parts = fourTogether(() => new Response());
	const askFor = (path: string) =>
		`Promise.all([0, 1, 2, 3].map((index) => fetch("${path}?" + index)))`;
	const numbered = (path: string, route: SiteRoute) =>
		Object.fromEntries([0, 1, 2, 3].map((index) => [`${path}?${index}`, route]));
	const { result, text } = await renderOnce({
		"/": () =>
			html(`<script>
				addEventListener("load", () => { ${askFor("/live")}; location.href = "/next"; });
			</script>`),
		"/next": async () => {
			await live.reached;
			return html(
				`<script>${askFor("/part")}.then(() => { ${show("All parts are here.")} })</script>`,
			);
		},
		...numbered("/live", live.route),
		...numbered("/part", parts.route),
	});
	expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/next` });
	expect(text).toBe("All parts are here.");
	expect({ most, open }).toEqual({ most: 4, open: 0 });
});

test.each([
	["the page's script gives up", false],
	["an embedded part made before it was removed", true],
])("a request that %s is ended, and leaves its place to the next", async (_, embedded) => {
	let open = 0;
	const live: SiteRoute = async (request) => {
		open++;
		return unanswered(request).finally(() => open--);
	};
	const ask = (signal?: string) => `for (const index of [0, 1, 2, 3])
		fetch("/live?" + index, { signal: ${signal} }).catch(() => {});`;
	const { result, text } = await renderOnce({
		"/": () =>
			html(`${embedded ? '<iframe src="/part"></iframe>' : ""}<script>
				${embedded ? "" : ask("AbortSignal.timeout(400)")}
				setTimeout(async () => {
					document.querySelector("iframe")?.remove();
					const answer = await fetch("/saved");
					document.querySelector("main").textContent = await answer.text();
				}, 900);
			</script>`),
		"/part": () => html(`<script>${ask()}</script>`),
		...Object.fromEntries([0, 1, 2, 3].map((index) => [`/live?${index}`, live])),
		"/saved": () => new Response("The saved copy of the news."),
	});
	expect(result).toMatchObject({ outcome: "success" });
	expect(text).toBe("The saved copy of the news.");
	expect(open).toBe(0);
});
