import { expect, setDefaultTimeout, test } from "bun:test";
import { page, renderOnce } from "./crawlFixture.js";

// What a page may do while Chromium renders it, seen from the site and from the saved result.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const script = (source: string) =>
	new Response(source, { headers: { "content-type": "application/javascript" } });

test("a pop-up is never loaded, so it cannot reach pages the crawl may not visit", async () => {
	const { result, requested } = await renderOnce({
		"/": () =>
			page(
				"Shop",
				`<script>
					window.open("/offer");
					window.open("https://ads.test/");
					const blank = window.open("about:blank");
					blank.document.write('<script src="/tracker.js"><\\/script>');
				</script><script src="/app.js"></script>`,
			),
		// Holds the page open until every pop-up had time to ask.
		"/app.js": async () => {
			await Bun.sleep(300);
			return script("");
		},
	});
	expect(result?.outcome).toBe("success");
	expect(requested).toEqual(["/", "/app.js"]);
});
