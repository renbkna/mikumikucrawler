import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Browser } from "playwright";
import { ampleTime } from "../domain/crawl/__tests__/fetchFixture.js";
import { BrowserHost } from "../domain/crawl/rendering/BrowserHost.js";
import { dismissConsentPrompt } from "../domain/crawl/rendering/consentPrompt.js";
import { silentLogger } from "./runtimeFixture.js";

// One real Chromium for all prompts. Launching it can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const host = new BrowserHost(silentLogger);
const release = host.retain();
let browser: Browser;
beforeAll(async () => {
	browser = await host.connect();
});
afterAll(release);

const ARTICLE = "An article about garden birds and what they eat in winter. ";
const never = () => new Promise<void>(() => {});

/** Shows `html`, runs the consent step on it and lists the buttons it pressed. */
async function visit(
	html: string,
	options: Partial<Parameters<typeof dismissConsentPrompt>[1]> = {},
) {
	using deadline = ampleTime();
	const context = await browser.newContext();
	await using _context = { [Symbol.asyncDispose]: () => context.close() };
	const page = await context.newPage();
	const pressed: string[] = [];
	await page.exposeFunction("notePress", (label: string) => pressed.push(label));
	await page.setContent(html);
	await page.evaluate(() => {
		addEventListener(
			"click",
			(event) => {
				const [target] = event.composedPath();
				if (target instanceof HTMLElement)
					(globalThis as unknown as { notePress(label: string): void }).notePress(
						target.textContent.trim(),
					);
			},
			{ capture: true },
		);
	});
	const result = await dismissConsentPrompt(page, {
		url: "https://example.com/",
		logger: silentLogger,
		nextDecision: never,
		deadline,
		limits: { appearMs: 400, dismissMs: 400 },
		...options,
	});
	return { result, pressed, text: await page.evaluate(() => document.body.textContent) };
}

const LEAVE = `onclick="this.closest('.prompt').remove()"`;

test.each([
	[
		"words that are split between elements",
		`<div class="prompt">Before you <b>continue</b> to <a>Example</a> <button ${LEAVE}>Accept all</button></div>`,
		"Accept all",
	],
	[
		"German",
		`<div class="prompt"><p>Bevor Sie fortfahren</p><button ${LEAVE}>Zustimmen und schließen</button></div>`,
		"Zustimmen und schließen",
	],
	[
		"refusals first and an accept button that only its accessible name explains",
		`<dialog open class="prompt"><h2>We value your privacy</h2><div><button>Reject all</button>
		 <button>Do not accept</button><div role="button" aria-label="Accept the use of cookies" ${LEAVE}>&nbsp;✓</div></div></dialog>`,
		"✓",
	],
	[
		"no text but the button itself",
		`<p>Our site bakes.</p><button class="prompt" ${LEAVE}>Accept all cookies</button>`,
		"Accept all cookies",
	],
	[
		"a generic verb that goes on to name cookies",
		`<div class="prompt">We value your privacy <button ${LEAVE}>Continue with recommended cookies</button></div>`,
		"Continue with recommended cookies",
	],
	[
		"an open shadow tree",
		`<div class="prompt" id="host"></div><script>
			const tree = document.querySelector("#host").attachShadow({ mode: "open" });
			tree.innerHTML = "<p>We value your privacy</p><button>I agree</button>";
			tree.querySelector("button").onclick = () => tree.host.remove();
		 </script>`,
		"I agree",
	],
])("a prompt with %s is accepted", async (_, prompt, button) => {
	const page = await visit(
		`${prompt}<main>${ARTICLE}</main><footer><a href="/c">Cookie preferences</a></footer>`,
	);
	expect(page).toMatchObject({ result: "dismissed", pressed: [button] });
	expect(page.text).toContain("garden birds");
});

test.each([
	[
		"a footer link to the cookie settings",
		`<main>${ARTICLE}<form><button>Continue with email</button><button>Continue</button></form></main>
		 <footer><a href="/c">Cookie preferences</a><button>Cookie preferences</button></footer>`,
	],
	[
		"a remark in the footer",
		`<main>${ARTICLE}<button>Continue</button></main><footer>We value your privacy.</footer>`,
	],
	[
		"a remark in a long page",
		`<div>${ARTICLE.repeat(80)} We value your privacy. <button>Agree</button></div>`,
	],
	[
		"a prompt that is not shown",
		`<main>${ARTICLE}</main><div hidden>We value your privacy <button>Accept all</button></div>
		 <template>Before you continue <button>Accept all</button></template>`,
	],
])("%s is no prompt, so nothing is pressed or awaited", async (_, html) => {
	expect(await visit(html, { limits: { appearMs: 20_000, dismissMs: 1 } })).toMatchObject({
		result: "none",
		pressed: [],
	});
});

