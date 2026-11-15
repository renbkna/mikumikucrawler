import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

const TIMEOUT_MS = 3000;

// Renders ToastRegion from window state so each test drives toasts and visibility directly.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ToastRegion} from ${JSON.stringify(new URL("../ToastNotification.tsx", import.meta.url).pathname)};
const h = React.createElement;
const root = createRoot(document.getElementById('root'));
window.toasts = [];
window.visible = true;
window.announced = [];
window.render = () => root.render(h(React.Fragment, null,
  h('button', {id: 'before'}, 'before'),
  h(ToastRegion, {toasts: window.toasts, visible: window.visible, onDismiss: (id) => {
    window.toasts = window.toasts.filter((t) => t.id !== id);
    window.render();
  }})));
window.add = (id, message) => {
  window.toasts = [...window.toasts, {id, type: 'info', message, timeout: ${TIMEOUT_MS}}];
  window.render();
};
window.ready = true;
`;

async function withToasts(
	{ ariaNotify }: { ariaNotify: boolean },
	run: (page: Page) => Promise<void>,
): Promise<void> {
	await withBrowserProbe(
		{ entry, resolveDir: new URL(".", import.meta.url).pathname, ready: "!!window.ready" },
		async (page) => {
			await page.clock.install();
			await page.evaluate((stub) => {
				if (stub) document.ariaNotify = (message: string) => void window.announced.push(message);
				else Reflect.deleteProperty(Document.prototype, "ariaNotify");
				window.render();
			}, ariaNotify);
			await run(page);
		},
	);
}

declare global {
	interface Window {
		announced: string[];
		render: () => void;
	}
}

/** Visible toast texts; each starts with its type glyph (♥ for info). */
const shownMessages = (page: Page) =>
	page.locator("section[aria-label=Notifications] > ul:not([aria-live]) > li").allTextContents();

test("toasts wait while hidden, then show and are announced once", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		await page.evaluate("visible = false; add(1, 'Saved')");
		expect(await shownMessages(page)).toEqual([]);
		expect(await page.evaluate("announced")).toEqual([]);

		await page.evaluate("visible = true; render()");
		expect(await shownMessages(page)).toEqual(["♥Saved"]);
		await page.evaluate("visible = false; render(); visible = true; render()");
		expect(await page.evaluate("announced"), "re-showing does not repeat").toEqual(["Saved"]);
	});
});

test("without ariaNotify the page-load live region receives the message", async () => {
	await withToasts({ ariaNotify: false }, async (page) => {
		const live = page.locator("section[aria-label=Notifications] [aria-live=polite]");
		expect(await live.count(), "the live region exists before any toast").toBe(1);
		await page.evaluate("add(1, 'Saved')");
		expect(await live.textContent()).toBe("Saved");
	});
});

test("a focused toast outlives its timeout and closes after focus leaves", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		await page.evaluate("add(1, 'Saved')");
		await page.getByRole("button", { name: "Dismiss notification" }).focus();
		await page.clock.runFor(TIMEOUT_MS * 2);
		expect(await shownMessages(page)).toEqual(["♥Saved"]);

		await page.locator("#before").focus();
		await page.clock.runFor(TIMEOUT_MS + 100);
		expect(await shownMessages(page)).toEqual([]);
	});
});

test("closing the focused toast moves focus to the next toast, then back", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		await page.evaluate("add(1, 'First'); add(2, 'Second')");
		await page.locator("#before").focus();
		await page.keyboard.press("Tab");
		await page.keyboard.press("Enter");
		expect(await page.evaluate("document.activeElement.closest('li')?.textContent")).toContain(
			"Second",
		);
		await page.keyboard.press("Enter");
		expect(await page.evaluate("document.activeElement.id"), "the leaving toast is skipped").toBe(
			"before",
		);
	});
});
