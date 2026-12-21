import { expect, test } from "bun:test";
import { createPageCache, pageIdentity } from "../usePageContent";

test("the inspector keeps the 16 most recently read captures and isolates crawl IDs", () => {
	const cache = createPageCache();
	const page = { type: "loaded", source: null, document: null } as const;
	for (let id = 1; id <= 16; id++) cache.set(pageIdentity("a", id), page);
	expect(cache.get(pageIdentity("a", 1))).toEqual(page);
	cache.set(pageIdentity("b", 1), page);
	expect(cache.has(pageIdentity("a", 2))).toBe(false);
	expect(cache.has(pageIdentity("a", 1))).toBe(true);
	expect(cache.has(pageIdentity("b", 1))).toBe(true);
	expect(cache.size).toBe(16);
});

test("source, reader and link text share the 16 MiB cache budget", () => {
	const cache = createPageCache();
	const text = "x".repeat(1024 * 1024);
	const page = {
		type: "loaded" as const,
		source: text,
		document: {
			origin: "https://site.test",
			reader: text,
			links: Array.from({ length: 1024 }, () => ({ url: text.slice(0, 1024), nofollow: false })),
			truncated: true,
		},
	};
	cache.set("a", page);
	cache.set("b", page);
	expect(cache.size).toBe(2);
	cache.set("c", page);
	expect(cache.has("a")).toBe(false);
	expect(cache.size).toBe(2);
});
