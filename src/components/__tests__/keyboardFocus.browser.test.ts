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
		await button(page, "Source").focus();
		await page.keyboard.press("Tab");
		// The frame has a process of its own, so the focus arrives there and leaves it a moment later.
		const body = page.frameLocator("iframe").locator("body:focus-visible");
		await body.waitFor();
		expect(await body.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
		await page.keyboard.press("PageDown");
		// No callback runs in a sandboxed frame, so the test asks again itself.
		while ((await body.evaluate(() => scrollY)) === 0) await Bun.sleep(20);
		await page.keyboard.press("Tab");
		await page.waitForFunction("document.activeElement?.localName === 'button'");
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

test("clearing the page search leaves the keyboard in its field", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await button(page, /^Pages/).click();
		await page.getByLabel("Search stored page content").fill("Miku");
		await button(page, "Clear page search").press("Enter");
		expect(await focused(page)).toBe("Search stored page content");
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

/** Waits for the server to get a command, and for the browser to show what that changed. */
async function untilWorking(page: Page) {
	await page.waitForFunction("server.commands.length>0");
	// A browser takes the focus from a disabled control with the next frame.
	await page.evaluate(
		() => new Promise((shown) => requestAnimationFrame(() => requestAnimationFrame(shown))),
	);
}

/** Presses a button twice while the server has not answered yet, then lets it answer. */
async function pressTwice(page: Page, name: string | RegExp, key = "Enter") {
	await page.evaluate("hold()");
	await button(page, name).press(key);
	await untilWorking(page);
	await page.keyboard.press(key);
	await page.evaluate("answer()");
}
const commands = (page: Page) => page.evaluate<string[]>("server.commands");

test("a launch button and the URL field keep the focus when the server refuses the launch", async () => {
	await withMonitor(async (page) => {
		const field = page.getByLabel("Target URL");
		const refused = () => page.getByText("Server is full").first().waitFor();
		await page.evaluate("server.refuse='Server is full'");
		await field.fill(TARGET);
		const quick = "Quick launch without animation or audio";
		await pressTwice(page, quick);
		await refused();
		expect(await commands(page), "one press, one launch").toEqual(["create"]);
		expect(await focused(page)).toBe(quick);

		await page.evaluate("hold()");
		await field.press("Enter");
		await untilWorking(page);
		await page.keyboard.type("x");
		await page.evaluate("answer()");
		await page.getByRole("button", { name: quick, disabled: false }).waitFor();
		expect(await field.inputValue(), "a launch under way cannot be edited").toBe(TARGET);
		expect(await field.evaluate((el) => el === document.activeElement)).toBe(true);
	});
});

test("the controls of a crawl keep the focus while the server works on them", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await pressTwice(page, "Pause crawl", "Space");
		await button(page, "Resume crawl").waitFor();
		expect(await focused(page)).toBe("Resume crawl");
		expect(await commands(page)).toEqual(["pause"]);
		await pressTwice(page, "Resume crawl", "Space");
		await button(page, "Pause crawl").waitFor();
		expect(await focused(page)).toBe("Pause crawl");
		expect(await commands(page)).toEqual(["resume"]);

		await button(page, "Force stop").press("Enter");
		await button(page, "Cancel").press("Enter");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		expect(await focused(page)).toBe("Force stop");
	});
});

test("Saved crawls keeps the focus on a row while the server works on it, and inside once the row is gone", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await button(page, "Pause crawl").click();
		await button(page, "Resume crawl").waitFor();
		await button(page, "Saved crawls").click();
		const remove = button(page, /^Delete session/);
		const confirm = page
			.getByRole("dialog", { name: "Delete saved crawl?" })
			.getByRole("button", { name: "Delete" });
		await page.evaluate("server.refuse='Database is busy'");
		await pressTwice(page, /^Resume session/);
		await page.getByRole("alert").getByText("Database is busy").waitFor();
		expect(await commands(page)).toEqual(["resume"]);
		expect(await focused(page)).toBe(`Resume session for ${TARGET}`);

		await remove.press("Enter");
		await confirm.press("Enter");
		await page.waitForFunction("server.commands.includes('delete')");
		await page.getByRole("dialog").getByRole("alert").getByText("Database is busy").waitFor();
		expect(await focused(page)).toBe(`Delete session for ${TARGET}`);

		await page.evaluate("server.refuse=null");
		await remove.press("Enter");
		await confirm.press("Enter");
		await remove.waitFor({ state: "detached" });
		expect(await page.getByRole("dialog").getByRole("alert").count()).toBe(0);
		expect(await focused(page)).toBe("Refresh session list");
	});
});

