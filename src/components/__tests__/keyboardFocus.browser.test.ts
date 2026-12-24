import { expect, setDefaultTimeout, test } from "bun:test";
import type { Page } from "playwright";
import { focused, launchCrawl, withMonitor } from "../../__tests__/monitorFixture.js";

// WCAG 2.4.3 and 2.1.1: whoever works with the keyboard keeps their place and reaches everything.

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const button = (page: Page, name: string | RegExp) =>
	page.getByRole("button", { name, exact: true });

test("Tab reaches the Reader, which scrolls with the keyboard and lets go again", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		// The frame has a process of its own, so the focus arrives there and leaves it a moment later.
		const reached = (element: string) =>
			page.waitForFunction((selector) => document.activeElement?.matches(selector), element);
		await button(page, "Source").focus();
		await page.keyboard.press("Tab");
		await reached("iframe");
		const body = page.frameLocator("iframe").locator("body");
		expect(await body.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
		await page.keyboard.press("PageDown");
		await body.evaluate(
			() =>
				new Promise<void>((resolve) => {
					const check = () => (scrollY > 0 ? resolve() : requestAnimationFrame(check));
					check();
				}),
		);
		await page.keyboard.press("Tab");
		await reached(".summary button");
		expect(await focused(page)).toBe("Show stats");
	});
});
