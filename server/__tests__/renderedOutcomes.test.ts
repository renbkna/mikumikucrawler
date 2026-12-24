import { expect, setDefaultTimeout, test } from "bun:test";
import { redirect, renderOnce, SITE, type SiteRoutes } from "./crawlFixture.js";
import { pdfDocument, pdfPage } from "./pdfFixture.js";

// What a page is recorded as when a crawl with rendering on meets something other than a normal
// page. pageOutcomes.test.ts holds the same contracts for static crawls.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const LIMIT = 2 * 1024 * 1024;
const typed = (contentType: string, body: BodyInit) =>
	new Response(body, { headers: { "content-type": contentType } });
const html = (body: string) => typed("text/html; charset=utf-8", body);

test.each<[string, SiteRoutes, number | null, string, string]>([
	[
		"a page that is too large as sent",
		{ "/": () => html(`<main>${"a".repeat(LIMIT)}</main>`) },
		200,
		"failure",
		`Response too large for ${SITE}/`,
	],
	[
		"a program",
		{ "/": () => typed("application/x-msdownload", "MZ") },
		200,
		"skip",
		"Unsupported content type application/x-msdownload",
	],
	[
		"a file of no type",
		{ "/": () => new Response(Buffer.from("?")) },
		200,
		"skip",
		"Unsupported content type (missing)",
	],
	[
		"no answer",
		{ "/": () => Promise.reject(new Error("offline")) },
		null,
		"failure",
		"Document request failed",
	],
	[
		"a redirect to a private address",
		{ "/": () => redirect("http://10.0.0.1/") },
		null,
		"failure",
		"Private or reserved IP address: 10.0.0.1",
	],
	[
		"a page that goes on to an address without an answer",
		{
			"/": () =>
				html(`<title>Moved</title><script>
					addEventListener("load", () => { location.href = "/gone"; });
				</script>`),
			"/gone": () => Promise.reject(new Error("offline")),
		},
		null,
		"failure",
		"Document request failed",
	],
])("%s is recorded for what it is", async (_, routes, statusCode, outcome, reason) => {
	const { result, text } = await renderOnce(routes, { followExternalLinks: true });
	expect(result).toMatchObject({ outcome, reason, statusCode });
	expect(text).toBeNull();
});

test.each([
	["a problem report", () => typed("application/problem+json", '{"title":"Sold out"}'), "Sold out"],
	[
		"a PDF",
		() => typed("application/pdf", new Uint8Array(pdfDocument([pdfPage("Concert programme")]))),
		"Concert programme",
	],
])("%s is read by the crawler itself, after one request", async (_, answer, expected) => {
	const { result, text, requested } = await renderOnce({ "/": answer });
	expect(requested).toEqual(["/"]);
	expect(result).toMatchObject({ outcome: "success", statusCode: 200 });
	expect(text).toContain(expected);
});

test("a data file is read to its end, although the browser page is gone by then", async () => {
	const { text } = await renderOnce({
		"/": ({ signal }) =>
			typed(
				"application/json",
				new ReadableStream({
					async start(body) {
						// As for a real download, an abort breaks it off.
						signal.addEventListener("abort", () => body.error(signal.reason), { once: true });
						body.enqueue(Buffer.from('{"first":"half",'));
						await Bun.sleep(300);
						if (signal.aborted) return;
						body.enqueue(Buffer.from('"second":"half"}'));
						body.close();
					},
				}),
			),
	});
	expect(text).toBe('{"first":"half","second":"half"}');
});

test.each([
	["exactly as large as a page may be", 0, "success"],
	["one byte larger", 1, "failure"],
])("a page that its scripts make %s counts as that", async (_, extra, outcome) => {
	const { result, source } = await renderOnce({
		"/": () =>
			html(`<!doctype html><title>&amp;</title><main>Text</main><p title='&amp;"'>界😀é&lt;</p>
					<!-- a note --><script>
						const page = document.documentElement;
						const { length } = new TextEncoder().encode(page.outerHTML);
						document.querySelector("main").append("a".repeat(${LIMIT + extra} - length));
					</script>`),
	});
	expect(result).toMatchObject({
		outcome,
		reason: extra ? `Response too large for ${SITE}/` : null,
	});
	expect(source ? Buffer.byteLength(source) : null).toBe(extra ? null : LIMIT);
});

test("a page that asks its visitor something goes on without an answer", async () => {
	const { text } = await renderOnce({
		"/": () =>
			html(`<main></main><script>
				alert("Welcome!");
				document.querySelector("main").textContent = "Answered: " + confirm("Are you over 18?");
			</script>`),
	});
	expect(text).toBe("Answered: false");
});

test("text that keeps changing holds up no page that shows text at once", async () => {
	const { result, text } = await renderOnce({
		"/": () =>
			html(`<main>Seats left: <b>0</b></main><script>
				setInterval(() => { document.querySelector("b").textContent++; }, 20);
			</script>`),
	});
	expect(text).toContain("Seats left");
	// A page whose text is still to come is given 4 s.
	expect(result?.responseMs).toBeLessThan(3_000);
});
