import { franc } from "franc";

const LANGUAGE_CODES: Record<string, string> = {
	eng: "en",
	spa: "es",
	fra: "fr",
	deu: "de",
	ita: "it",
	por: "pt",
	rus: "ru",
	jpn: "ja",
	cmn: "zh",
	kor: "ko",
	arb: "ar",
	nld: "nl",
	pol: "pl",
	tur: "tr",
	vie: "vi",
	tha: "th",
	ind: "id",
	ces: "cs",
	ell: "el",
	heb: "he",
	swe: "sv",
	hun: "hu",
	fin: "fi",
	dan: "da",
	nob: "no",
	nno: "no",
};

const UNSPACED_SCRIPT =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** Counts words by the spaces between them, and by dictionary in scripts that write none. */
function countWords(text: string): number {
	let count = 0;
	for (const run of text.split(/\s+/)) {
		if (!run) continue;
		if (!UNSPACED_SCRIPT.test(run)) count += 1;
		else for (const { isWordLike } of wordSegmenter.segment(run)) if (isWordLike) count += 1;
	}
	return count;
}

export function analyzeContent(text: string) {
	const cleanText = text.trim();
	const wordCount = countWords(cleanText);
	const detected = franc(cleanText);
	return {
		wordCount,
		readingTime: Math.ceil(wordCount / 200),
		language: LANGUAGE_CODES[detected] ?? "unknown",
	};
}
