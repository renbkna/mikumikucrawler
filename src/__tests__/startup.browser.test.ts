import { expect, test } from "bun:test";
import { withBrowserProbe } from "./browserFixture.js";

test("a missing page links home, where slow startup reveals the loader and then retry", async () => {
	await withBrowserProbe(
		{ entry: "", resolveDir: import.meta.dir, ready: "true" },
		async (page) => {
			await page.clock.install();
			await page.emulateMedia({ reducedMotion: "reduce" });
			await page.route("http://localhost/**", async (route) => {
				switch (new URL(route.request().url()).pathname) {
					case "/missing/page":
						return route.fulfill({ path: "public/404.html", status: 404 });
					case "/":
						return route.fulfill({ path: "index.html" });
					case "/loading-fallback.js":
						return route.fulfill({ path: "public/loading-fallback.js" });
					default:
						return route.abort();
				}
			});
			await page.goto("http://localhost/missing/page");
			await page.getByRole("link", { name: "Back to crawler" }).click();
			expect(page.url()).toBe("http://localhost/");
			const loader = page.locator("#loading-screen");
			const visibility = await loader.evaluate((element) => {
				const animation = element.getAnimations()[0];
				if (!animation) throw new Error("Missing loader reveal");
				animation.pause();
				return [299, 300].map((time) => {
					animation.currentTime = time;
					return getComputedStyle(element).visibility;
				});
			});
			expect(visibility).toEqual(["hidden", "visible"]);
			expect(await page.getByText("Loading crawler…").isVisible()).toBe(true);
			expect(
				await page
					.locator("#loading-status")
					.evaluate((dots) => dots.getAnimations({ subtree: true }).length),
			).toBe(0);
			await page.clock.fastForward(8000);
			expect(await page.getByRole("button", { name: "Reload" }).isVisible()).toBe(true);
			expect(await page.locator("#loading-status span").count()).toBe(0);
		},
	);
});
