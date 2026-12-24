import { expect, test } from "bun:test";
import { launchCrawl, withMonitor } from "../../__tests__/monitorFixture";

test("Saved crawls calls for attention only if its list could not be read", async () => {
	await withMonitor(async (page) => {
		const button = (name: string | RegExp) => page.getByRole("button", { name });
		const dialog = page.getByRole("dialog");
		const refused = (reason: string) => dialog.getByRole("alert").getByText(reason).waitFor();
		const close = async () => {
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "detached" });
		};
		const marks = async () => [
			(await button("Saved crawls").first().innerText()).includes("!"),
			await button("Saved crawls need attention").isVisible(),
		];
		await launchCrawl(page);
		await button("Pause crawl").click();
		await page.evaluate("server.refuse='No room for this crawl'");
		await button("Resume crawl").click();
		await page.getByText("No room for this crawl").first().waitFor();
		await button("New crawl").click();
		expect(await marks(), "a resume refused in the monitor").toEqual([false, false]);

		await page.evaluate("server.refuse=null");
		await button("Saved crawls").first().click();
		await button("Refresh session list").and(page.locator("[aria-disabled=false]")).waitFor();
		await page.evaluate("server.refuse='Database is busy'");
		await button(/^Resume session/).click();
		await refused("Database is busy");
		await close();
		expect(await marks(), "a resume refused in the panel").toEqual([false, false]);

		await page.evaluate("server.refuse='Server is away'");
		await button("Saved crawls").first().click();
		await refused("Server is away");
		await close();
		expect(await marks(), "a list that could not be read").toEqual([true, true]);
	});
});
