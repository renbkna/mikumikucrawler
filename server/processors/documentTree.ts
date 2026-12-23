import type { CheerioAPI } from "cheerio";
import { hiddenInlineStyle } from "../../shared/reading.js";
import { withoutLineBreakMarks } from "../../shared/text.js";

// Pages can nest as deep as they are long, because an element that is never closed holds the rest
// of the page. So nothing here recurses from element to element or climbs to the root for each one.

export type PageElement = ReturnType<ReturnType<CheerioAPI["root"]>["find"]>[number];
type PageNode = PageElement["children"][number];

// Blocks and cells by the default style sheet of the HTML standard, and the line break.
const BLOCK_ELEMENTS = new Set(
	"address article aside blockquote br caption center dd details dialog dir div dl dt fieldset figcaption figure form h1 h2 h3 h4 h5 h6 hgroup hr legend li listing main menu ol optgroup option p plaintext pre search section summary table td th tr ul xmp".split(
		" ",
	),
);

/** Browsers turn such a template into the shadow root of its parent, and show it there. */
function declaresShadowRoot(node: PageNode): node is PageElement {
	return (
		node.type === "tag" &&
		node.name === "template" &&
		/^(?:open|closed)$/i.test(node.attribs.shadowrootmode ?? "")
	);
}

/** The text that a node holds itself. */
function ownText(node: PageNode): string {
	if (node.type === "text") return node.data;
	return node.type === "cdata" ? node.children.map(ownText).join("") : "";
}

/** The title that an element gives its document. Elements inside it don't count. */
export function titleText(element: PageElement): string {
	return element.children.map(ownText).join("");
}

/** The elements inside `root` in document order, without those that a template holds for later use. */
function elementsInside(root: PageNode): PageElement[] {
	const elements: PageElement[] = [];
	const rest: PageNode[] = [root];
	for (let node = rest.pop(); node; node = rest.pop()) {
		if ("attribs" in node) {
			if (node !== root) elements.push(node);
			if (node.name === "template" && !declaresShadowRoot(node)) continue;
		}
		if (!("children" in node)) continue;
		for (let index = node.children.length - 1; index >= 0; index--) {
			const child = node.children[index];
			if (child) rest.push(child);
		}
	}
	return elements;
}

/** The matching elements that belong to the page. */
export function documentElements($: CheerioAPI, selector: string) {
	return $($.root().toArray().flatMap(elementsInside)).filter(selector);
}

interface OpenElement {
	nodes: PageNode[];
	next: number;
	span: { start: number; end: number };
	block: boolean;
}

/**
 * The text inside `root` as a browser shows it, on one line, without hidden elements and those that
 * `omitted` selects. `spans` tells where the text of each element inside is, in reading order. A
 * span can begin with a space.
 */
export function readText($: CheerioAPI, root: PageElement, omitted: string) {
	const skip = new Set($(elementsInside(root)).filter(omitted).toArray());
	const spans = new Map<PageElement, OpenElement["span"]>();
	const open: OpenElement[] = [];
	const parts: string[] = [];
	let length = 0;
	let spaced = false;
	const add = (data: string) => {
		const line = withoutLineBreakMarks(data).replaceAll(/\s+/g, " ");
		spaced ||= line.startsWith(" ");
		const words = line.trim();
		if (!words) return;
		const part = spaced && length > 0 ? ` ${words}` : words;
		parts.push(part);
		length += part.length;
		spaced = line.endsWith(" ");
	};
	const enter = (element: PageElement) => {
		const block = BLOCK_ELEMENTS.has(element.name);
		spaced ||= block;
		const span = { start: length, end: length };
		if (element !== root) spans.set(element, span);
		open.push({ nodes: element.children, next: 0, span, block });
	};
	enter(root);
	for (let current = open.at(-1); current; current = open.at(-1)) {
		const node = current.nodes[current.next++];
		if (!node) {
			open.pop();
			current.span.end = length;
			spaced ||= current.block;
		} else if (node.type !== "tag") add(ownText(node));
		else if (!skip.has(node) && !hiddenInlineStyle(node.attribs.style ?? "")) enter(node);
	}
	return { text: parts.join(""), spans };
}
