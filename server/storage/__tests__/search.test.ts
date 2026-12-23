import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type PageFixtureOverrides, persistPageFixture } from "../../__tests__/pageFixture.js";
import { createCrawlOptionsFixture } from "../../__tests__/runtimeFixture.js";
import { createInMemoryStorage, getTestDatabase } from "../../__tests__/storageFixture.js";
import type { Storage } from "../db.js";

const CRAWL = "searched";
let storage: Storage;

beforeEach(() => {
	storage = createInMemoryStorage();
	storage.repos.crawlRuns.createRun(CRAWL, createCrawlOptionsFixture({ maxPages: 200 }));
});
afterEach(() => storage.close());

function savePage(name: string, page: string | Partial<PageFixtureOverrides>, crawlId = CRAWL) {
	persistPageFixture(storage, {
		crawlId,
		url: `https://site.test/${name}`,
		...(typeof page === "string" ? { mainContent: page } : page),
	});
}

function search(text: string, limit = 10) {
	const { count, results } = storage.repos.search.search(CRAWL, text, limit);
	return { count, results, names: results.map(({ url }) => new URL(url).pathname.slice(1)) };
}

describe("words in text without spaces", () => {
	test.each([
		["私は初音ミクが好きです。", ["初音ミク", "ミク", "好き", "私は"]],
		["新しいコンサートのお知らせ", ["コンサート", "サート", "お知らせ"]],
		["我住在中国的北京", ["中国", "北京", "住在"]],
		["ประเทศไทยสวยงาม", ["ไทย", "ประเทศ"]],
	])("%s is found by the words inside it", (sentence, words) => {
		savePage("sentence", sentence);
		savePage("other", "公園で毎日歌う and some unrelated text");
		for (const word of words) {
			const { count, results, names } = search(word);
			expect({ word, count, names }).toEqual({ word, count: 1, names: ["sentence"] });
			expect(results[0]?.snippet).toContain(word);
		}
	});

	test("a word of a spaced script is found next to such text, but not inside another word", () => {
		savePage("cd", "初音ミクのCDを買う");
		savePage("abcd", "初音ミクとABCDの歌");
		expect(search("cd").names).toEqual(["cd"]);
	});

	test("every term must match, whichever way it matches", () => {
		savePage("both", "Two connections 私は初音ミクが好き");
		savePage("words", "Two connections");
		savePage("japanese", "私は初音ミクが好き");
		expect(search("connection 初音ミク").names).toEqual(["both"]);
		expect(search("初音ミク missing").count).toBe(0);
	});

	test("titles, descriptions and other crawls are kept apart", () => {
		savePage("title", { title: "公式初音ミク", mainContent: "text" });
		savePage("description", { description: "歌う初音ミク", mainContent: "text" });
		storage.repos.crawlRuns.createRun("other", createCrawlOptionsFixture());
		savePage("elsewhere", "私は初音ミクが好き", "other");
		expect(search("ミク")).toMatchObject({ count: 2, names: ["title", "description"] });
		expect(search("ミク").results.map(({ snippet }) => snippet)).toEqual([
			"公式初音ミク",
			"歌う初音ミク",
		]);
	});
});

describe("words in text with spaces", () => {
	test("every typed beginning of a word keeps finding it", () => {
		savePage("words", "Connection, generalization, happiness: a relational Éducation.");
		savePage("other", "nothing of interest here");
		const missed: string[] = [];
		for (const word of ["connection", "generalization", "happiness", "relational", "éducation"])
			for (let length = 3; length <= word.length; length++)
				if (search(word.slice(0, length)).names.join() !== "words")
					missed.push(word.slice(0, length));
		expect(missed).toEqual([]);
	});

	test("other forms of a word match, the middle of a word does not", () => {
		savePage("connection", "one connection");
		savePage("party", "start party");
		expect(search("connections").names).toEqual(["connection"]);
		expect(search("nection").count).toBe(0);
		expect(search("art").count).toBe(0);
		expect(search("tart").count).toBe(0);
	});

	test("quotes typed around an unfinished word do not hide it", () => {
		savePage("words", "a stable connection");
		expect(search('"stable connectio').names).toEqual(["words"]);
	});
});

