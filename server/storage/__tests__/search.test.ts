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

	test("another crawl with the same words adds nothing", () => {
		savePage("words", "one connection");
		storage.repos.crawlRuns.createRun("other", createCrawlOptionsFixture());
		savePage("elsewhere", "one connection", "other");
		expect(search("connection")).toMatchObject({ count: 1, names: ["words"] });
	});

	test("the snippet of another form of the word shows that form", () => {
		savePage("words", "They found one connection in the hall");
		expect(search("connections").results[0]?.snippet).toContain("one connection in");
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

test("a snippet shows a word without its invisible marks, however many there are", () => {
	const text = `the old Bundes${"\u00AD".repeat(500)}regierung met`;
	savePage("json", { content: `{"note": "${text}"}`, contentType: "application/json" });
	expect(search("bundesregierung").results.map(({ snippet }) => snippet)).toEqual([
		'{"note": "the old Bundesregierung met"}',
	]);

	const longest = "a".repeat(256);
	savePage(
		"longest",
		`${"word ".repeat(99)}${[...longest].join("\u200B\u2060")}${" word".repeat(99)}`,
	);
	const snippet = search(longest).results[0]?.snippet ?? "";
	expect(snippet).toContain(longest);
	expect(snippet.length).toBeLessThanOrEqual(512);
});

test("search treats quoted and NUL-separated terms literally and ignores blank queries", () => {
	savePage("both", "music festival");
	savePage("one", "music only");
	for (const q of ["", " \t ", "\0"]) expect(search(q)).toMatchObject({ count: 0, results: [] });
	for (const q of ["mus\0fest", 'mus  "fest"', "mus\t\nfest"])
		expect(search(q).names).toEqual(["both"]);
});

test("the readable text of a page is searched, and its source only when there is no such text", () => {
	savePage("text", { content: "<script>rawneedle()</script>", mainContent: "mainneedle body" });
	savePage("source", { content: '{"key": "sourceneedle"}' });
	savePage("without-source", { content: null, mainContent: "contentonlyneedle body" });
	expect(search("mainneedle").results.map(({ snippet }) => snippet)).toEqual(["mainneedle body"]);
	expect(search("rawneedle").count).toBe(0);
	expect(search("sourceneedle").names).toEqual(["source"]);
	expect(search("contentonlyneedle").results.map(({ snippet }) => snippet)).toEqual([
		"contentonlyneedle body",
	]);
});

test("a page without any text is found by its title and its description", () => {
	savePage("title", { title: "titleneedle" });
	savePage("description", { description: "descriptionneedle" });
	for (const field of ["title", "description"])
		expect(search(`${field}needle`)).toMatchObject({
			names: [field],
			results: [{ snippet: `${field}needle` }],
		});
});

test("a deleted crawl leaves no word behind in the index", () => {
	savePage("page", { title: "Title", description: "Description", mainContent: "body" });
	storage.repos.crawlRuns.createRun("other", createCrawlOptionsFixture());
	savePage("elsewhere", "body", "other");
	storage.repos.crawlRuns.deleteRun(CRAWL);
	expect(search("body").count).toBe(0);
	// rank=1 compares the index with the saved pages, words without a page included.
	getTestDatabase(storage).exec(
		"INSERT INTO pages_fts(pages_fts, rank) VALUES ('integrity-check', 1)",
	);
});
