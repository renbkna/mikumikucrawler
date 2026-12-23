import { expect, setDefaultTimeout, test } from "bun:test";
import { page, renderOnce, SITE } from "./crawlFixture.js";

// Consent prompts as a whole crawl meets them. consentPrompt.test.ts covers which prompts count.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const html = (body: string) =>
	new Response(`<!doctype html><title>Page</title>${body}`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});
/** Text that exists only once the page's script ran, so a static fetch cannot pass for it. */
const RENDERED = `<main></main><script>
	document.querySelector("main").textContent = "Garden birds eat seeds. ".toUpperCase();
</script>`;
const COOKIE_LINK = '<footer><a href="/cookies">Cookie preferences</a></footer>';

test("a readable page with a link to its cookie settings is saved at once, with nothing pressed", async () => {
	const stalled = Promise.withResolvers<Response>();
	const { result, text, requested } = await renderOnce({
		"/": () =>
			html(
				`${RENDERED}<form action="/signup"><button>Continue with email</button></form>
				 ${COOKIE_LINK}<iframe src="/embed"></iframe>`,
			),
		"/embed": () => stalled.promise,
		"/signup": () => page("Sign up", "Your address"),
	});
	expect(requested).toEqual(["/", "/embed"]);
	expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/` });
	expect(result?.responseMs).toBeLessThan(4_000);
	expect(text).toContain("GARDEN BIRDS");
});

test("an accepted banner is gone from the saved text, whatever the footer links to", async () => {
	const { result, text, requested } = await renderOnce({
		"/": () =>
			html(
				`${RENDERED}<div>We value your privacy
				 <button onclick="this.parentNode.remove()">Accept all</button></div>${COOKIE_LINK}`,
			),
	});
	expect(requested).toEqual(["/"]);
	expect(result?.responseMs).toBeLessThan(4_000);
	expect(text).toContain("GARDEN BIRDS");
	expect(text).not.toContain("We value your privacy");
});

const POSTING_WALL = `<form method="post" action="/consent">
	We value your privacy <button>Accept all</button></form>`;

test("a consent form that posts cannot be accepted, and costs neither the page nor a wait", async () => {
	const { result, text, requested } = await renderOnce({
		"/": () => html(`${RENDERED}${POSTING_WALL}`),
	});
	expect(requested).toEqual(["/"]);
	expect(result).toMatchObject({ outcome: "success", statusCode: 200 });
	expect(result?.responseMs).toBeLessThan(4_000);
	expect(text).toContain("GARDEN BIRDS");
});

test("a wall that hides the real document is reported instead of saved", async () => {
	const wall = "https://www.youtube.com/watch";
	const { result, text } = await renderOnce({ [wall]: () => html(POSTING_WALL) }, { target: wall });
	expect(result).toMatchObject({
		outcome: "failure",
		reason: `Consent wall could not be bypassed for ${wall}`,
	});
	expect(text).toBeNull();
});