test("a saved text that kept its line break marks is found with and without them", () => {
	savePage("json", {
		contentType: "application/json",
		mainContent: '{"a":"Bundes\u00ADregierung"}',
	});
	savePage("other", "Die Bundes Regierung");
	for (const word of ["Bundesregierung", "Bundes\u00ADregierung", "bundesreg"])
		expect(search(word).names, word).toEqual(["json"]);
});

test("symbols are searched literally, but add nothing to a search for words", () => {
	savePage("percent", "50% of all pages");
	savePage("underscore", "a snake_case name");
	savePage("music", "rock and roll");
	expect(search("%").names).toEqual(["percent"]);
	expect(search("_").names).toEqual(["underscore"]);
	expect(search("rock & roll").names).toEqual(["music"]);
});

test("the count covers all matches and the limit keeps the most relevant first", () => {
	savePage("inside", "この曲はmusicalな曲です");
	for (let n = 0; n < 3; n++) savePage(`word${n}`, "a musical evening");
	savePage("unfinished", "musicality of speech");
	const all = search("musical");
	expect(all.count).toBe(5);
	expect(all.names.at(-1)).toBe("inside");
	expect(search("musical", 2)).toMatchObject({ count: 5, results: all.results.slice(0, 2) });
	expect(search("musical", 5).results).toEqual(all.results);
});

test("a snippet shows the text around the word within the API limit", () => {
	savePage("long", `${"𝄞音楽".repeat(2000)}初音ミク${"𝄞音楽".repeat(2000)}`);
	const snippet = search("初音ミク").results[0]?.snippet ?? "";
	expect(snippet).toMatch(/^….+初音ミク.+…$/u);
	expect(snippet.length).toBeLessThanOrEqual(512);
	expect(snippet.isWellFormed()).toBe(true);
});

test("page updates replace stale FTS terms for search", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-fts-update",
		createCrawlOptionsFixture({ target: "https://fts.example" }),
	);
	const pageInput = {
		crawlId: created.id,
		url: "https://fts.example/page",
		title: "Old needle",
		description: "Old description",
		content: "old needle body",
	};

	persistPageFixture(storage, pageInput);
	expect(storage.repos.search.search(created.id, "old", 10).count).toBe(1);
	expect(storage.repos.search.search(created.id, "fresh", 10).count).toBe(0);

	getTestDatabase(storage)
		.query(
			"UPDATE pages SET title = ?, description = ?, content = ? WHERE crawl_id = ? AND url = ?",
		)
		.run("Fresh haystack", "Fresh description", "fresh haystack body", created.id, pageInput.url);

	expect(storage.repos.search.search(created.id, "old", 10).count).toBe(0);
	expect(storage.repos.search.search(created.id, "fresh", 10).count).toBe(1);

	const other = storage.repos.crawlRuns.createRun("crawl-fts-other", {
		...created.options,
		target: "https://other.example",
	});
	persistPageFixture(storage, {
		...pageInput,
		crawlId: other.id,
		url: "https://other.example/page",
	});
	expect(storage.repos.search.search(other.id, "old", 10).count).toBe(1);
	expect(storage.repos.search.search(created.id, "old", 10).results).toEqual([]);
});

test("content-only pages remain searchable through extracted main content", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-content-only-search",
		createCrawlOptionsFixture({ target: "https://content-only.example", contentOnly: true }),
	);

	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://content-only.example/page",
		title: "Stored without source",
		content: null,
		mainContent: "uniquecontentonlyneedle body",
	});

	expect(storage.repos.search.search(created.id, "uniquecontentonlyneedle", 10).count).toBe(1);
	const results = storage.repos.search.search(created.id, "uniquecontentonlyneedle", 10).results;
	expect(results).toHaveLength(1);
	expect(results[0]?.snippet).toContain("uniquecontentonlyneedle");
	expect(Array.from(storage.repos.pages.iterateForExport(created.id))[0]?.content).toBe(
		"uniquecontentonlyneedle body",
	);
});

test("empty raw content does not hide extracted main content from search", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-empty-content-search",
		createCrawlOptionsFixture({ target: "https://empty-content.example" }),
	);

	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://empty-content.example/page",
		title: "Empty source",
		content: "",
		mainContent: "uniqueemptycontentneedle body",
	});

	expect(storage.repos.search.search(created.id, "uniqueemptycontentneedle", 10).count).toBe(1);
});

