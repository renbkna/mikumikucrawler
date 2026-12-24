import { expect, test } from "bun:test";
import { crawlOptions, ended, link, page, startScenario, storedPaths } from "./crawlFixture.js";
import { inflatingPdf, pdfDocument, pdfPage } from "./pdfFixture.js";

const pdfResponse = (bytes: Buffer) =>
	new Response(new Uint8Array(bytes), { headers: { "content-type": "application/pdf" } });

/** 60 KB of markup that becomes 1.5 million elements: every paragraph repeats 100 open tags. */
const multiplyingPage = () => {
	const openTags = Array.from({ length: 100 }, (_, index) => `<b id="${index}">`).join("");
	return page("Bomb", `${openTags}${"<p>x".repeat(15_000)}`);
};

test("documents that would fill the memory fail alone, and the server doesn't grow with them", async () => {
	const inflating = await inflatingPdf(600);
	const report = pdfDocument([pdfPage("Annual report")]);
	await using site = startScenario({
		"/": () =>
			page(
				"Home",
				["/bomb.pdf", "/bomb", "/report.pdf", "/about"].map((path) => link(path)).join(" "),
			),
		"/bomb.pdf": () => pdfResponse(inflating),
		"/bomb": multiplyingPage,
		"/report.pdf": () => pdfResponse(report),
		"/about": () => page("About", "A page after the others"),
	});
	const before = process.memoryUsage.rss();
	let peak = before;
	const sampler = setInterval(() => {
		peak = Math.max(peak, process.memoryUsage.rss());
	}, 5);
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ respectRobots: false }));
	const crawl = await ended(site, id);
	clearInterval(sampler);

	expect(crawl?.status).toBe("completed");
	expect(crawl?.counters).toMatchObject({ successCount: 3, failureCount: 2 });
	expect(storedPaths(site.storage, id)).toEqual(["/", "/about", "/report.pdf"]);
	// Read inside the server, either of the two takes more than 500 MiB.
	expect((peak - before) / 2 ** 20).toBeLessThan(200);
}, 20_000);
