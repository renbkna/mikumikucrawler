import { expect, setDefaultTimeout, test } from "bun:test";
import { renderOnce, SITE } from "./crawlFixture.js";

// The time limits of a rendered page while the crawler makes it wait.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const html = (body: string) =>
	new Response(`<!doctype html><title>Page</title><main></main>${body}`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});

test("a page that goes on by script is followed, however long the page delay holds it back", async () => {
	const { result, text, requested } = await renderOnce(
		{
			"/": () =>
				html('<script>addEventListener("load", () => { location.href = "/article"; })</script>'),
			// Text that exists only once the script ran, so a static fetch cannot pass for it.
			"/article": () =>
				html(`<script>
					document.querySelector("main").textContent = "The article itself.".toUpperCase();
				</script>`),
		},
		// An empty page gets 4 s to show something.
		{ crawlDelay: 4_500 },
	);
	expect(requested).toEqual(["/", "/article"]);
	expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/article` });
	expect(text).toBe("THE ARTICLE ITSELF.");
});
