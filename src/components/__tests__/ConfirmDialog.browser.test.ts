import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

const component = (name: string) =>
	JSON.stringify(new URL(`../${name}.tsx`, import.meta.url).pathname);

// Mounts a ConfirmDialog, optionally inside an outer Modal, and records every outcome.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ConfirmDialog} from ${component("ConfirmDialog")};
import {Modal} from ${component("Modal")};
const h = React.createElement;
window.outcomes = [];
let mounts = 0;
const root = createRoot(document.getElementById('root'));
window.mount = (nested, withConfirm = true) => {
  window.outcomes = [];
  // A fresh key remounts the dialog, which opens only on mount.
  const confirm = h(ConfirmDialog, {
    key: ++mounts, title: 'Delete?', message: 'Delete it?', confirmLabel: 'Delete',
    onConfirm: () => outcomes.push('confirm'), onCancel: () => outcomes.push('cancel'),
  });
  root.render(nested
    ? h(Modal, {labelledBy: 'outer', size: 'md', onClose: () => outcomes.push('outer-closed')},
        withConfirm ? confirm : null)
    : confirm);
};
window.ready = true;
`;

async function withDialog(run: (page: Page) => Promise<void>): Promise<void> {
	await withBrowserProbe(
		{ entry, resolveDir: new URL(".", import.meta.url).pathname, ready: "!!window.ready" },
		run,
	);
}

async function open(page: Page): Promise<void> {
	await page.evaluate("mount(false)");
	await page.getByRole("dialog", { name: "Delete?" }).waitFor();
}

/** The close event is queued after the dialog closes, so wait for the outcome it reports. */
async function outcomes(page: Page): Promise<string[]> {
	await page.waitForFunction("outcomes.length > 0");
	return page.evaluate<string[]>("outcomes");
}

const isOpen = (page: Page) => page.evaluate<boolean>("document.querySelector('dialog').open");

test("ConfirmDialog confirms only through its confirm button", async () => {
	await withDialog(async (page) => {
		await open(page);
		expect(
			await page.evaluate("document.activeElement.textContent"),
			"the safe action takes initial focus",
		).toBe("Cancel");
		await page.getByRole("button", { name: "Delete" }).click();
		expect(await outcomes(page)).toEqual(["confirm"]);

		await open(page);
		await page.getByRole("button", { name: "Cancel" }).click();
		expect(await outcomes(page)).toEqual(["cancel"]);

		await open(page);
		await page.keyboard.press("Escape");
		expect(await outcomes(page)).toEqual(["cancel"]);

		await open(page);
		expect(await page.evaluate("document.querySelector('dialog').matches(':modal')")).toBe(true);
		await page.getByRole("heading", { name: "Delete?" }).click();
		expect(await isOpen(page), "clicks inside keep it open").toBe(true);
		await page.mouse.click(2, 2);
		expect(await outcomes(page), "a click outside the dialog cancels").toEqual(["cancel"]);
	});
});

/** Reproduces a browser without closedby (Safari): no IDL property and no attribute effect. */
async function withoutClosedBy(page: Page): Promise<void> {
	await page.evaluate(() => {
		Reflect.deleteProperty(HTMLDialogElement.prototype, "closedBy");
		const setAttribute = Element.prototype.setAttribute;
		Element.prototype.setAttribute = function (name: string, value: string) {
			if (name !== "closedby") setAttribute.call(this, name, value);
		};
	});
}

test("Modal closes on a click outside where closedby is unsupported, not on its padding", async () => {
	await withDialog(async (page) => {
		await withoutClosedBy(page);
		await open(page);
		const field = await page.getByRole("heading", { name: "Delete?" }).boundingBox();
		if (!field) throw new Error("Heading has no layout box");
		await page.mouse.move(field.x + 2, field.y + 2);
		await page.mouse.down();
		await page.mouse.move(2, 2);
		await page.mouse.up();
		expect(await isOpen(page), "a press inside released outside keeps it open").toBe(true);
		const bounds = await page.getByRole("dialog", { name: "Delete?" }).boundingBox();
		if (!bounds) throw new Error("Dialog has no layout box");
		await page.mouse.click(bounds.x + 2, bounds.y + 2);
		expect(await isOpen(page), "padding clicks keep it open").toBe(true);
		await page.mouse.click(2, 2);
		expect(await outcomes(page)).toEqual(["cancel"]);
	});
});

test("closing a nested ConfirmDialog leaves the outer Modal open", async () => {
	await withDialog(async (page) => {
		// As in the resume panel: the outer Modal is open before the confirmation mounts.
		await page.evaluate("mount(true, false)");
		await page.evaluate("mount(true, true)");
		await page.getByRole("dialog", { name: "Delete?" }).waitFor();
		await page.getByRole("button", { name: "Cancel" }).click();
		expect(await outcomes(page)).toEqual(["cancel"]);
		expect(await page.evaluate("document.querySelectorAll('dialog[open]').length")).toBe(1);
	});
});

test("without closedby, a click outside a nested confirmation closes only the confirmation", async () => {
	await withDialog(async (page) => {
		await withoutClosedBy(page);
		await page.evaluate("mount(true, false)");
		await page.evaluate("mount(true, true)");
		await page.getByRole("dialog", { name: "Delete?" }).waitFor();
		await page.mouse.click(2, 2);
		expect(await outcomes(page)).toEqual(["cancel"]);
		expect(await page.evaluate("document.querySelectorAll('dialog[open]').length")).toBe(1);
	});
});

test("a closing dialog keeps the first decision until its exit finishes", async () => {
	await withDialog(async (page) => {
		await page.addStyleTag({
			content: "@keyframes exit { to { opacity: 0 } } dialog[inert] { animation: exit 1s paused }",
		});
		await open(page);
		await page.getByRole("button", { name: "Delete" }).click();
		const closing = page.locator("dialog[inert]");
		await closing.waitFor();
		await page.keyboard.press("Escape");
		expect(await isOpen(page)).toBe(true);
		expect(await page.evaluate("outcomes")).toEqual([]);
		await closing.evaluate((dialog) => {
			for (const animation of dialog.getAnimations()) animation.finish();
		});
		expect(await outcomes(page)).toEqual(["confirm"]);
	});
});