test("FTS snippets, rebuilds, updates and deletion use the canonical searchable text", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-main-content-search",
		createCrawlOptionsFixture({ target: "https://main-content.example" }),
	);

	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://main-content.example/page",
		title: "Canonical source",
		content: "<script>uniquerawonlyneedle()</script>",
		mainContent: "uniquemainonlyneedle body",
	});

	try {
		const before = storage.repos.search.search(created.id, "uniquemainonlyneedle", 10).results;
		expect(before).toHaveLength(1);
		expect(before[0]?.snippet).toBe("uniquemainonlyneedle body");
		getTestDatabase(storage).exec("INSERT INTO pages_fts(pages_fts) VALUES ('rebuild')");
		expect(storage.repos.search.search(created.id, "uniquemainonlyneedle", 10).results).toEqual(
			before,
		);
		expect(storage.repos.search.search(created.id, "uniquerawonlyneedle", 10).count).toBe(0);
		getTestDatabase(storage)
			.query("UPDATE pages SET main_content = '' WHERE crawl_id = ?")
			.run(created.id);
		expect(storage.repos.search.search(created.id, "uniquemainonlyneedle", 10).count).toBe(0);
		expect(storage.repos.search.search(created.id, "uniquerawonlyneedle", 10).count).toBe(1);
		// rank=1 compares the FTS index with its external content, including stale terms.
		getTestDatabase(storage).exec(
			"INSERT INTO pages_fts(pages_fts, rank) VALUES ('integrity-check', 1)",
		);
		storage.repos.crawlRuns.deleteRun(created.id);
		getTestDatabase(storage).exec(
			"INSERT INTO pages_fts(pages_fts, rank) VALUES ('integrity-check', 1)",
		);
	} finally {
		storage.close();
	}
});

test("metadata-only search matches return non-empty snippets", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-metadata-search",
		createCrawlOptionsFixture({ target: "https://metadata.example", contentOnly: true }),
	);

	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://metadata.example/title",
		title: "uniquetitleonlyneedle",
	});
	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://metadata.example/description",
		description: "uniquedescriptiononlyneedle",
	});

	expect(storage.repos.search.search(created.id, "uniquetitleonlyneedle", 10).results[0]).toEqual(
		expect.objectContaining({
			snippet: "uniquetitleonlyneedle",
		}),
	);
	expect(
		storage.repos.search.search(created.id, "uniquedescriptiononlyneedle", 10).results[0],
	).toEqual(
		expect.objectContaining({
			snippet: "uniquedescriptiononlyneedle",
		}),
	);
});

test("search snippets prefer matched metadata before unrelated body text", () => {
	const storage = createInMemoryStorage();
	const created = storage.repos.crawlRuns.createRun(
		"crawl-metadata-snippet-priority",
		createCrawlOptionsFixture({ target: "https://metadata-snippet.example" }),
	);

	persistPageFixture(storage, {
		crawlId: created.id,
		url: "https://metadata-snippet.example/title",
		title: "uniquetitlesnippetneedle",
		content: "<main>unrelated body text should not become the snippet</main>",
		mainContent: "unrelated body text should not become the snippet",
	});

	const result = storage.repos.search.search(created.id, "uniquetitlesnippetneedle", 10).results[0];

	expect(result?.snippet).toContain("uniquetitlesnippetneedle");
	expect(result?.snippet).not.toContain("unrelated body text");
});

test("search treats quoted and NUL-separated terms literally and ignores blank queries", () => {
	const storage = createInMemoryStorage();
	try {
		const { id, target } = storage.repos.crawlRuns.createRun("terms", createCrawlOptionsFixture());
		persistPageFixture(storage, { crawlId: id, url: target, mainContent: "music festival" });
		persistPageFixture(storage, { crawlId: id, url: `${target}second`, mainContent: "music only" });
		const search = (q: string) => storage.repos.search.search(id, q, 10);
		for (const q of ["", " \t ", "\0"]) expect(search(q)).toEqual({ count: 0, results: [] });
		for (const q of ["mus\0fest", 'mus  "fest"', "mus\t\nfest"])
			expect(search(q).results.map((row) => row.url)).toEqual([target]);
	} finally {
		storage.close();
	}
});
