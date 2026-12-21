import { expect, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { createEmptyCrawlCounters } from "../../../shared/contracts";
import { CrawlStatistics } from "../CrawlStatistics";

test.each([true, false])("statistics show each outcome and rate once (live %p)", (live) => {
	const stats = {
		...createEmptyCrawlCounters(),
		pagesScanned: 6,
		successCount: 2,
		failureCount: 1,
		skippedCount: 3,
		mediaFiles: 7,
	};
	const $ = load(
		renderToStaticMarkup(
			<CrawlStatistics
				stats={stats}
				live={live}
				pages={[]}
				queueStats={{ activeRequests: 1, queueLength: 2, pagesPerSecond: 3, elapsedTime: 67 }}
			/>,
		),
	);
	const text = $("body").text();
	for (const label of [
		"successful",
		"media",
		"success rate",
		"33.3%",
		"1 failed",
		"3 skipped",
		"1m 7s elapsed",
	])
		expect(text.toLowerCase().split(label)).toHaveLength(2);
	expect(text.includes("Pages / s")).toBe(live);
});

test("before the first telemetry frame, elapsed time and success rate are unknown", () => {
	const $ = load(
		renderToStaticMarkup(
			<CrawlStatistics
				stats={createEmptyCrawlCounters()}
				live={true}
				pages={[]}
				queueStats={null}
			/>,
		),
	);
	expect($(".breakdown").text()).toContain("— elapsed");
	expect($(".breakdown").text()).toContain("— success rate");
});
