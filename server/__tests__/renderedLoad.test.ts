import { expect, setDefaultTimeout, test } from "bun:test";
import { renderOnce, SITE, type SiteRoute, type SiteRoutes } from "./crawlFixture.js";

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

test("a site is never asked for more than four things of a page at once, on all its hosts", async () => {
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
	const urls = Array.from({ length: 5 }, (_, index) => [
		`${SITE}/part-${index}`,
		`https://cdn.site.test/part-${index}`,
	]).flat();
	const routes: SiteRoutes = {
		"/": () =>
			html(`<script>
				Promise.all(${JSON.stringify(urls)}.map((url) => fetch(url))).then(() => {
					${show("All parts are here.")}
				});
			</script>`),
	};
	for (const url of urls) routes[url.replace(SITE, "")] = answer;
	const { text } = await renderOnce(routes);
	expect(text).toBe("All parts are here.");
	expect(most).toBe(4);
});
