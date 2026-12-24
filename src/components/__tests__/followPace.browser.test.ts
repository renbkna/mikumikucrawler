import { expect, setDefaultTimeout, test } from "bun:test";
import { withMonitor } from "../../__tests__/monitorFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

test("the inspector reads a page every two seconds while it follows, and a chosen page at once", async () => {
	await withMonitor(async (page) => {
		await page.clock.install();
		const title = (name: string) =>
			page.locator(".inspector-title").getByText(name, { exact: true }).waitFor();
		const reading = page.getByText("Reading stored page…");
		const reads = () => page.evaluate<number[]>("server.reads");
		await page.locator("#target-url").fill("https://example.com/");
		await page.getByRole("button", { name: /Quick launch/ }).press("Enter");
		await page.getByText("Running", { exact: true }).waitFor();
		await page.evaluate("addPage('')");
		await title("Page /");
		await page.clock.runFor(1);
		await reading.waitFor({ state: "detached" });
		expect(await reads(), "the first page").toEqual([1]);

		for (const name of ["two", "three", "four"]) {
			await page.clock.runFor(600);
			await page.evaluate(`addPage('${name}')`);
			await title(`Page /${name}`);
		}
		expect(await reads(), "within two seconds").toEqual([1]);
		await page.clock.runFor(200);
		await reading.waitFor({ state: "detached" });
		expect(await reads(), "only the newest page by then").toEqual([1, 4]);

		await page.evaluate("addPage('five')");
		await title("Page /five");
		await page.getByRole("button", { name: /^Pages/ }).click();
		await page.getByRole("button", { name: /^Page \/two/ }).click();
		await reading.waitFor({ state: "detached" });
		expect(await reads(), "a chosen page").toEqual([1, 4, 2]);

		await page.getByRole("button", { name: "Follow latest" }).click();
		await title("Page /five");
		await page.getByRole("button", { name: "Following" }).click();
		await reading.waitFor({ state: "detached" });
		expect(await reads(), "a page that the user pins while it waits").toEqual([1, 4, 2, 5]);
	});
});
