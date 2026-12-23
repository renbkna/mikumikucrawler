import { describe, expect, test } from "bun:test";
import { SOFT_404_CONSTANTS } from "../../../constants.js";
import {
	hasUsablePageContent,
	isClientErrorShell,
	isSoft404,
	mergeRobotsDirectives,
	parseRobotsDirectives,
} from "../PageDecisionPolicy.js";

describe("page decision policy", () => {
	test("requires readable content for HTML but preserves explicit non-HTML representations", () => {
		expect(hasUsablePageContent("text/html", "   ")).toBe(false);
		expect(hasUsablePageContent("text/html", "\u200B")).toBe(false);
		expect(hasUsablePageContent("text/html", "article")).toBe(true);
		for (const label of ["Loading", "Loading…", "loading . . .", "Loading..."]) {
			expect(hasUsablePageContent("text/html", label)).toBe(false);
			expect(hasUsablePageContent("application/json", label)).toBe(true);
		}
		expect(hasUsablePageContent("text/html", "Loading… a guide to progress indicators")).toBe(true);
		expect(hasUsablePageContent("application/pdf", "")).toBe(true);
	});

	test("treats robots none as noindex and nofollow", () => {
		expect(parseRobotsDirectives("none")).toEqual({
			noindex: true,
			nofollow: true,
		});
	});

	test("directive parameters and foreign scopes do not restrict this crawler", () => {
		for (const value of [
			"max-snippet: none",
			"max-video-preview: none",
			"unavailable_after: none",
			"max-image-preview:none",
			"max-image-preview: none",
			"otherbot: noindex, nofollow",
			"otherbot: none",
			"not-noindex",
		]) {
			expect(parseRobotsDirectives(value, "MikuCrawler")).toEqual({
				noindex: false,
				nofollow: false,
			});
		}
		expect(
			parseRobotsDirectives(
				"otherbot: noindex, MIKUCRAWLER: nofollow, max-image-preview:none",
				"MikuCrawler",
			),
		).toEqual({ noindex: false, nofollow: true });
		expect(parseRobotsDirectives("otherbot: nofollow, *: noindex", "MikuCrawler")).toEqual({
			noindex: true,
			nofollow: false,
		});
		expect(parseRobotsDirectives("max-image-preview:none, nofollow")).toEqual({
			noindex: false,
			nofollow: true,
		});
	});
	test("merges meta robots and X-Robots-Tag directives", () => {
		const page = { noindex: true, nofollow: false };
		expect(mergeRobotsDirectives(page, "nofollow")).toEqual({ noindex: true, nofollow: true });
		expect(mergeRobotsDirectives(page, null)).toEqual(page);
	});

	test("does not classify short valid content as soft 404 without 404 signals", () => {
		expect(isSoft404("About", "Hello world", 50)).toBe(false);
	});

	test("only treats a standalone 404 status as a missing-page signal", () => {
		expect(isSoft404("404", "Try another URL", 60)).toBe(true);
		expect(isSoft404("Room 404", "Order 4041", 60)).toBe(false);
	});
	test("classifies short keyword content as soft 404", () => {
		expect(isSoft404("Not found", "Page not found", 80)).toBe(true);
	});

	test("does not discard substantial content whose title discusses 404 errors", () => {
		expect(
			isSoft404(
				"404 Error Handling Guide",
				"A detailed engineering guide with substantial readable content.",
				SOFT_404_CONSTANTS.SHORT_CONTENT_BYTES + 1,
			),
		).toBe(false);
	});

	test("classifies rendered frontend error shells", () => {
		expect(
			isClientErrorShell(
				"",
				"Application error: a client-side exception has occurred while loading example.com",
			),
		).toBe(true);
	});

	test("does not classify ordinary text mentioning errors without recovery shell controls", () => {
		expect(
			isClientErrorShell(
				"Debugging React",
				"Something went wrong in production and the team wrote a postmortem.",
			),
		).toBe(false);
	});

	test("does not classify ordinary prose that mentions recovery actions", () => {
		expect(
			isClientErrorShell(
				"Debugging React",
				"Something went wrong in production. Try again after reading the postmortem and refresh the page if needed.",
			),
		).toBe(false);
	});
});

test.each([
	["none", true, true],
	["NOFOLLOW  noindex", true, true],
	["NOINDEX", true, false],
	["nofollow", false, true],
	["someone: none, *: NoFollow", false, true],
	["MikuCrawler : noindex, other: none", true, false],
	["other: nofollow, MIKUCRAWLER: noindex, nofollow", true, true],
	["max-snippet: 8, max-video-preview:0, unavailable_after: 12:00, noindex", true, false],
	["none: none", false, false],
] as const)("applies only the matching header directives in %s", (header, noindex, nofollow) => {
	expect(parseRobotsDirectives(header, "MikuCrawler")).toEqual({ noindex, nofollow });
});

test("distinguishes empty responses, navigable shells and short missing-page messages", () => {
	expect(isSoft404("", " ", 0)).toBe(false);
	expect(isSoft404("", " ", 499)).toBe(true);
	expect(isSoft404("", " ", 500)).toBe(false);
	expect(isSoft404("", " ", 499, 1)).toBe(false);
	for (const message of [" ERROR  404! ", "404 Error.", "This PAGE DOES NOT EXIST"]) {
		expect(isSoft404("help", message, 2999)).toBe(true);
		expect(isSoft404(message, "help", 2999)).toBe(true);
		expect(isSoft404(message, "help", 3000)).toBe(false);
	}
	expect(isSoft404("help", `${"x".repeat(1000)} not found`, 2500)).toBe(false);
	expect(isClientErrorShell("APPLICATION ERROR:", "a client-side\nexception has occurred")).toBe(
		true,
	);
});