test("a new view gives the focus to its heading, and a dialog gives it back", async () => {
	await withMonitor(async (page) => {
		const launchHeading = "Miku Miku Crawler!";
		const atHeading = (name: string) =>
			page.waitForFunction(
				(text) =>
					document.activeElement?.localName === "h1" &&
					document.activeElement.textContent?.replace(/\s+/g, " ") === text,
				name,
			);
		expect(await focused(page), "opening the page").toBe("nothing");
		await button(page, "Crawl settings").press("Enter");
		await page.getByRole("dialog").waitFor();
		await page.keyboard.press("Escape");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		expect(await focused(page), "a closed dialog").toBe("Crawl settings");

		await launchCrawl(page);
		await atHeading(TARGET);
		await button(page, "Pause crawl").press("Enter");
		await button(page, "Resume crawl").waitFor();
		await button(page, "Saved crawls").press("Enter");
		await button(page, /^Resume session/).press("Enter");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		await atHeading(TARGET);

		await button(page, "Force stop").press("Enter");
		await page.getByRole("dialog", { name: "Force stop?" }).waitFor();
		await page.evaluate("settle('completed')");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		await atHeading(TARGET);

		await button(page, "New crawl").press("Enter");
		await atHeading(launchHeading);
		await button(page, "Back to results").press("Enter");
		await atHeading(TARGET);
	});
});

test("Export is taken back, but not from under the focus, once it finds its crawl deleted", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await page.evaluate("settle('completed')");
		const open = button(page, /^Export/);
		const json = button(page, "JSON Format");
		await open.press("Enter");
		await json.press("Enter");
		await page.getByText("JSON download ready").first().waitFor();
		expect(await open.isDisabled()).toBe(false);

		// The server made room for another crawl. Nothing has told the tab yet.
		await page.evaluate("server.crawl=null");
		await open.press("Enter");
		await json.press("Enter");
		await page.getByText("Crawl not found").first().waitFor();
		expect(await open.isDisabled()).toBe(true);
		await page.keyboard.press("Enter");
		expect(await page.getByRole("dialog").count()).toBe(0);
		expect(await focused(page)).toBe("Export1");
		// The crawl itself ended well, whatever became of it since.
		await page.getByText("Crawl complete", { exact: true }).waitFor();
	});
});

test("an open Export closes once the tab learns that its crawl is deleted", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await button(page, /^Export/).press("Enter");
		await button(page, "JSON Format").waitFor();
		await page.evaluate("server.crawl=null;server.stream.onError()");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		expect(await button(page, /^Export/).isDisabled()).toBe(true);
		await page.waitForFunction("document.activeElement?.localName==='h1'");
	});
});

test("a crawl that ends by itself takes the focus from Pause to the heading", async () => {
	await withMonitor(async (page) => {
		await launchCrawl(page);
		await button(page, "Pause crawl").focus();
		await page.evaluate("settle('completed')");
		await button(page, "New crawl").waitFor();
		expect(await focused(page)).toBe(TARGET);
	});
});

test("a control that goes away when it is pressed gives the focus to the heading", async () => {
	await withMonitor(async (page) => {
		// The launch button with music. Reduced motion leaves its intro out.
		const field = page.getByLabel("Target URL");
		await field.fill(TARGET);
		await field.press("Enter");
		const music = button(page, "Stop music");
		await music.press("Enter");
		await music.waitFor({ state: "detached" });
		expect(await focused(page), "Stop music").toBe(TARGET);

		await page.evaluate("addPage('');settle('completed');document.activeElement.blur()");
		const dismiss = button(page, "Dismiss notification");
		await dismiss.press("Enter");
		await dismiss.waitFor({ state: "detached" });
		expect(await focused(page), "Dismiss notification").toBe(TARGET);
	});
});
