import { expect, test } from "bun:test";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

// The real panel with one saved crawl; every callback is recorded.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ResumeSessionsPanel} from ${JSON.stringify(new URL("../ResumeSessionsPanel.tsx", import.meta.url).pathname)};
window.calls = [];
const session = {id: 'saved-1', target: 'https://example.com/', status: 'paused', pagesScanned: 3,
  updatedAt: new Date().toISOString()};
createRoot(document.getElementById('root')).render(React.createElement(ResumeSessionsPanel, {
  sessions: [session], isLoading: false, fetchError: null, deletingId: null, resumingId: null,
  onRefresh() {}, onDelete: (id) => calls.push('delete:' + id), onClose: () => calls.push('close'),
  onResume: () => false,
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
