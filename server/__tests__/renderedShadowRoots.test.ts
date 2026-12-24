import { expect, setDefaultTimeout, test } from "bun:test";
import {
	crawlOptions,
	link,
	page,
	renderOnce,
	SITE,
	settled,
	startScenario,
	storedPaths,
} from "./crawlFixture.js";

// What web components show is part of the page, however their shadow roots came to be.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const html = (body: string) =>
	new Response(`<!doctype html><title>Shop</title>${body}`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});

const declared = (content: string, mode = "open") =>
	`<template shadowrootmode="${mode}">${content}</template>`;

test.each([
	["with", true],
	["without", false],
])("the shadow roots that a page declares are saved %s rendering", async (_, dynamic) => {
	const { text } = await renderOnce(
		{
			"/": () =>
				html(`<main>
					<shop-card>${declared("<h2>Leek</h2><slot></slot><p>In stock</p>")}<p>Three per bundle</p></shop-card>
					<shop-card>${declared("<p>Hidden from scripts, not from readers</p>", "closed")}</shop-card>
					<shop-list>${declared(
						`<shop-item>${declared('<b><slot name="label">No label</slot></b>')}<slot name="first" slot="label"></slot></shop-item>
						 <shop-item>${declared('<b><slot name="label">No label</slot></b>')}</shop-item>`,
					)}<i slot="first">Radish</i><i slot="last">Never shown</i></shop-list>
				</main>`),
		},
		{ dynamic },
	);
	expect(text).toBe(
		"Leek Three per bundle In stock Hidden from scripts, not from readers Radish No label",
	);
});

test("the shadow roots that a page's scripts attach are saved as a reader sees them", async () => {
	const { text, source } = await renderOnce({
		"/": () =>
			html(`<main>
				<shop-card>Leek</shop-card>
				<shop-price></shop-price>
				<shop-tabs><p slot="shown">Delivery takes two days.</p><p slot="folded">Second tab</p>Third tab</shop-tabs>
			</main>
			<script>
				customElements.define("shop-card", class extends HTMLElement {
					connectedCallback() {
						this.attachShadow({ mode: "open" }).innerHTML =
							"<p>Fresh <slot></slot></p><shop-badge></shop-badge>";
					}
				});
				customElements.define("shop-badge", class extends HTMLElement {
					connectedCallback() {
						this.attachShadow({ mode: "open" }).innerHTML = "<b>Organic</b>";
					}
				});
				customElements.define("shop-price", class extends HTMLElement {
					#root = this.attachShadow({ mode: "closed" });
					connectedCallback() {
						this.#root.innerHTML = "<p>Costs 39 yen</p>";
					}
				});
				customElements.define("shop-tabs", class extends HTMLElement {
					connectedCallback() {
						const root = this.attachShadow({ mode: "open" });
						const styles = new CSSStyleSheet();
						styles.replaceSync(".folded { display: none } .faded { opacity: 0 }");
						root.adoptedStyleSheets = [styles];
						root.innerHTML =
							'<slot name="shown"></slot><div class="folded"><slot name="folded"></slot><slot></slot>' +
							'<slot name="empty">Fourth tab</slot></div><div class="faded"><p>Fifth tab</p></div>';
					}
				});
			</script>`),
	});
	expect(text).toBe("Fresh Leek Organic Costs 39 yen Delivery takes two days.");
	// The source keeps what the page holds, also what it hides.
	expect(source).toContain('<shop-badge><template shadowrootmode="open"><b>Organic</b></template>');
	expect(source).toContain("Fifth tab");
});

test("links inside shadow roots are followed", async () => {
	await using scenario = startScenario({
		"/": () =>
			page(
				"Shop",
				`<shop-menu></shop-menu>
				 <script>
					document.querySelector("shop-menu").attachShadow({ mode: "closed" }).innerHTML =
						${JSON.stringify(link("/leek"))};
				 </script>`,
			),
		"/leek": () => page("Leek", "Three per bundle."),
	});
	const { manager, storage } = scenario;
	const id = crypto.randomUUID();
	manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));
	await settled(storage, id, "completed", 25_000);
	expect(storedPaths(storage, id)).toEqual(["/", "/leek"]);
});

// XHTML has no templates that declare a shadow root, so its source can't be written as XML.
test("an XHTML page keeps the text and links of its web components", async () => {
	await using scenario = startScenario({
		"/": () =>
			new Response(
				`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Shop</title><script/></head><body>
					<main><shop-card>Leek</shop-card></main>
					<script><![CDATA[
						document.querySelector("shop-card").attachShadow({ mode: "open" }).innerHTML =
							'<p xmlns="http://www.w3.org/1999/xhtml">Fresh <slot></slot> <a href="/more">more</a></p>';
					]]></script>
				</body></html>`,
				{ headers: { "content-type": "application/xhtml+xml" } },
			),
		"/more": () => page("More", "Onion soup."),
	});
	const { manager, storage } = scenario;
	const id = crypto.randomUUID();
	manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));
	await settled(storage, id, "completed", 25_000);
	const saved = Array.from(storage.repos.pages.iterateForExport(id));
	expect(saved.find(({ url }) => url === `${SITE}/`)?.content).toBe("Fresh Leek more");
	expect(storedPaths(storage, id)).toEqual(["/", "/more"]);
});

