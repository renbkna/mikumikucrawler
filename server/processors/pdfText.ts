import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api.js";
import { PDF_CONSTANTS } from "../constants.js";

const LETTER = /\p{L}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const countLetters = (text: string) => text.match(/\p{L}/gu)?.length ?? 0;
/** The shapes that Arabic letters take inside a word. Some fonts name them instead of the letters. */
const ARABIC_SHAPES = /[\uFB50-\uFDFF\uFE70-\uFEFC]+/g;

/** The way from the end of one item to the start of another, along the line and across it. */
function gapBetween(before: TextItem, after: TextItem) {
	const [a, b, c, d, x, y] = before.transform;
	const [directionX, directionY, length] =
		before.dir === "ttb" ? [-c, -d, before.height] : [a, b, before.width];
	const scale = Math.hypot(directionX, directionY);
	const gapX = after.transform[4] - x - (directionX / scale) * length;
	const gapY = after.transform[5] - y - (directionY / scale) * length;
	return {
		along: (gapX * directionX + gapY * directionY) / scale,
		across: Math.abs(gapX * directionY - gapY * directionX) / scale,
	};
}

const fontSize = ({ dir, width, height }: TextItem) => (dir === "ttb" ? width : height);

/** Whether `after` starts where `before` ends, give or take kerning, so that no space is between. */
function touches(before: TextItem, after: TextItem): boolean {
	const { along, across } = gapBetween(before, after);
	return Math.abs(along) <= fontSize(before) * 0.2 && across <= fontSize(before);
}

/** Whether an item is drawn to the right of the last one, no further than words are apart. */
function continuesRun(item: TextItem, last: TextItem): boolean {
	const { along, across } = gapBetween(last, item);
	// pdf.js gives a space no height.
	const size = Math.max(fontSize(item), fontSize(last));
	return along >= size * -0.2 && along <= size * 2 && across <= size;
}

/**
 * Puts items that are drawn from left to right in the order in which they are read. Browsers draw
 * every line that way, so its last Hebrew or Arabic word comes first. pdf.js turns the letters
 * inside an item around, but not the items. `rightToLeft` tells where the line begins. Text of the
 * other direction is quoted in it.
 */
function readingOrder(run: TextItem[], rightToLeft: boolean): TextItem[] {
	if (run.every(({ dir }) => dir !== "rtl")) return run;
	const isQuoted = ({ dir, str }: TextItem) =>
		rightToLeft ? dir !== "rtl" && LETTER_OR_DIGIT.test(str) : dir === "rtl";
	const endsQuote = ({ dir, str }: TextItem) =>
		rightToLeft ? dir === "rtl" : dir !== "rtl" && LETTER.test(str);

	const items = rightToLeft ? run.toReversed() : [...run];
	let start = 0;
	let end = 0;
	const turnQuote = () => {
		for (const [index, item] of items.slice(start, end).reverse().entries())
			items[start + index] = item;
		end = 0;
	};
	for (const [index, item] of items.entries()) {
		if (isQuoted(item)) {
			if (end === 0) start = index;
			end = index + 1;
		} else if (end > 0 && endsQuote(item)) turnQuote();
	}
	turnQuote();
	return items;
}

/** Stops a document that holds more than its text may come from, while it is read. */
class TextLimits {
	private items = 0;
	private bytes = 0;

	countItem(): void {
		this.items += 1;
		if (this.items > PDF_CONSTANTS.MAX_TEXT_ITEMS)
			throw new Error(`PDF text exceeds ${PDF_CONSTANTS.MAX_TEXT_ITEMS} item limit`);
	}

	countText(text: string): void {
		this.bytes += Buffer.byteLength(text);
		if (this.bytes > PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES)
			throw new Error(
				`PDF extracted text exceeds ${PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES} byte limit`,
			);
	}
}

interface Run {
	/** In the order in which they are drawn, with an item for every space. */
	items: TextItem[];
	/** Whether the page ended a line in front of it. */
	startsLine: boolean;
}

