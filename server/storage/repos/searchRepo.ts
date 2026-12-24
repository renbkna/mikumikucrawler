import type { Database } from "bun:sqlite";
import { PAGE_TEXT_LIMITS } from "../../../shared/contracts/index.js";
import type { SearchResult } from "../../../shared/contracts/search.js";
import { LINE_BREAK_MARK, withoutLineBreakMarks } from "../../../shared/text.js";

/** A letter or digit that continues a word. Scripts written without spaces have no such rule. */
const WORD_PART =
	"[[\\p{L}\\p{M}\\p{N}]--[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}]]";
const STARTS_WITH_WORD_PART = new RegExp(`^${WORD_PART}`, "v");
/** What the index keeps of a term: everything from its first to its last letter or digit. */
const INDEXED_TEXT = /[\p{L}\p{N}\p{Co}](?:.*[\p{L}\p{M}\p{N}\p{Co}])?/su;

/**
 * One whitespace-separated search term. A page matches it when one of its words has the same stem
 * or begins with the term ("connections" and "connectio" both find "connection"). In text without
 * spaces, such as Japanese or Thai, a word can begin at any character.
 */
interface SearchTerm {
	/** FTS5 phrase. The index holds stems, so it misses "connectio" and words inside a sentence without spaces. */
	readonly indexed: string;
	/** Finds what the index misses in the text itself. */
	readonly literal: RegExp;
}

function parseTerms(text: string): SearchTerm[] {
	// FTS5 treats NUL as the end of its MATCH expression. In indexed
	// text it separates tokens, just like whitespace.
	const written = withoutLineBreakMarks(text).split(/[\s\0]+/);
	const terms = [...new Set(written.filter(Boolean))].map((term) => ({
		term,
		word: INDEXED_TEXT.exec(term)?.[0],
	}));
	// Symbols are not indexed. They only count in a search for nothing else.
	const words = terms.filter(({ word }) => word !== undefined);
	return (words.length > 0 ? words : terms).map(({ term, word = term }) => ({
		indexed: `"${term.replaceAll('"', '""')}"*`,
		literal: new RegExp(
			(STARTS_WITH_WORD_PART.test(word) ? `(?<!${WORD_PART})` : "") +
				// JSON is saved as received, and crawls of version 2.0.0 kept the marks of every page.
				Array.from(word, (character) => RegExp.escape(character)).join(`${LINE_BREAK_MARK}*`),
			"iv",
		),
	}));
}

/**
 * The text around a match, cut between words where there are spaces and never inside a character.
 * Without line break marks a match is as long as its search term, so the snippet of the longest
 * query has 478 characters and stays within the API limit.
 */
function snippetAround(text: string, { index, 0: match }: RegExpExecArray): string {
	const start = Math.max(index - 60, 0);
	const matchEnd = index + match.length;
	const end = Math.min(matchEnd + 160, text.length);
	let before = text.slice(start, index);
	let after = text.slice(matchEnd, end);
	if (start > 0) before = `…${before.replace(/^\S*\s+|^[\uDC00-\uDFFF]/, "")}`;
	if (end < text.length) after = `${after.replace(/\s+\S*$|[\uD800-\uDBFF]$/, "")}…`;
	return withoutLineBreakMarks(before + match + after);
}

function findInTexts(texts: readonly (string | null)[], { literal }: SearchTerm): string | null {
	for (const text of texts) {
		const match = text && literal.exec(text);
		if (match) return snippetAround(text, match);
	}
	return null;
}

interface PageRow extends Omit<SearchResult, "snippet"> {
	content: string | null;
	fullDescription: string | null;
	fullTitle: string | null;
}

export function createSearchRepo(db: Database) {
	const listPageIds = db.prepare<{ id: number }, [string]>(
		"SELECT id FROM pages WHERE crawl_id = ? ORDER BY id",
	);
	const indexedPageIds = `
		SELECT p.id
		FROM pages_fts
		JOIN pages p ON p.id = pages_fts.rowid
		WHERE p.crawl_id = ? AND pages_fts MATCH ?
	`;
	const listIndexedPageIds = db.prepare<{ id: number }, [string, string]>(indexedPageIds);
	// Ranking counts every occurrence of a term, which takes longer than finding its pages.
	const listIndexedPageIdsByRelevance = db.prepare<{ id: number }, [string, string]>(
		`${indexedPageIds} ORDER BY rank`,
	);
	const getPage = db.prepare<PageRow, [number]>(`
		SELECT id, url, domain,
			SUBSTR(COALESCE(title, ''), 1, ${PAGE_TEXT_LIMITS.summaryTextCharacters}) AS title,
			SUBSTR(COALESCE(description, ''), 1, ${PAGE_TEXT_LIMITS.summaryTextCharacters}) AS description,
			search_content AS content, description AS fullDescription, title AS fullTitle
		FROM pages WHERE id = ?
	`);
	// The index knows where another form of the word is, but reads the whole page to say so.
	const getIndexedSnippet = db.prepare<{ snippet: string }, [number, string]>(`
		SELECT SUBSTR(
			COALESCE(snippet(pages_fts, -1, '', '', '…', 32), ''),
			1,
			${PAGE_TEXT_LIMITS.searchSnippetCharacters}
		) AS snippet
		FROM pages_fts WHERE rowid = ? AND pages_fts MATCH ?
	`);

	const pageIds = (rows: readonly { id: number }[]) => new Set(rows.map(({ id }) => id));

	/** The indexed texts are in the order of the best snippet: the text of the page first, its URL last. */
	function readPage(id: number) {
		const row = getPage.get(id);
		if (!row) throw new Error(`Page ${id} disappeared during a search`);
		const { content, fullDescription, fullTitle, ...page } = row;
		return { page, texts: [content, fullDescription, fullTitle, page.url] };
	}

	/** Of the pages in which the index misses at least one term, those that have it in their text. */
	function matchesInText(crawlId: string, ids: number[], terms: readonly SearchTerm[]): number[] {
		if (ids.length === 0) return [];
		const indexedByTerm = terms.map((term) => ({
			term,
			// A single term is the one that the index misses in all of them.
			indexed: pageIds(terms.length > 1 ? listIndexedPageIds.all(crawlId, term.indexed) : []),
		}));
		return ids.filter((id) => {
			const { texts } = readPage(id);
			return indexedByTerm.every(
				({ term, indexed }) => indexed.has(id) || findInTexts(texts, term),
			);
		});
	}

	return {
		/**
		 * Finds a crawl's stored pages that match every term of a user's text. Pages that match
		 * through the index come first, by relevance, then the others in the order they were saved.
		 */
		search(
			crawlId: string,
			text: string,
			limit: number,
		): { count: number; results: SearchResult[] } {
			const terms = parseTerms(text);
			if (terms.length === 0) return { count: 0, results: [] };
			const query = terms.map(({ indexed }) => indexed).join(" ");
			const indexed = pageIds(listIndexedPageIdsByRelevance.all(crawlId, query));
			const others = [...pageIds(listPageIds.all(crawlId)).difference(indexed)];
			const matches = [...indexed, ...matchesInText(crawlId, others, terms)];
			const results = matches.slice(0, limit).map((id) => {
				const { page, texts } = readPage(id);
				let snippet: string | null = null;
				for (const term of terms) snippet ??= findInTexts(texts, term);
				snippet ??= getIndexedSnippet.get(id, query)?.snippet ?? "";
				return { ...page, snippet };
			});
			return { count: matches.length, results };
		},
	};
}
