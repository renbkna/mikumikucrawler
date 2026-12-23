import { expect, setDefaultTimeout, test } from "bun:test";
import { crawlOptions, SITE, settled, startScenario } from "./crawlFixture.js";

// Whole crawls through real Chromium, which alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

test("a page has the same title and description with and without rendering", async () => {
	// The image opens the body, so the browser finds the title there and hides it with the rest.
	const source = `<!doctype html><img src="data:,"><title>
		Shoe
		shop</title><meta name="Description" content=" Hand made shoes ">
		<h1>Welcome</h1><p>Readable shop text.</p><style>.old{display:none}</style><p class="old">Sold out</p>`;
	await using site = startScenario({
		"/static": () => new Response(source, { headers: { "content-type": "text/html" } }),
		"/rendered": () => new Response(source, { headers: { "content-type": "text/html" } }),
	});
	const read = async (path: string, dynamic: boolean) => {
		const target = `${SITE}/${path}`;
		site.manager.create(path, crawlOptions({ target, dynamic, respectRobots: false }));
		await settled(site.storage, path, "completed", 25_000);
		const [page] = site.storage.repos.pages.listSnapshot(path).pages;
		const [exported] = site.storage.repos.pages.iterateForExport(path);
		return { title: page?.title, description: page?.description, text: exported?.content };
	};
	const metadata = { title: "Shoe shop", description: "Hand made shoes" };
	expect(await read("static", false)).toEqual({
		...metadata,
		text: "Welcome Readable shop text. Sold out",
	});
	// The hidden line proves that Chromium rendered this page.
	expect(await read("rendered", true)).toEqual({
		...metadata,
		text: "Welcome Readable shop text.",
	});
});
