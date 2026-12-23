import { describe, expect, test } from "bun:test";
import type { CrawlOptions } from "../../../../shared/contracts/index.js";
import { createCrawlOptionsFixture } from "../../../__tests__/runtimeFixture.js";
import { admissibleLink, getCrawlUrlIdentity } from "../UrlPolicy.js";

/** The page a link on `documentUrl` leads to, or null when the crawl leaves it alone. */
function followed(
	url: string,
	{
		followExternalLinks = false,
		nofollow = false,
		documentUrl = "https://example.com/start",
	}: Partial<Pick<CrawlOptions, "followExternalLinks">> & {
		nofollow?: boolean;
		documentUrl?: string;
	} = {},
) {
	const document = getCrawlUrlIdentity(documentUrl);
	if ("error" in document) throw new Error(document.error);
	const options = createCrawlOptionsFixture({ followExternalLinks });
	return admissibleLink({ url, nofollow }, options, document)?.canonicalUrl ?? null;
}

describe("crawl URL identity", () => {
	test("derives canonical, origin, and budget identities from one URL", () => {
		const identity = getCrawlUrlIdentity(
			"HTTPS://Example.COM:443/path/?b=2&a=1&utm_source=x#section",
		);

		expect(identity).toEqual({
			canonicalUrl: "https://example.com/path/?b=2&a=1&utm_source=x",
			hostname: "example.com",
			originKey: "https://example.com",
			domainBudgetKey: "example.com",
			skippedByExtension: false,
		});
	});

	test("collapses DNS trailing-dot aliases across every derived identity", () => {
		expect(getCrawlUrlIdentity("https://Example.COM./path")).toMatchObject({
			canonicalUrl: "https://example.com/path",
			hostname: "example.com",
			originKey: "https://example.com",
			domainBudgetKey: "example.com",
		});
	});

	test("preserves ports in origin identity while keeping hostname budget identity", () => {
		const identity = getCrawlUrlIdentity("http://blog.example.com:8080/page");

		expect(identity).toMatchObject({
			canonicalUrl: "http://blog.example.com:8080/page",
			originKey: "http://blog.example.com:8080",
			domainBudgetKey: "blog.example.com",
		});
	});
});

describe("links a crawl may follow", () => {
	test.each([
		["no address", ""],
		["an address that is no web page", "mailto:test@example.com"],
		["a script", "javascript:void(0)"],
		["another protocol", "ftp://files.example.com"],
		["a resource of a page", "https://example.com/app.css"],
		["an archive", "https://example.com/archive.zip"],
	])("%s is not a page to follow", (_, url) => {
		// Leaving the site is allowed here, so only the rule under test can refuse the link.
		expect(followed(url, { followExternalLinks: true })).toBeNull();
	});

	test.each([
		"https://example.com/releases/data.JSON?download=1",
		"https://example.com/releases/manual.pdf?download=1",
	])("%s is a document to read", (url) => {
		expect(followed(url)).toBe(url);
	});

	test("another scheme, port or host is another site", () => {
		const documentUrl = "http://example.com/start";
		expect(followed("http://example.com/page", { documentUrl })).toBe("http://example.com/page");
		for (const url of [
			"https://example.com/page",
			"http://example.com:8080/page",
			"http://external.example/page",
		]) {
			expect(followed(url, { documentUrl })).toBeNull();
			expect(followed(url, { documentUrl, followExternalLinks: true })).toBe(url);
		}
	});

	test.each([
		"http://localhost:3000/admin",
		"http://127.0.0.1:8080/internal",
		"http://10.0.0.1/api",
		"http://[::1]:9090",
	])("%s on a private network is never followed", (url) => {
		expect(followed(url, { followExternalLinks: true })).toBeNull();
	});

	test("a bare document hostname stands for its HTTP origin", () => {
		expect(followed("https://example.com/page", { documentUrl: "example.com" })).toBeNull();
		expect(followed("http://example.com/page", { documentUrl: "example.com" })).toBe(
			"http://example.com/page",
		);
	});

	test("a link marked nofollow is left alone", () => {
		expect(followed("https://example.com/b", { nofollow: true })).toBeNull();
	});
});
