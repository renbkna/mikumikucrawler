import { expect, test } from "bun:test";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";
import { compiledAppStyles } from "../../__tests__/compiledAppStyles";

// The real panel with one saved crawl; every callback is recorded.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ResumeSessionsPanel} from ${JSON.stringify(new URL("../ResumeSessionsPanel.tsx", import.meta.url).pathname)};
window.calls = [];
const session = {id: 'saved-1', target: 'https://example.com/', status: 'paused', counters: {pagesScanned: 3},
  updatedAt: new Date().toISOString()};
createRoot(document.getElementById('root')).render(React.createElement(ResumeSessionsPanel, {
  sessions: [session], isLoading: false, fetchError: null, isActionPending: false,
  onRefresh() {}, onDelete: async (id) => void calls.push('delete:' + id) ?? null, onClose: () => calls.push('close'),
  onResume: async () => null,
}));
`;

test("deleting a saved crawl asks first and leaves the panel open", async () => {
	await withBrowserProbe(
		{
			entry,
			resolveDir: new URL(".", import.meta.url).pathname,
			ready: "!!document.querySelector('dialog[open]')",
		},
		async (page) => {
			const deleteButton = page.getByRole("button", {
				name: "Delete session for https://example.com/",
			});
			const confirmation = page.getByRole("dialog", { name: "Delete saved crawl?" });

			await deleteButton.click();
			await confirmation.waitFor();
			await page.keyboard.press("Escape");
			// The confirmation unmounts only after its close event was handled.
			await page.waitForFunction("document.querySelectorAll('dialog').length === 1");
			expect(await page.evaluate("calls"), "Esc cancels without closing the panel").toEqual([]);

			await deleteButton.click();
			await confirmation.getByRole("button", { name: "Delete" }).click();
			await page.waitForFunction("document.querySelectorAll('dialog').length === 1");
			expect(await page.evaluate("calls")).toEqual(["delete:saved-1"]);
			expect(await page.getByRole("dialog", { name: "Resume Crawl" }).isVisible()).toBe(true);
		},
	);
});

test("long saved addresses and actions reflow together on narrow screens", async () => {
	const target = `https://example.com/library/${"a".repeat(90)}?page=2`;
	await withBrowserProbe(
		{
			entry: entry.replace("https://example.com/", target),
			resolveDir: new URL(".", import.meta.url).pathname,
			ready: "!!document.querySelector('dialog[open]')",
		},
		async (page) => {
			const cdp = await page.context().newCDPSession(page);
			await cdp.send("Page.setFontSizes", { fontSizes: { standard: 24 } });
			await page.setViewportSize({ width: 320, height: 680 });
			await page.addStyleTag({ content: compiledAppStyles });
			const dialog = page.getByRole("dialog");
			await dialog.getByText(target, { exact: true }).waitFor();
			expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
			for (const name of [
				"Close dialog",
				`Resume session for ${target}`,
				`Delete session for ${target}`,
			]) {
				const control = dialog.getByRole("button", { name, exact: true });
				await control.scrollIntoViewIfNeeded();
				expect(
					await control.evaluate((el) => {
						const b = el.getBoundingClientRect();
						return (
							b.left >= 0 &&
							b.right <= innerWidth &&
							el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
						);
					}),
				).toBe(true);
			}
		},
	);
});
