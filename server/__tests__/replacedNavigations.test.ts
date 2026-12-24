import { expect, setDefaultTimeout, test } from "bun:test";
import { redirect, renderOnce, SITE, type SiteRoute } from "./crawlFixture.js";

// A rendered page that starts to leave can change its mind: it goes elsewhere, stops, or never
// decides. Only what Chromium shows in the end may count.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(40_000);

const html = (body: string, init: ResponseInit = {}) =>
	new Response(`<!doctype html><title>Page</title><main></main>${body}`, {
		...init,
		headers: { "content-type": "text/html; charset=utf-8", ...init.headers },
	});
const script = () => new Response("", { headers: { "content-type": "application/javascript" } });
/** Text that exists only once the page's script ran, so a static fetch cannot pass for it. */
const show = (text: string) =>
	`document.querySelector("main").textContent = "${text}".toUpperCase();`;
const onLoad = (source: string) =>
	`<script>addEventListener("load", async () => { ${source} });</script>`;

/** A page that is asked for at once and answers only after the browser gave up waiting for it. */
function abandoned(answer: () => Response) {
	const asked = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const route: SiteRoute = async () => {
		asked.resolve();
		await released.promise;
		return answer();
	};
	return {
		route,
		/** Tells the page that its request arrived. */
		asked: async () => {
			await asked.promise;
			return script();
		},
		/** Lets the late answer reach the crawler before the page goes on. */
		answered: async () => {
			released.resolve();
			await Bun.sleep(100);
			return script();
		},
	};
}

const lateAnswers: [string, () => Response][] = [
	["an error", () => html("<p>Gone</p>", { status: 404 })],
	["a data file", () => Response.json({ text: "data of the abandoned address" })],
	[
		"a page that must not be indexed",
		() => html("<p>Seen by nobody</p>", { headers: { "x-robots-tag": "noindex" } }),
	],
];

test.each(lateAnswers)(
	"%s that arrives after the page went elsewhere counts for nothing",
	async (_, answer) => {
		const late = abandoned(answer);
		const { result, text } = await renderOnce({
			"/": () =>
				html(onLoad('location.href = "/first"; await fetch("/asked"); location.href = "/final";')),
			"/first": late.route,
			"/asked": late.asked,
			"/final": () =>
				html(`<script src="/answered"></script><script>${show("The final page.")}</script>`),
			"/answered": late.answered,
		});
		expect(result).toMatchObject({
			outcome: "success",
			reason: null,
			statusCode: 200,
			effectiveUrl: `${SITE}/final`,
		});
		expect(text).toContain("THE FINAL PAGE.");
	},
);

test.each(["/first", "/moved"])(
	"a page that stops on its way to %s is saved as it goes on",
	async (destination) => {
		const late = abandoned(() => html("<p>Gone</p>", { status: 404 }));
		const { result, text } = await renderOnce({
			"/": () =>
				html(
					onLoad(
						`location.href = "${destination}"; await fetch("/asked"); stop(); await fetch("/answered"); ${show("Stayed here.")}`,
					),
				),
			"/moved": () => redirect("/first"),
			"/first": late.route,
			"/asked": late.asked,
			"/answered": late.answered,
		});
		expect(result).toMatchObject({
			outcome: "success",
			statusCode: 200,
			effectiveUrl: `${SITE}/`,
			redirectUrl: null,
		});
		expect(text).toContain("STAYED HERE.");
	},
);

test.each(["before", "once"])(
	"a page that starts one navigation after another %s it was read is saved all the same",
	async (moment) => {
		// Chromium drops many of these itself when it is busy, so a few may get their turn. The
		// site never answers those, and the page is soon on its way again.
		const storm =
			'let turn = 0; setInterval(() => { location.href = "/next?" + (turn ^= 1); }, 10);';
		const unanswered = () => new Promise<Response>(() => {});
		const { result, text } = await renderOnce({
			"/": () =>
				html(
					moment === "before"
						? `<p>THE OPENING HOURS.</p><script>${storm}</script><script src="/slow.js"></script>`
						: onLoad(`${show("The opening hours.")} ${storm}`),
				),
			"/slow.js": async () => {
				await Bun.sleep(300);
				return script();
			},
			"/next?0": unanswered,
			"/next?1": unanswered,
		});
		expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/` });
		expect(text).toContain("THE OPENING HOURS.");
		// Chromium answers no question about a page that is on its way. Asking one costs 10 s.
		expect(result?.responseMs).toBeLessThan(9_000);
	},
);

test("a page that leaves for a data file before it was read completely is that file, at once", async () => {
	const { result, text } = await renderOnce({
		"/": () => html('<script>location.href = "/data"</script><p>Never read.</p>'),
		"/data": () => Response.json({ notice: "The data itself." }),
	});
	expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/data` });
	expect(text).toContain("The data itself.");
	// Chromium never reports such a page as loaded. Waiting for that would take 10 s.
	expect(result?.responseMs).toBeLessThan(5_000);
});