test("other offers inside a prompt are not pressed", async () => {
	expect(
		await visit(`<div>We value your privacy. <button>Continue with email</button>
			<button>Allow notifications</button><button disabled>Accept all</button></div>`),
	).toMatchObject({ result: "unresolved", pressed: [] });
});

test("a wall is given time to show its button", async () => {
	expect(
		await visit(
			`<div class="prompt">Before you continue</div><script>setTimeout(() => {
				document.querySelector(".prompt").innerHTML += '<button ${LEAVE.replaceAll("'", "\\'")}>Accept all</button>';
			}, 150)</script>`,
			{ limits: { appearMs: 20_000, dismissMs: 20_000 } },
		),
	).toMatchObject({ result: "dismissed", pressed: ["Accept all"] });
});

test("a site that hides its documents is given time to show the wall that its markup announces", async () => {
	const html = `<main>${ARTICLE}</main><script>
		const wall = '<div class="prompt">Before you continue <button ${LEAVE.replaceAll("'", "\\'")}>Accept all</button></div>';
		setTimeout(() => document.body.insertAdjacentHTML("beforeend", wall), 150);
	</script>`;
	const limits = { appearMs: 20_000, dismissMs: 20_000 };
	expect(await visit(html, { url: "https://www.youtube.com/", limits })).toMatchObject({
		result: "dismissed",
		pressed: ["Accept all"],
	});
	expect(await visit(html, { limits })).toMatchObject({ result: "none", pressed: [] });
});

test("an accepted prompt is gone although the page goes on to mention consent", async () => {
	const remark = "<p>We value your privacy. Read our policy.</p>";
	const prompt = `<div class="prompt">We value your privacy <button ${LEAVE}>Accept all</button></div>`;
	expect(await visit(`<p>${ARTICLE}</p>${remark}${prompt}`)).toMatchObject({
		result: "dismissed",
		pressed: ["Accept all"],
	});
	// The accepted consent leads to a page that has the same remark.
	expect(
		await visit(
			`<p>${ARTICLE}</p>${remark}<div>Before you continue <button onclick="
				document.open(); document.write('${remark}'); document.close();">Accept all</button></div>`,
		),
	).toMatchObject({ result: "dismissed", pressed: ["Accept all"] });
});

test("an accepted wall that shows its progress is awaited", async () => {
	const wall = `<div class="prompt">We value your privacy <button onclick="
		this.disabled = true; this.textContent = 'Saving';
		setTimeout(() => this.closest('.prompt').replaceWith('The hidden article.'), 300);
	">Accept all</button></div>`;
	expect(await visit(wall, { limits: { appearMs: 20_000, dismissMs: 20_000 } })).toEqual({
		result: "dismissed",
		pressed: [expect.any(String)],
		text: "The hidden article.",
	});
});

test("a page that waits for its turn to load what comes after the prompt keeps its time", async () => {
	using deadline = ampleTime();
	void deadline.suspend(never);
	const wall = `<div class="prompt">We value your privacy <button onclick="
		setTimeout(() => this.closest('.prompt').remove(), 600);
	">Accept all</button></div>`;
	expect(await visit(wall, { deadline })).toMatchObject({ result: "dismissed" });
});

test("a prompt that stays is given up without closing the page", async () => {
	const html = `<main>${ARTICLE}</main><div>We value your privacy <button>Accept all</button></div>`;
	expect(await visit(html)).toMatchObject({
		result: "unresolved",
		pressed: ["Accept all"],
		text: expect.stringContaining("garden birds"),
	});
	// Its form was refused, so there is nothing to wait for.
	const refused = await visit(html, {
		nextDecision: () => Promise.resolve(),
		limits: { appearMs: 20_000, dismissMs: 60_000 },
	});
	expect(refused.result).toBe("unresolved");
});

test("a wall that leads to another document is gone once that document is shown", async () => {
	expect(
		await visit(
			`<div>Before you continue <button onclick="setTimeout(() => location.reload(), 50)">Accept all</button></div>`,
			{ limits: { appearMs: 20_000, dismissMs: 20_000 } },
		),
	).toEqual({ result: "dismissed", pressed: ["Accept all"], text: "" });
});