/**
 * The items of a page in runs that are drawn from left to right without a jump. pdf.js starts a new
 * item at every font change, also inside a word. It reports the gaps and line ends it sees, but not
 * text that jumps back on its line or that comes from another drawing object.
 */
async function pageRuns(page: PDFPageProxy, limits: TextLimits): Promise<Run[]> {
	const chunks: ReadableStream<TextContent> = page.streamTextContent();
	let run: Run = { items: [], startsLine: false };
	const runs = [run];
	const startRun = (startsLine: boolean) => {
		run = { items: [], startsLine };
		runs.push(run);
	};
	for await (const { items } of chunks) {
		for (const drawn of items) {
			if (!("str" in drawn)) continue;
			limits.countItem();
			if (drawn.str) {
				const str = drawn.str.replace(ARABIC_SHAPES, (shapes) => shapes.normalize("NFKC"));
				limits.countText(str);
				const item = { ...drawn, str };
				const last = run.items.at(-1);
				if (last && !continuesRun(item, last)) startRun(false);
				else if (last && !touches(last, item)) {
					// pdf.js puts the letters of an item in reading order, so a right-to-left one starts right.
					const left = last.dir === "rtl" ? last.str.at(0) : last.str.at(-1);
					const right = item.dir === "rtl" ? item.str.at(-1) : item.str.at(0);
					if (!/\s/.test(`${left}${right}`)) {
						limits.countText(" ");
						run.items.push({ ...item, str: " ", dir: "ltr" });
					}
				}
				run.items.push(item);
			}
			// An item without text can still end a line.
			if (drawn.hasEOL) startRun(true);
		}
	}
	return runs;
}

/**
 * Whether the lines of a page begin at the right, by the writing that has more letters on it. A
 * single line cannot tell: a label is often shorter than what follows it.
 */
function beginsAtRight(runs: Run[]): boolean {
	let balance = 0;
	for (const { items } of runs)
		for (const { dir, str } of items)
			balance += dir === "rtl" ? countLetters(str) : -countLetters(str);
	return balance >= 0;
}

/** The words of a page, with a space where the page separates them. */
async function pageText(page: PDFPageProxy, limits: TextLimits): Promise<string> {
	let text = "";
	let last: TextItem | undefined;
	let lineEnded = false;
	const runs = await pageRuns(page, limits);
	const rightToLeft = beginsAtRight(runs);
	for (const { items, startsLine } of runs) {
		lineEnded ||= startsLine;
		const run = readingOrder(items, rightToLeft);
		const [first] = run;
		if (!first) continue;
		// Office programs draw right-to-left text from the right, where one word can be several runs.
		const continuesWord = () =>
			last && (first.dir === "rtl" || last.dir === "rtl") && touches(first, last);
		if (
			last &&
			!/\s$/.test(last.str) &&
			!/^\s/.test(first.str) &&
			(lineEnded || !continuesWord())
		) {
			limits.countText(" ");
			text += " ";
		}
		text += run.map(({ str }) => str).join("");
		last = run.at(-1);
		lineEnded = false;
	}
	return text;
}

/** Reads a document page by page. Rejects one beyond a limit. */
export async function readPdfText(
	document: Pick<PDFDocumentProxy, "numPages" | "getPage">,
): Promise<string> {
	if (document.numPages > PDF_CONSTANTS.MAX_PAGES)
		throw new Error(
			`PDF has too many pages (${document.numPages}). Maximum allowed: ${PDF_CONSTANTS.MAX_PAGES}`,
		);
	const limits = new TextLimits();
	let text = "";
	for (let number = 1; number <= document.numPages; number++) {
		const page = await document.getPage(number);
		const words = await pageText(page, limits);
		if (text && words) {
			limits.countText("\n\n");
			text += "\n\n";
		}
		text += words;
		page.cleanup();
	}
	return text;
}
