import { expect, test } from "bun:test";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

// A controlled CrawlerForm whose target follows typing, as the controller provides it.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {CrawlerForm} from ${JSON.stringify(new URL("../CrawlerForm.tsx", import.meta.url).pathname)};
const h = React.createElement;
window.starts = [];
document.addEventListener("submit",event=>{window.prevented=event.defaultPrevented;event.preventDefault()});
function Probe() {
  const [target, setTarget] = React.useState('');
  return h(CrawlerForm, {target, setTarget,
    canStart: !window.busy,
    onStart(isQuick) { window.starts.push(isQuick ? 'quick' : 'full'); },
     onConfigure() {}});
}
createRoot(document.getElementById('root')).render(h(Probe));
`;

const probe = {
	entry,
	resolveDir: new URL(".", import.meta.url).pathname,
	ready: "!!document.getElementById('target-url')",
};

test("the target URL error waits until the field is left, then describes the field", async () => {
	await withBrowserProbe(probe, async (page) => {
		const field = page.locator("#target-url");
		await field.fill("ftp://example.com");
		expect(await page.locator("#target-url-error").count(), "no error while typing").toBe(0);
		expect(await field.getAttribute("aria-invalid")).toBeNull();

		await field.blur();
		const error = page.locator("#target-url-error");
		expect(await error.count()).toBe(1);
		expect(await field.getAttribute("aria-invalid")).toBe("true");
		expect(await field.getAttribute("aria-describedby")).toBe("target-url-error");
		expect(await error.textContent()).toStartWith("Error:");
	});
});

test("starting with an invalid target shows the error instead of starting", async () => {
	await withBrowserProbe(probe, async (page) => {
		const field = page.locator("#target-url");
		await field.fill("ftp://example.com");
		await field.press("Enter");
		expect(await page.locator("#target-url-error").count(), "Enter submits and reveals").toBe(1);
		await page.getByRole("button", { name: "Quick launch without animation or audio" }).click();
		expect(await page.evaluate("starts")).toEqual([]);

		await field.fill("https://example.com/");
		expect(
			await page.getByRole("button", { name: "Miku Miku Beam!", exact: true }).isEnabled(),
		).toBe(true);
		await field.press("Enter");
		await page.getByRole("button", { name: "Quick launch without animation or audio" }).click();
		expect(await page.evaluate("starts")).toEqual(["full", "quick"]);
		expect(await page.evaluate("prevented")).toBe(true);
		// Neither native nor ARIA-disabled controls prevent form.requestSubmit().
		await page.evaluate("window.busy=true;window.prevented=false");
		await field.fill("example.org");
		expect(await field.isEditable()).toBe(false);
		await field.evaluate((input) => {
			if (!(input instanceof HTMLInputElement) || !input.form)
				throw new Error("Missing target form");
			input.form.requestSubmit();
		});
		expect(await page.evaluate("prevented")).toBe(true);
		expect(await page.evaluate("starts")).toEqual(["full", "quick"]);
	});
});
