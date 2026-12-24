import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { page, redirect, renderOnce, SITE } from "./crawlFixture.js";

// What a page may do while Chromium renders it, seen from the site and from the saved result.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

/** A document without readable text of its own, so only what its scripts add can be saved. */
const shell = (body: string) =>
	new Response(`<!doctype html><title>App</title><main></main>${body}`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});

const script = (source: string) =>
	new Response(source, { headers: { "content-type": "application/javascript" } });

const hashOf = (content: string) =>
	`sha256-${createHash("sha256").update(content).digest("base64")}`;

test("a page is laid out for a desktop window", async () => {
	const { text } = await renderOnce({
		"/": () =>
			shell(`<script>
				document.querySelector("main").textContent = innerWidth + " by " + innerHeight;
			</script>`),
	});
	expect(text).toBe("1280 by 720");
});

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

// Chromium accepts this damaged spelling of an international name, and Bun's URL parser does not.
test.each([
	["an image", '<img src="https://xn--a/logo.png">'],
	["a script", '<script src="https://xn--a/app.js"></script>'],
	[
		"a navigation",
		'<script>addEventListener("load", () => { location.href = "https://xn--a/"; })</script>',
	],
])("a link to a host that cannot be read costs a page only %s", async (_, element) => {
	const { result, text, requested } = await renderOnce({
		"/": () =>
			shell(
				`${element}<script>
					addEventListener("load", () => setTimeout(() => {
						document.querySelector("main").textContent = "The catalogue is open.";
					}, 100));
				</script>`,
			),
	});
	expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/` });
	expect(text).toContain("The catalogue is open.");
	expect(requested).toEqual(["/"]);
});

test("an open event stream and a stalled advertisement do not withhold the page's own data", async () => {
	let started = 0;
	const allStarted = Promise.withResolvers<void>();
	/** Sends its first bytes and then stays open. */
	const endless = (contentType: string, first: string) => () => {
		if (++started === 2) allStarted.resolve();
		return new Response(
			new ReadableStream({
				start: (controller) => controller.enqueue(new TextEncoder().encode(first)),
			}),
			{ headers: { "content-type": contentType } },
		);
	};
	const { result, text } = await renderOnce({
		"/": () =>
			shell(
				`<script async src="https://ads.test/tag.js"></script>
				 <script>
					new EventSource("/events");
					fetch("/article").then((response) => response.text()).then((text) => {
						document.querySelector("main").textContent = text;
					});
				 </script>`,
			),
		"https://ads.test/tag.js": endless("text/javascript", "//"),
		"/events": endless("text/event-stream", ": connected\n\n"),
		"/article": async () => {
			await allStarted.promise;
			return new Response("The loaded article has something to say.");
		},
	});
	expect(result).toMatchObject({ outcome: "success", reason: null });
	expect(text).toContain("The loaded article");
});

test("a stylesheet counts as loaded without being downloaded, so a lazy part of an app mounts", async () => {
	const { text, requested } = await renderOnce({
		// Bundlers load the styles of a lazy part first, across origins and with hashes too, and drop
		// it on an error.
		"/": () =>
			shell(
				`<script>
					const integrity = "${hashOf("p{color:teal}")}";
					const styles = [
						{ rel: "stylesheet", crossOrigin: "", integrity, href: "/part.css" },
						{ integrity, crossOrigin: "", rel: "stylesheet", href: "https://cdn.test/part.css" },
					].map((properties) => {
						const link = Object.assign(document.createElement("link"), properties);
						document.head.append(link);
						return new Promise((resolve, reject) => Object.assign(link, { onload: resolve, onerror: reject }));
					});
					Promise.all(styles).then(() => {
						document.querySelector("main").textContent = "The lazily loaded article.";
					});
				</script>`,
			),
	});
	expect(text).toContain("The lazily loaded article.");
	expect(requested).toEqual(["/"]);
});

test("a script that a page preloads with its hash is asked for once", async () => {
	const part = 'document.querySelector("main").textContent = "The part itself.";';
	const { text, requested } = await renderOnce({
		"/": () =>
			shell(
				`<script>
					const shared = { crossOrigin: "", integrity: "${hashOf(part)}" };
					const preload = Object.assign(document.createElement("link"), {
						rel: "preload",
						as: "script",
						...shared,
						href: "/part.js",
						onload: () => {
							document.head.append(
								Object.assign(document.createElement("script"), { ...shared, src: "/part.js" }),
							);
						},
					});
					document.head.append(preload);
				</script>`,
			),
		"/part.js": () => script(part),
	});
	expect(text).toBe("The part itself.");
	expect(requested).toEqual(["/", "/part.js"]);
});

test("a saved page asks the site for nothing more and ends its open downloads", async () => {
	const opened = Promise.withResolvers<void>();
	let downloadEnded = false;
	const { result, requested } = await renderOnce({
		"/": () =>
			page(
				"News",
				`<script>
					fetch("/live");
					for (let i = 0; i < 40; i++) fetch("/widget?" + i);
				</script><script src="/app.js"></script>`,
			),
		"/live": () => {
			opened.resolve();
			return new Response(
				new ReadableStream({
					start: (controller) => controller.enqueue(new Uint8Array(1024)),
					cancel: () => {
						downloadEnded = true;
					},
				}),
			);
		},
		"/app.js": async () => {
			await opened.promise;
			return script("");
		},
	});
	expect(result?.outcome).toBe("success");
	const asked = requested.length;
	// Queued requests leave 50 ms apart, so several would follow in this time.
	await Bun.sleep(300);
	expect({ askedLater: requested.length - asked, downloadEnded }).toEqual({
		askedLater: 0,
		downloadEnded: true,
	});
});

test.each([
	["submits a form", 'document.querySelector("form").submit()'],
	["starts a download", 'location.href = "/setup.zip"'],
	["starts a download of data", 'location.href = "/export.json"'],
	["starts a download of a page", 'location.href = "/report.html"'],
	["leaves for a site outside the crawl", 'location.href = "/out"'],
])("a page that %s stays, and what it goes on to show is saved", async (_, leave) => {
	const { result, text, requested } = await renderOnce({
		"/": () =>
			shell(
				`<form method="post" action="/consent"></form>
				 <script>
					addEventListener("load", () => {
						${leave};
						setTimeout(() => { document.querySelector("main").textContent = "The guide itself."; }, 200);
					});
				 </script>`,
			),
		"/setup.zip": () => new Response("PK", { headers: { "content-type": "application/zip" } }),
		"/export.json": () =>
			Response.json(
				{ rows: "exported" },
				{ headers: { "content-disposition": 'attachment; filename="export.json"' } },
			),
		"/report.html": () => {
			const report = page("Report", "A file to keep");
			report.headers.set("content-disposition", "Attachment");
			report.headers.set("x-robots-tag", "noindex");
			return report;
		},
		"/out": () => redirect("https://other.test/"),
	});
	expect(result).toMatchObject({
		outcome: "success",
		reason: null,
		statusCode: 200,
		effectiveUrl: `${SITE}/`,
		redirectUrl: null,
	});
	expect(text).toContain("The guide itself.");
	expect(requested.filter((path) => path === "/")).toHaveLength(1);
});

test("a page that starts a download before it was read completely is saved completely", async () => {
	const { result, text } = await renderOnce({
		"/": () =>
			shell(
				'<p>First half.</p><script>location.href = "/setup.zip"</script><p>And the second half.</p>',
			),
		"/setup.zip": () => new Response("PK", { headers: { "content-type": "application/zip" } }),
	});
	expect(result).toMatchObject({ outcome: "success", effectiveUrl: `${SITE}/` });
	expect(text).toContain("And the second half.");
	// Chromium never reports such a document as loaded. Waiting for that would take 10 s.
	expect(result?.responseMs).toBeLessThan(5_000);
});

test.each([true, false])(
	"answers folded into <details> are saved like any text (rendering %p)",
	async (dynamic) => {
		const questions = `<details name="help"><summary>When?</summary><p>Within two days.</p></details>
			<details name="help"><summary>Where from?</summary><p>From the warehouse.</p>
				<details><summary>Which one?</summary><p>The northern one.</p></details></details>`;
		const { text, source } = await renderOnce(
			{ "/": () => page("Parcels", `${questions}<p style="display:none">Withdrawn.</p>`) },
			{ dynamic },
		);
		expect(text).toContain("Within two days.");
		expect(text).toContain("From the warehouse.");
		expect(text).toContain("The northern one.");
		if (dynamic) expect(text).not.toContain("Withdrawn.");
		expect(source).toContain(questions.split("\n")[0] ?? "");
	},
);