test.each([
	["header", "open", "<b>Leek Shop</b><button>Log in</button>"],
	["cookie note", "closed", "<p>We use cookies to improve this site.</p><button>Close</button>"],
])(
	"a %s in a shadow root does not pass for the article that is still loading",
	async (_, mode, content) => {
		await using scenario = startScenario({
			"/": () =>
				html(`<shop-part></shop-part><div id="app"></div>
				<script>
					document.querySelector("shop-part").attachShadow({ mode: "${mode}" }).innerHTML = "${content}";
					fetch("/article").then((response) => response.text()).then((article) => {
						document.querySelector("#app").innerHTML = "<main>" + article + "</main>";
					});
				</script>`),
			"/article": async () => {
				await Bun.sleep(600);
				return new Response(`<h1>Leek soup</h1><p>Cut three leeks.</p>${link("/more")}`);
			},
			"/more": () => page("More", "Onion soup."),
		});
		const { manager, storage } = scenario;
		const id = crypto.randomUUID();
		manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));
		await settled(storage, id, "completed", 25_000);
		expect(storedPaths(storage, id)).toEqual(["/", "/more"]);
		const saved = Array.from(storage.repos.pages.iterateForExport(id));
		expect(saved.find(({ url }) => url === `${SITE}/`)?.content).toContain("Cut three leeks.");
	},
);

test("an app that mounts in a shadow root is saved as soon as its text is there", async () => {
	const { result, text } = await renderOnce({
		"/": () =>
			html(`<shop-app></shop-app>
				<script>
					const root = document.querySelector("shop-app").attachShadow({ mode: "open" });
					root.innerHTML = "<nav>Menu</nav><main>Loading…</main>";
					fetch("/leek").then((response) => response.text()).then((text) => {
						root.querySelector("main").textContent = text;
					});
				</script>`),
		"/leek": async () => {
			await Bun.sleep(300);
			return new Response("Three leeks per bundle.");
		},
	});
	expect(text).toBe("Three leeks per bundle.");
	// A page in which no text is found is given almost 4 s.
	expect(result?.responseMs).toBeLessThan(3_500);
});

test("a component that takes over its declared closed root still works", async () => {
	const { text } = await renderOnce({
		"/": () =>
			html(`<main><shop-card>${declared("<p>Waiting</p>", "closed")}</shop-card></main>
				<script>
					customElements.define("shop-card", class extends HTMLElement {
						connectedCallback() {
							this.attachShadow({ mode: "closed" }).innerHTML = "<p>Three leeks</p>";
						}
					});
				</script>`),
	});
	expect(text).toBe("Three leeks");
});

// Browsers attach no shadow root for a template that a script writes into the page.
test("a template that never became a shadow root stays unseen, also inside a root", async () => {
	const unused = declared("<p>Loading</p>");
	const { text, source } = await renderOnce({
		"/": () =>
			html(`<main><shop-card></shop-card><shop-list></shop-list></main>
				<script>
					const [card, list] = document.querySelectorAll("main > *");
					card.innerHTML = ${JSON.stringify(unused)} + "Leek ";
					list.attachShadow({ mode: "open" }).innerHTML =
						${JSON.stringify(`<shop-card>${unused}Radish</shop-card>`)};
				</script>`),
	});
	expect(text).toBe("Leek Radish");
	expect(source).toContain(`<shop-card>${unused}Radish</shop-card>`);
});

test("a cookie prompt in a closed shadow root is accepted", async () => {
	const { text } = await renderOnce({
		"/": () =>
			html(`<main></main><cookie-prompt></cookie-prompt>
				<script>
					const prompt = document.querySelector("cookie-prompt");
					const root = prompt.attachShadow({ mode: "closed" });
					root.innerHTML = "<p>We value your privacy</p><button>Accept all</button>";
					root.querySelector("button").onclick = () => {
						prompt.remove();
						document.querySelector("main").textContent = "Three leeks per bundle.";
					};
				</script>`),
	});
	expect(text).toBe("Three leeks per bundle.");
});

test("a page is too large when its shadow roots are", async () => {
	const { result, source } = await renderOnce({
		"/": () =>
			page(
				"Shop",
				`<shop-list></shop-list>
				 <script>
					document.querySelector("shop-list").attachShadow({ mode: "open" }).innerHTML =
						"<i></i>".repeat(50_000);
				 </script>`,
			),
	});
	expect(result).toMatchObject({ outcome: "failure" });
	expect(result?.reason).toStartWith("Response too large");
	expect(source).toBeNull();
});
