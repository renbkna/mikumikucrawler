import type { CheerioAPI } from "cheerio";
import { DRAWING_NOTES, hiddenInlineStyle } from "../../shared/reading.js";
import { withoutLineBreakMarks } from "../../shared/text.js";

// Pages can nest as deep as they are long, because an element that is never closed holds the rest
// of the page. So nothing here recurses from element to element or climbs to the root for each one.
// That goes for selectors too: one with an ancestor in it, such as "svg title", climbs.

export type PageElement = ReturnType<ReturnType<CheerioAPI["root"]>["find"]>[number];
type PageNode = PageElement["children"][number];

// Blocks and cells by the default style sheet of the HTML standard, and the line break.
const BLOCK_ELEMENTS = new Set(
	"address article aside blockquote br caption center dd details dialog dir div dl dt fieldset figcaption figure form h1 h2 h3 h4 h5 h6 hgroup hr legend li listing main menu ol optgroup option p plaintext pre search section summary table td th tr ul xmp".split(
		" ",
	),
);

// Elements that can have a shadow root by the DOM standard, besides those with a hyphen in the name.
const SHADOW_HOSTS = new Set(
	"article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span".split(
		" ",
	),
);

function declaresShadowRoot(node: PageNode): node is PageElement {
	return (
		node.type === "tag" &&
		node.name === "template" &&
		// The HTML parser keeps the content apart in a fragment. In XHTML no template declares one.
		node.children[0]?.type === "root" &&
		/^(?:open|closed)$/i.test(node.attribs.shadowrootmode ?? "")
	);
}

/**
 * The template that a browser turns into the shadow root of an element, and shows there. It leaves
 * every other one in the document, unseen.
 */
function shadowRootOf({ name, children }: PageElement): PageElement | undefined {
	return SHADOW_HOSTS.has(name) || name.includes("-")
		? children.find(declaresShadowRoot)
		: undefined;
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
	const shadowRoots = new Set<PageNode>();
	const rest: PageNode[] = [root];
	for (let node = rest.pop(); node; node = rest.pop()) {
		if ("attribs" in node) {
			if (node !== root) elements.push(node);
			if (node.name === "template" && !shadowRoots.has(node)) continue;
			const shadowRoot = shadowRootOf(node);
			if (shadowRoot) shadowRoots.add(shadowRoot);
		}
		if (!("children" in node)) continue;
		for (let index = node.children.length - 1; index >= 0; index--) {
			const child = node.children[index];
			if (child) rest.push(child);
		}
	}
	return elements;
}

/** The titles and descriptions of drawings among elements that are in document order. */
function drawingNotes(elements: PageElement[]): Set<PageElement> {
	const drawn = new Set<PageNode | null>();
	const notes = new Set<PageElement>();
	for (const element of elements) {
		if (element.name !== "svg" && !drawn.has(element.parent)) continue;
		drawn.add(element);
		if (DRAWING_NOTES.includes(element.name)) notes.add(element);
	}
	return notes;
}

/** The matching elements that belong to the page. The title of a drawing belongs to the drawing. */
export function documentElements($: CheerioAPI, selector: string) {
	const elements = $.root().toArray().flatMap(elementsInside);
	const notes = drawingNotes(elements);
	return $(elements)
		.filter(selector)
		.filter((_, element) => !notes.has(element));
}

/** The children of an element with a shadow root, by the name of the slot that shows them. */
interface Slots {
	filled: Map<string, PageNode[]>;
	/** For slots among these children. They belong to the tree around the element. */
	outer: Slots | undefined;
}

interface OpenElement {
	nodes: PageNode[];
	slots: Slots | undefined;
	next: number;
	span: { start: number; end: number };
	block: boolean;
}

/** What a browser shows inside an element: its children, its shadow root, or what fills the slot. */
function shownInside(
	element: PageElement,
	slots: Slots | undefined,
): Pick<OpenElement, "nodes" | "slots"> {
	const shadowRoot = shadowRootOf(element);
	if (shadowRoot) {
		const [fragment] = shadowRoot.children;
		const own = element.children.filter(
			(node) => node !== shadowRoot && (node.type === "text" || "attribs" in node),
		);
		const slotOf = (node: PageNode) => ("attribs" in node && node.attribs.slot) || "";
		return {
			nodes: fragment?.type === "root" ? fragment.children : [],
			slots: { filled: Map.groupBy(own, slotOf), outer: slots },
		};
	}
	const slot = element.attribs.name ?? "";
	const filling = element.name === "slot" && slots?.filled.get(slot);
	if (!filling) return { nodes: element.children, slots };
	// Another slot of this name shows its default. So no node is read twice.
	slots?.filled.delete(slot);
	return { nodes: filling, slots: slots?.outer };
}

/**
 * The text inside `root` as a browser shows it, on one line, without hidden elements, descriptions
 * of drawings and what `omitted` selects. `spans` tells where the text of each element inside is,
 * in reading order. A span can begin with a space.
 */
export function readText($: CheerioAPI, root: PageElement, omitted: string) {
	const elements = elementsInside(root);
	const skip = drawingNotes(elements).union(new Set($(elements).filter(omitted).toArray()));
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
	const enter = (element: PageElement, slots?: Slots) => {
		const block = BLOCK_ELEMENTS.has(element.name);
		spaced ||= block;
		const span = { start: length, end: length };
		if (element !== root) spans.set(element, span);
		open.push({ ...shownInside(element, slots), next: 0, span, block });
	};
	enter(root);
	for (let current = open.at(-1); current; current = open.at(-1)) {
		const node = current.nodes[current.next++];
		if (!node) {
			open.pop();
			current.span.end = length;
			spaced ||= current.block;
		} else if (node.type !== "tag") add(ownText(node));
		else if (!skip.has(node) && !hiddenInlineStyle(node.attribs.style ?? ""))
			enter(node, current.slots);
	}
	return { text: parts.join(""), spans };
}
