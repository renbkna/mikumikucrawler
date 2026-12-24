import { expect, setDefaultTimeout, test } from "bun:test";
import type { Page } from "playwright";
import { focused, launchCrawl, withMonitor } from "../../__tests__/monitorFixture.js";

// WCAG 2.4.3 and 2.1.1: whoever works with the keyboard keeps their place and reaches everything.

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const button = (page: Page, name: string | RegExp) =>
	page.getByRole("button", { name, exact: true });
const TARGET = "https://example.com/";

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

test("the inspector keeps the focus while the pages in it change", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		const title = page.locator(".inspector-title");
		await button(page, /^Links/).press("Enter");
		await page.evaluate("addPage('next')");
		await title.getByText("Page /next").waitFor();
		expect(await focused(page), "a followed page").toBe("Page inspector");

		await button(page, TARGET).press("Enter");
		await title.getByText("Page /", { exact: true }).waitFor();
		expect(await focused(page), "Found on of a page").toBe("Page inspector");

		await page.evaluate("addPage('gone','Page not found')");
		await button(page, /^Issues/).click();
		await button(page, /Page not found/).click();
		await button(page, TARGET).press("Enter");
		await title.getByText("Page /", { exact: true }).waitFor();
		expect(await focused(page), "Found on of an issue").toBe("Page inspector");

		await button(page, "Follow latest").press("Enter");
		await button(page, "Activity").focus();
		await page.evaluate("addPage('last')");
		await title.getByText("Page /last").waitFor();
		expect(await focused(page), "the focus was elsewhere").toBe("Activity");
	});
});

test("what the server refuses in Saved crawls is announced there", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await button(page, "Pause crawl").click();
		await button(page, "Resume crawl").waitFor();
		await button(page, "Saved crawls").click();
		const dialog = page.getByRole("dialog");
		const resume = button(page, /^Resume session/);
		await resume.waitFor();
		await page.evaluate("server.refuse='No room for this crawl'");
		await resume.press("Enter");
		await dialog.getByRole("alert").getByText("No room for this crawl").waitFor();
		await page.evaluate("server.refuse='Database is busy'");
		await button(page, "Refresh session list").click();
		await dialog.getByRole("alert").getByText("Database is busy").waitFor();
	});
});
