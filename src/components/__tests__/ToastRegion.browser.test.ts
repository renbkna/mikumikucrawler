import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

const TIMEOUT_MS = 3000;

// Renders ToastRegion from window state so each test drives toasts and visibility directly.
// Each render commits synchronously, so its effects (countdowns, pauses) run before the test's
// next step advances the fake clock.
const entry = `
import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {ToastRegion} from ${JSON.stringify(new URL("../ToastNotification.tsx", import.meta.url).pathname)};
const h = React.createElement;
const root = createRoot(document.getElementById('root'));
window.toasts = [];
window.visible = true;
window.announced = [];
window.opener = true;
const fallback = React.createRef();
window.render = () => flushSync(() => root.render(h(React.Fragment, null,
  h('h1', {id: 'fallback', tabIndex: -1, ref: fallback}, 'Page'),
  window.opener && h('button', {id: 'before'}, 'before'),
  h(ToastRegion, {toasts: window.toasts, visible: window.visible, fallback, onDismiss: (id) => {
    window.toasts = window.toasts.filter((t) => t.id !== id);
    window.render();
  }}))));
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
		liveAdditions: number;
		render: () => void;
	}
}

/** Visible toast texts; each starts with its type glyph (♥ for info). */
const shownMessages = (page: Page) =>
	page
		.locator("section[aria-label=Notifications] > ul:not([aria-live]) > li:visible")
		.allTextContents();

const setVisible = (page: Page, visible: boolean) =>
	page.evaluate(`visible = ${visible}; render()`);

test("toasts wait while hidden, then show and are announced once", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		expect(await page.getByRole("region", { name: "Notifications" }).count()).toBe(1);
		expect(
			await page.locator("section[aria-label=Notifications] [aria-live]").count(),
			"ariaNotify replaces the live region, so nothing is announced twice",
		).toBe(0);
		await setVisible(page, false);
		await page.evaluate("add(1, 'Saved')");
		expect(await shownMessages(page)).toEqual([]);
		expect(await page.evaluate("announced")).toEqual([]);

		await setVisible(page, true);
		expect(await shownMessages(page)).toEqual(["♥Saved"]);
		await setVisible(page, false);
		await setVisible(page, true);
		await page.evaluate("add(2, 'Exported')");
		// A repeat of "Saved" would be announced before "Exported", in the same effect run.
		await page.waitForFunction("announced.length >= 2");
		expect(await page.evaluate("announced"), "each toast once, in order").toEqual([
			"Saved",
			"Exported",
		]);
	});
});

test("without ariaNotify the page-load live region receives each message once", async () => {
	await withToasts({ ariaNotify: false }, async (page) => {
		const live = page.locator("section[aria-label=Notifications] [aria-live=polite]");
		expect(await live.count(), "the live region exists before any toast").toBe(1);
		await page.evaluate(() => {
			window.liveAdditions = 0;
			new MutationObserver((records) => {
				for (const record of records) window.liveAdditions += record.addedNodes.length;
			}).observe(document.querySelector("[aria-live=polite]") as Node, { childList: true });
		});
		await page.evaluate("add(1, 'Saved')");
		await setVisible(page, false);
		await setVisible(page, true);
		expect(await live.textContent()).toBe("Saved");
		expect(await page.evaluate("liveAdditions"), "hiding does not re-insert it").toBe(1);
	});
});

test("a focused toast pauses and resumes with the time it had left", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		await page.evaluate("add(1, 'Saved')");
		await page.clock.runFor(2000);
		await page.getByRole("button", { name: "Dismiss notification" }).focus();
		await page.clock.runFor(TIMEOUT_MS * 3);
		expect(await shownMessages(page)).toEqual(["♥Saved"]);

		await page.locator("#before").focus();
		// 700 ms of countdown were left, then the 300 ms exit: gone at exactly 1000 ms after blur.
		await page.clock.runFor(950);
		expect(await shownMessages(page), "not a new timeout").toEqual(["♥Saved"]);
		await page.clock.runFor(100);
		expect(await shownMessages(page), "not a fresh countdown either").toEqual([]);
	});
});

test("a hidden toast pauses, and one hidden while leaving still leaves", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		await page.evaluate("add(1, 'Paused')");
		await page.clock.runFor(2000);
		await setVisible(page, false);
		await page.clock.runFor(TIMEOUT_MS * 3);
		await setVisible(page, true);
		expect(await shownMessages(page)).toEqual(["♥Paused"]);
		await page.clock.runFor(1300);
		expect(await shownMessages(page)).toEqual([]);

		await page.evaluate("add(2, 'Dismissed')");
		await page.getByRole("button", { name: "Dismiss notification" }).click();
		await setVisible(page, false);
		await page.clock.runFor(400);
		await setVisible(page, true);
		expect(await page.evaluate("toasts.length"), "the dismissal completed while hidden").toBe(0);
	});
});

test("toasts beyond the visible stack wait their turn instead of being dropped", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		await page.evaluate("for (let id = 1; id <= 7; id += 1) add(id, 'Toast ' + id)");
		expect(await shownMessages(page)).toEqual(
			["Toast 1", "Toast 2", "Toast 3", "Toast 4", "Toast 5"].map((message) => `♥${message}`),
		);
		await page.waitForFunction("announced.length >= 5");
		expect(await page.evaluate("announced.length"), "waiting toasts are not announced yet").toBe(5);

		await page.clock.runFor(TIMEOUT_MS + 100);
		expect(await shownMessages(page)).toEqual(["♥Toast 6", "♥Toast 7"]);
		await page.waitForFunction("announced.length >= 7");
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

test("the focus of a closed toast has somewhere to go when it cannot go back", async () => {
	await withToasts({ ariaNotify: true }, async (page) => {
		const dismiss = page.getByRole("button", { name: "Dismiss notification" });
		// As when Shift+Tab enters the page at its end.
		await page.evaluate("add(1, 'First')");
		await dismiss.press("Enter");
		expect(await page.evaluate("document.activeElement.id"), "from nowhere").toBe("fallback");
		await page.clock.runFor(400);

		await page.evaluate("add(2, 'Second')");
		await page.locator("#before").focus();
		await page.keyboard.press("Tab");
		await page.evaluate("opener = false; render()");
		await dismiss.press("Enter");
		expect(await page.evaluate("document.activeElement.id"), "from a button that has gone").toBe(
			"fallback",
		);
	});
});
