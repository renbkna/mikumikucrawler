import { expect, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { createEmptyCrawlCounters } from "../../../shared/contracts/index.js";
import { ProgressBar } from "../ProgressBar";

test("paused progress reports its outcome without active animation", () => {
	const markup = renderToStaticMarkup(
		<ProgressBar
			stats={{ ...createEmptyCrawlCounters(), pagesScanned: 3, successCount: 3 }}
			stored={3}
			limit={10}
			progress={42}
			runPhase="paused"
		/>,
	);

	expect(markup).toContain("Crawl is paused");
	expect(markup).toContain('<progress value="42" max="100" aria-label="Crawl progress"');
	expect(markup).not.toContain("Miku is working hard");
	expect(markup).not.toContain("animate-ping");
});

test("a completed crawl fills hearts by saved pages against the limit", () => {
	const markup = renderToStaticMarkup(
		<ProgressBar
			stats={{ ...createEmptyCrawlCounters(), pagesScanned: 50, successCount: 50 }}
			stored={50}
			limit={200}
			progress={100}
			runPhase="completed"
		/>,
	);
	expect(markup).toContain('aria-label="50 pages saved, limit 200"');
	const $ = load(markup);
	expect($('.hearts svg[fill="currentColor"]')).toHaveLength(5);
	expect($('.hearts svg[fill="none"]')).toHaveLength(20);
	expect($("progress")).toHaveLength(0);
	expect($(".summary-scan").text()).toContain("50 scanned");
	expect($(".progress-row").text()).not.toContain("100%");
	expect(markup).toContain("Crawl complete");
});

test("the hearts count one saved page as one page", () => {
	const stats = { ...createEmptyCrawlCounters(), pagesScanned: 1, successCount: 1 };
	const markup = renderToStaticMarkup(
		<ProgressBar stats={stats} stored={1} limit={50} progress={2} runPhase="running" />,
	);
	expect(markup).toContain('aria-label="1 page saved, limit 50"');
});

test.each([
	["interrupted", "Crawl was interrupted"],
	["stopped", "Crawl was stopped"],
	["failed", "Crawl failed before completion"],
] as const)("progress identifies the %s state", (runPhase, label) => {
	const markup = renderToStaticMarkup(
		<ProgressBar
			runPhase={runPhase}
			limit={40}
			stored={3}
			progress={100}
			stats={{ ...createEmptyCrawlCounters(), successCount: 3, pagesScanned: 3 }}
		/>,
	);
	expect(markup).toContain(label);
	// Each heart represents two saved pages. Three pages fill one and a half hearts.
	expect(markup.match(/clip-path:inset\(0 [^)]*\)/g)).toEqual([
		"clip-path:inset(0 0% 0 0)",
		"clip-path:inset(0 50% 0 0)",
	]);
});

test("live progress distinguishes the connection, page limit and current progress", () => {
	const $ = load(
		renderToStaticMarkup(
			<ProgressBar
				runPhase="running"
				limit={20}
				stored={3}
				progress={25}
				connection="disconnected"
				stats={{ ...createEmptyCrawlCounters(), pagesScanned: 5, successCount: 3, failureCount: 2 }}
			/>,
		),
	);
	expect($(".run-status").text()).toBe("Running");
	expect($(".connection").text()).toBe("disconnected");
	expect($("progress").attr("value")).toBe("25");
	expect($(".page-total").text()).toBe("3/20");
});
