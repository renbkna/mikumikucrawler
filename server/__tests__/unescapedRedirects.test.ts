import { expect, setDefaultTimeout, test } from "bun:test";
import { page, redirect, renderOnce, SITE } from "./crawlFixture.js";

// Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

test.each([
	["a static", false],
	["a rendered", true],
])("%s crawl reads a page behind an address that the server did not escape", async (_, dynamic) => {
	const { result, text } = await renderOnce(
		{
			// Headers hold one character for each byte.
			"/": () => redirect(Buffer.from("/曲/初音").toString("latin1")),
			"/%E6%9B%B2/%E5%88%9D%E9%9F%B3": () => page("初音", "The first sound"),
		},
		{ dynamic },
	);
	expect(result).toMatchObject({
		outcome: "success",
		statusCode: 200,
		redirectUrl: `${SITE}/%E6%9B%B2/%E5%88%9D%E9%9F%B3`,
	});
	expect(text).toContain("The first sound");
});
