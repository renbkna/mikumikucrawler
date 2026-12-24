import { expect, setDefaultTimeout, test } from "bun:test";
import { launchCrawl, withMonitor } from "../../__tests__/monitorFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

test("Settings shows each field that gets the focus at 400 percent zoom on a laptop", async () => {
	await withMonitor(async (page) => {
		const settings = page.getByRole("button", { name: "Crawl settings", exact: true });
		const dialog = page.getByRole("dialog");
		await launchCrawl(page);
		await settings.click();
		await dialog.waitFor();
		expect(await dialog.evaluate((el) => el.scrollHeight - el.clientHeight), "a large window").toBe(
			0,
		);
		// 1366 by 768 pixels at 400 percent, less the browser's own bars.
		await page.setViewportSize({ width: 341, height: 170 });
		const fields = dialog.locator("input");
		await dialog.getByRole("button", { name: "Close settings" }).focus();
		for (let index = 0; index < (await fields.count()); index++) {
			await page.keyboard.press("Tab");
			const { name, shown } = await fields.nth(index).evaluate((field) => {
				if (field !== document.activeElement) throw new Error(`${field.id} has no focus`);
				const { left, top, width, height } = field.getBoundingClientRect();
				const rows = Array.from({ length: 20 }, (_, row) => top + ((row + 0.5) * height) / 20);
				const hits = rows.filter((y) => field === document.elementFromPoint(left + width / 2, y));
				return { name: field.id, shown: hits.length / rows.length };
			});
			expect(shown, name).toBeGreaterThan(0.7);
		}
	});
});

test("walking back through Links never hides the focused link behind the filters", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await page.getByRole("button", { name: /^Links/ }).click();
		const links = page.locator(".link-view a");
		await links.last().focus();
		for (let index = (await links.count()) - 1; index >= 0; index--) {
			const covered = await links.nth(index).evaluate((link) => {
				if (link !== document.activeElement) throw new Error("The link has no focus");
				const bar = document.querySelector(".link-filters");
				if (!bar) throw new Error("Missing filters");
				return bar.getBoundingClientRect().bottom - link.getBoundingClientRect().top;
			});
			expect(covered, `link ${index}`).toBeLessThanOrEqual(0);
			await page.keyboard.press("Shift+Tab");
		}
	});
});
